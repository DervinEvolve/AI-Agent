import {
  parseUnifiedPatch,
  type ParsedHunk,
  type ParsedHunkLine,
  type ParsedPatchFile,
} from './parser';

export interface ApplyPatchConfig {
  enabled?: boolean;
  maxPatchBytes?: number;
  maxFilesPerPatch?: number;
  maxHunksPerPatch?: number;
  maxLinesPerHunk?: number;
  maxFuzzLines?: number;
  maxDryRunPreviewBytes?: number;
  ignore_trailing_whitespace?: boolean;
}

export interface FileWriteOperation {
  path: string;
  content?: string;
  delete?: boolean;
}

export interface CommitWritesResult {
  ok: boolean;
  committed: boolean;
  unknown?: boolean;
  rollback?: {
    ok: boolean;
    confirmed: boolean;
    restored?: Array<{ path: string; confirmed: boolean }>;
  };
  generation?: number;
  quarantined?: boolean;
}

export interface ApplyPatchWorkspace {
  readFile(path: string): Promise<{ exists: boolean; content?: string; newline?: string }>;
  commitWrites(ops: FileWriteOperation[]): Promise<CommitWritesResult>;
  isQuarantined?(): Promise<boolean>;
  getGeneration?(): number;
}

export interface HunkDiagnostic {
  file: string;
  hunkIndex: number;
  expectedLine?: number;
  foundLine?: number;
  offset?: number;
}

export interface HunkApplicationResult {
  ok: boolean;
  reason?: string;
  diagnostics?: HunkDiagnostic[];
}

export interface ApplyPatchResult {
  ok: boolean;
  applied: boolean;
  dry_run: boolean;
  started: boolean;
  reason?: string;
  outcome?: 'success' | 'known_failure' | 'unknown';
  diagnostics?: HunkDiagnostic[];
  previews?: Record<string, string>;
  files?: string[];
  generation?: number;
  termination_confirmed?: boolean;
  cleanup_confirmed?: boolean;
}

interface MutableFile {
  path: string;
  lines: string[];
  newline: string;
  endsWithNewline: boolean;
  isDelete: boolean;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function detectNewline(content: string): string {
  if (content.includes('\r\n')) return '\r\n';
  if (content.includes('\n')) return '\n';
  if (content.includes('\r')) return '\r';
  return '\n';
}

function createMutableFile(path: string, content: string, newlineHint?: string, isDelete = false): MutableFile {
  const newline = newlineHint ?? detectNewline(content);
  const normalized = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const endsWithNewline = normalized.endsWith('\n');
  const rawLines = normalized.split('\n');
  if (endsWithNewline && rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }
  if (rawLines.length === 0 && content === '') {
    return { path, lines: [], newline, endsWithNewline: false, isDelete };
  }
  if (rawLines.length === 0) {
    rawLines.push('');
  }
  return { path, lines: rawLines, newline, endsWithNewline, isDelete };
}

function serializeFile(file: MutableFile): string {
  if (file.lines.length === 0) return '';
  const body = file.lines.join(file.newline);
  return file.endsWithNewline ? body + file.newline : body;
}

function oldSideLines(hunk: ParsedHunk): ParsedHunkLine[] {
  return hunk.lines.filter((line) => line.kind !== 'add');
}

function newSideLines(hunk: ParsedHunk): ParsedHunkLine[] {
  return hunk.lines.filter((line) => line.kind !== 'del');
}

function lineTexts(lines: ParsedHunkLine[], ignoreTrailingWhitespace: boolean): string[] {
  return lines.map((line) => (ignoreTrailingWhitespace ? line.text.replace(/[ \t]+$/, '') : line.text));
}

function matchesAt(lines: string[], target: string[], position: number): boolean {
  if (position < 0 || position + target.length > lines.length) return false;
  for (let i = 0; i < target.length; i += 1) {
    if (lines[position + i] !== target[i]) return false;
  }
  return true;
}

function findMatch(
  lines: string[],
  target: string[],
  expectedIndex: number,
  maxFuzzLines: number,
  canFuzz: boolean,
): number[] {
  if (target.length === 0) {
    const clamped = Math.min(Math.max(expectedIndex, 0), lines.length);
    return [clamped];
  }

  const clampedExpected = Math.min(Math.max(expectedIndex, 0), lines.length);

  if (!canFuzz) {
    return matchesAt(lines, target, clampedExpected) ? [clampedExpected] : [];
  }

  const positions: number[] = [];
  for (let position = 0; position <= lines.length; position += 1) {
    const distance = Math.abs(position - clampedExpected);
    if (distance <= maxFuzzLines && matchesAt(lines, target, position)) {
      positions.push(position);
    }
  }

  if (positions.length === 0) return [];

  const minDistance = Math.min(...positions.map((position) => Math.abs(position - clampedExpected)));
  return positions.filter((position) => Math.abs(position - clampedExpected) === minDistance);
}

function canFuzzHunk(oldLines: ParsedHunkLine[]): boolean {
  if (oldLines.length === 0) return false;
  if (oldLines.every((line) => line.text.trim() === '')) return false;
  return oldLines.filter((line) => line.text.trim() !== '').length >= 3;
}

function applyHunkToFile(
  file: MutableFile,
  hunk: ParsedHunk,
  hunkIndex: number,
  config: Required<ApplyPatchConfig>,
  fileOffset: number,
): { ok: true; delta: number } | { ok: false; reason: 'ambiguous' | 'no_match' } {
  const oldLines = oldSideLines(hunk);
  const newLines = newSideLines(hunk);
  const oldTexts = lineTexts(oldLines, config.ignore_trailing_whitespace);
  const newTexts = lineTexts(newLines, config.ignore_trailing_whitespace);

  const expectedIndex = hunk.oldStart - 1 + fileOffset;
  const matches = findMatch(file.lines, oldTexts, expectedIndex, config.maxFuzzLines, canFuzzHunk(oldLines));

  if (matches.length === 0) {
    return { ok: false, reason: 'no_match' };
  }

  if (matches.length > 1) {
    return { ok: false, reason: 'ambiguous' };
  }

  const position = matches[0];
  const oldLength = oldTexts.length;
  const newLength = newTexts.length;

  const reachesEof = position + oldLength === file.lines.length;
  file.lines.splice(position, oldLength, ...newTexts);

  if (reachesEof) {
    if (newLines.length === 0) {
      file.endsWithNewline = false;
    } else {
      const lastNewLine = newLines[newLines.length - 1];
      file.endsWithNewline = !lastNewLine.noNewline;
    }
  }

  return { ok: true, delta: newLength - oldLength };
}

function detectPatchState(
  fileStates: MutableFile[],
  parsedFiles: ParsedPatchFile[],
  config: Required<ApplyPatchConfig>,
): 'already_applied' | 'reversed' | null {
  let allAlreadyApplied = true;
  let allReversed = true;

  for (let fileIndex = 0; fileIndex < parsedFiles.length; fileIndex += 1) {
    const parsedFile = parsedFiles[fileIndex];
    const file = fileStates[fileIndex];
    for (const hunk of parsedFile.hunks) {
      const oldLines = oldSideLines(hunk);
      const newLines = newSideLines(hunk);
      const oldTexts = lineTexts(oldLines, config.ignore_trailing_whitespace);
      const newTexts = lineTexts(newLines, config.ignore_trailing_whitespace);

      const oldMatches = findMatch(file.lines, oldTexts, 0, 0, false);
      const newMatches = findMatch(file.lines, newTexts, 0, 0, false);

      if (oldMatches.length !== 0 || newMatches.length === 0) {
        allAlreadyApplied = false;
      }

      const reversedOldLines = hunk.lines.map((line) => {
        if (line.kind === 'add') return { ...line, kind: 'del' as const };
        if (line.kind === 'del') return { ...line, kind: 'add' as const };
        return { ...line };
      });
      const reversedOldTexts = lineTexts(
        reversedOldLines.filter((line) => line.kind !== 'add'),
        config.ignore_trailing_whitespace,
      );
      const reversedMatches = findMatch(file.lines, reversedOldTexts, 0, 0, false);

      if (oldMatches.length !== 0 || newMatches.length !== 0 || reversedMatches.length === 0) {
        allReversed = false;
      }
    }
  }

  if (allAlreadyApplied) return 'already_applied';
  if (allReversed) return 'reversed';
  return null;
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  let end = value.length;
  while (end > 0 && Buffer.byteLength(value.slice(0, end), 'utf8') > maxBytes) {
    end -= 1;
  }
  return value.slice(0, end);
}

export async function applyUnifiedPatch(
  patch: string,
  config: ApplyPatchConfig,
  workspace: ApplyPatchWorkspace,
  dryRun = false,
): Promise<ApplyPatchResult> {
  const resolved: Required<ApplyPatchConfig> = {
    enabled: config.enabled ?? false,
    maxPatchBytes: clamp(config.maxPatchBytes ?? 65536, 1, 262144),
    maxFilesPerPatch: clamp(config.maxFilesPerPatch ?? 8, 1, 32),
    maxHunksPerPatch: clamp(config.maxHunksPerPatch ?? 32, 1, 128),
    maxLinesPerHunk: clamp(config.maxLinesPerHunk ?? 256, 1, 1024),
    maxFuzzLines: clamp(config.maxFuzzLines ?? 3, 0, 16),
    maxDryRunPreviewBytes: clamp(config.maxDryRunPreviewBytes ?? 8192, 1, 32768),
    ignore_trailing_whitespace: config.ignore_trailing_whitespace ?? false,
  };

  const patchBytes = Buffer.byteLength(patch, 'utf8');
  if (patchBytes > resolved.maxPatchBytes) {
    return {
      ok: false,
      applied: false,
      dry_run: dryRun,
      started: false,
      reason: 'patch_oversize',
      outcome: 'known_failure',
    };
  }

  const parsed = parseUnifiedPatch(patch);
  if (!parsed.ok) {
    return {
      ok: false,
      applied: false,
      dry_run: dryRun,
      started: false,
      reason: parsed.reason,
      outcome: 'known_failure',
    };
  }

  if (parsed.files.length === 0) {
    return {
      ok: false,
      applied: false,
      dry_run: dryRun,
      started: false,
      reason: 'patch_empty',
      outcome: 'known_failure',
    };
  }

  if (parsed.files.length > resolved.maxFilesPerPatch) {
    return {
      ok: false,
      applied: false,
      dry_run: dryRun,
      started: false,
      reason: 'patch_too_many_files',
      outcome: 'known_failure',
    };
  }

  const totalHunks = parsed.files.reduce((sum, file) => sum + file.hunks.length, 0);
  if (totalHunks > resolved.maxHunksPerPatch) {
    return {
      ok: false,
      applied: false,
      dry_run: dryRun,
      started: false,
      reason: 'patch_too_many_hunks',
      outcome: 'known_failure',
    };
  }

  for (const file of parsed.files) {
    for (const hunk of file.hunks) {
      if (hunk.lines.length > resolved.maxLinesPerHunk) {
        return {
          ok: false,
          applied: false,
          dry_run: dryRun,
          started: false,
          reason: 'patch_too_many_hunks',
          outcome: 'known_failure',
        };
      }
    }
  }

  if (workspace.isQuarantined) {
    const quarantined = await workspace.isQuarantined();
    if (quarantined) {
      return {
        ok: false,
        applied: false,
        dry_run: dryRun,
        started: false,
        reason: 'patch_workspace_quarantined',
        outcome: 'known_failure',
      };
    }
  }

  const fileStates: MutableFile[] = [];
  for (const parsedFile of parsed.files) {
    const read = await workspace.readFile(parsedFile.path);
    const content = read.exists ? read.content ?? '' : '';
    fileStates.push(createMutableFile(parsedFile.path, content, read.newline, parsedFile.isDelete));
  }

  const patchState = detectPatchState(fileStates, parsed.files, resolved);
  if (patchState === 'already_applied') {
    return {
      ok: false,
      applied: false,
      dry_run: dryRun,
      started: true,
      reason: 'patch_already_applied',
      outcome: 'known_failure',
    };
  }
  if (patchState === 'reversed') {
    return {
      ok: false,
      applied: false,
      dry_run: dryRun,
      started: true,
      reason: 'patch_reversed',
      outcome: 'known_failure',
    };
  }

  const diagnostics: HunkDiagnostic[] = [];
  for (let fileIndex = 0; fileIndex < parsed.files.length; fileIndex += 1) {
    const parsedFile = parsed.files[fileIndex];
    const file = fileStates[fileIndex];
    let fileOffset = 0;

    for (let hunkIndex = 0; hunkIndex < parsedFile.hunks.length; hunkIndex += 1) {
      const hunk = parsedFile.hunks[hunkIndex];
      const result = applyHunkToFile(file, hunk, hunkIndex, resolved, fileOffset);
      if (!result.ok) {
        if (result.reason === 'ambiguous') {
          return {
            ok: false,
            applied: false,
            dry_run: dryRun,
            started: true,
            reason: 'patch_ambiguous_hunk',
            outcome: 'known_failure',
            diagnostics: [
              {
                file: parsedFile.path,
                hunkIndex,
                expectedLine: hunk.oldStart + fileOffset,
              },
            ],
          };
        }

        const oldLines = oldSideLines(hunk);
        const oldTexts = lineTexts(oldLines, resolved.ignore_trailing_whitespace);
        const expectedIndex = hunk.oldStart - 1 + fileOffset;
        const foundIndex = file.lines.findIndex((_, index) =>
          matchesAt(file.lines, oldTexts, index),
        );
        diagnostics.push({
          file: parsedFile.path,
          hunkIndex,
          expectedLine: expectedIndex + 1,
          foundLine: foundIndex >= 0 ? foundIndex + 1 : undefined,
          offset: foundIndex >= 0 ? foundIndex - expectedIndex : undefined,
        });
        return {
          ok: false,
          applied: false,
          dry_run: dryRun,
          started: true,
          reason: 'patch_hunk_mismatch',
          outcome: 'known_failure',
          diagnostics,
        };
      }
      fileOffset += result.delta;
    }
  }

  if (dryRun) {
    const previews: Record<string, string> = {};
    for (const file of fileStates) {
      const content = serializeFile(file);
      previews[file.path] = truncateUtf8(content, resolved.maxDryRunPreviewBytes);
    }
    return {
      ok: true,
      applied: false,
      dry_run: true,
      started: false,
      outcome: 'success',
      previews,
      files: parsed.files.map((file) => file.path),
      termination_confirmed: true,
      cleanup_confirmed: true,
    };
  }

  const operations: FileWriteOperation[] = fileStates.map((file) => {
    if (file.isDelete) {
      return { path: file.path, delete: true };
    }
    return { path: file.path, content: serializeFile(file) };
  });

  let commit: CommitWritesResult;
  try {
    commit = await workspace.commitWrites(operations);
  } catch {
    return {
      ok: false,
      applied: false,
      dry_run: false,
      started: true,
      reason: 'patch_workspace_quarantined',
      outcome: 'unknown',
      termination_confirmed: false,
      cleanup_confirmed: false,
    };
  }

  if (commit.ok && commit.committed) {
    return {
      ok: true,
      applied: true,
      dry_run: false,
      started: true,
      outcome: 'success',
      files: parsed.files.map((file) => file.path),
      generation: commit.generation ?? workspace.getGeneration?.(),
      termination_confirmed: true,
      cleanup_confirmed: true,
    };
  }

  if (commit.rollback?.confirmed) {
    return {
      ok: false,
      applied: false,
      dry_run: false,
      started: true,
      reason: 'patch_rollback_complete',
      outcome: 'known_failure',
      termination_confirmed: true,
      cleanup_confirmed: true,
    };
  }

  return {
    ok: false,
    applied: false,
    dry_run: false,
    started: true,
    reason: 'patch_workspace_quarantined',
    outcome: 'unknown',
    termination_confirmed: false,
    cleanup_confirmed: false,
  };
}
