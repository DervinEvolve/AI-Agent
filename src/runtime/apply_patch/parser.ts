export type PatchParseResult =
  | { ok: true; files: ParsedPatchFile[] }
  | { ok: false; reason: string; diagnostics?: PatchDiagnostic[] };

export interface PatchDiagnostic {
  file?: string;
  hunkIndex?: number;
  line?: number;
  message: string;
}

export interface ParsedPatchFile {
  oldPath: string | null;
  newPath: string | null;
  path: string;
  isCreate: boolean;
  isDelete: boolean;
  hunks: ParsedHunk[];
  modeOnly: boolean;
}

export interface ParsedHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: ParsedHunkLine[];
}

export interface ParsedHunkLine {
  kind: 'context' | 'add' | 'del';
  text: string;
  noNewline: boolean;
}

function fail(reason: string, message: string, diagnostics: PatchDiagnostic[] = []): PatchParseResult {
  return { ok: false, reason, diagnostics: [{ message }, ...diagnostics] };
}

function parseHeaderPath(line: string, marker: '---' | '+++'): string | null {
  const rest = line.slice(marker.length).trim();
  if (!rest) return null;

  let path = rest;
  if (path.startsWith('"')) {
    const end = path.indexOf('"', 1);
    if (end === -1) return null;
    path = path.slice(1, end);
  } else {
    const tab = path.indexOf('\t');
    if (tab >= 0) path = path.slice(0, tab).trim();
  }

  if (path.length > 0 && (path.startsWith('a/') || path.startsWith('b/'))) {
    path = path.slice(2);
  }

  return path;
}

function validateWorkspacePath(path: string): string | null {
  if (path === '') return 'patch_path_refused';
  if (path.startsWith('/')) return 'patch_path_refused';
  if (path.includes('\\')) return 'patch_path_refused';
  if (/^[a-zA-Z]:/.test(path)) return 'patch_path_refused';

  const segments = path.split('/');
  if (segments.some((segment) => segment === '..' || segment === '.git')) {
    return 'patch_path_refused';
  }
  if (segments.some((segment) => segment === '')) {
    return 'patch_path_refused';
  }

  return null;
}

function parseHunkHeader(line: string): { oldStart: number; oldCount: number; newStart: number; newCount: number } | null {
  const match = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/);
  if (!match) return null;

  const oldStart = Number(match[1]);
  const oldCount = match[2] === undefined ? 1 : Number(match[2]);
  const newStart = Number(match[3]);
  const newCount = match[4] === undefined ? 1 : Number(match[4]);

  if (!Number.isInteger(oldStart) || !Number.isInteger(oldCount) || !Number.isInteger(newStart) || !Number.isInteger(newCount)) {
    return null;
  }
  if (oldCount < 0 || newCount < 0) return null;

  return { oldStart, oldCount, newStart, newCount };
}

export function parseUnifiedPatch(input: string): PatchParseResult {
  if (input.trim() === '') {
    return fail('patch_empty', 'patch is empty');
  }

  const hasCRLF = input.includes('\r\n');
  const withoutCRLF = input.replace(/\r\n/g, '');
  const hasLoneLF = withoutCRLF.includes('\n');
  if (hasCRLF && hasLoneLF) {
    return fail('patch_parse_error', 'patch mixes CRLF and LF line endings');
  }

  const normalized = input.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rawLines = normalized.split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  const files: ParsedPatchFile[] = [];
  let currentFile: ParsedPatchFile | null = null;
  let currentHunk: ParsedHunk | null = null;
  let modeChangeSeen = false;

  const finalizeHunk = (): PatchParseResult | null => {
    if (!currentHunk || !currentFile) return null;
    const oldSide = currentHunk.lines.filter((line) => line.kind !== 'add');
    const newSide = currentHunk.lines.filter((line) => line.kind !== 'del');
    if (oldSide.length !== currentHunk.oldCount || newSide.length !== currentHunk.newCount) {
      return fail('patch_parse_error', `hunk count mismatch for ${currentFile.path || currentFile.newPath || currentFile.oldPath || '<unknown>'}`);
    }
    currentFile.hunks.push(currentHunk);
    currentHunk = null;
    return null;
  };

  const finalizeFile = (): PatchParseResult | null => {
    if (!currentFile) return null;

    const oldPath = currentFile.oldPath;
    const newPath = currentFile.newPath;
    if (oldPath === null && newPath === null) {
      return fail('patch_parse_error', 'file section missing ---/+++ headers');
    }

    let path: string;
    let isCreate = false;
    let isDelete = false;

    if (oldPath === '/dev/null' && newPath !== '/dev/null' && newPath !== null) {
      isCreate = true;
      path = newPath;
    } else if (newPath === '/dev/null' && oldPath !== '/dev/null' && oldPath !== null) {
      isDelete = true;
      path = oldPath;
    } else if (oldPath !== null && newPath !== null && oldPath === newPath) {
      path = oldPath;
    } else {
      return fail('patch_path_refused', `old and new paths differ: ${oldPath ?? '<null>'} -> ${newPath ?? '<null>'}`);
    }

    const pathError = validateWorkspacePath(path);
    if (pathError) {
      return fail(pathError, `refused workspace path: ${path}`);
    }

    if (currentFile.hunks.length === 0 && modeChangeSeen) {
      return fail('patch_parse_error', 'mode-only patches are not supported');
    }

    currentFile.path = path;
    currentFile.isCreate = isCreate;
    currentFile.isDelete = isDelete;
    currentFile.modeOnly = currentFile.hunks.length === 0 && modeChangeSeen;
    files.push(currentFile);
    currentFile = null;
    modeChangeSeen = false;
    return null;
  };

  for (const line of rawLines) {
    if (line.startsWith('diff --git ')) {
      const finalized = finalizeFile();
      if (finalized) return finalized;
      currentFile = {
        oldPath: null,
        newPath: null,
        path: '',
        isCreate: false,
        isDelete: false,
        hunks: [],
        modeOnly: false,
      };
      continue;
    }

    if (line.startsWith('index ') || line.startsWith('similarity index ')) {
      continue;
    }

    if (line.startsWith('old mode ') || line.startsWith('new mode ')) {
      modeChangeSeen = true;
      continue;
    }

    if (line.startsWith('rename from ') || line.startsWith('rename to ') || line.startsWith('copy from ') || line.startsWith('copy to ')) {
      return fail('patch_path_refused', 'rename/copy patches are not supported');
    }

    if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
      return fail('patch_binary_refused', 'binary patches are not supported');
    }

    if (line.startsWith('--- ')) {
      const finalized = finalizeHunk();
      if (finalized) return finalized;
      if (!currentFile) {
        currentFile = {
          oldPath: null,
          newPath: null,
          path: '',
          isCreate: false,
          isDelete: false,
          hunks: [],
          modeOnly: false,
        };
      }
      currentFile.oldPath = parseHeaderPath(line, '---');
      continue;
    }

    if (line.startsWith('+++ ')) {
      const finalized = finalizeHunk();
      if (finalized) return finalized;
      if (!currentFile) {
        currentFile = {
          oldPath: null,
          newPath: null,
          path: '',
          isCreate: false,
          isDelete: false,
          hunks: [],
          modeOnly: false,
        };
      }
      currentFile.newPath = parseHeaderPath(line, '+++');
      continue;
    }

    if (line.startsWith('@@ ')) {
      const finalized = finalizeHunk();
      if (finalized) return finalized;
      if (!currentFile) {
        return fail('patch_parse_error', 'hunk header without file headers');
      }
      const header = parseHunkHeader(line);
      if (!header) {
        return fail('patch_parse_error', `malformed hunk header: ${line}`);
      }
      currentHunk = {
        oldStart: header.oldStart,
        oldCount: header.oldCount,
        newStart: header.newStart,
        newCount: header.newCount,
        lines: [],
      };
      continue;
    }

    if (currentHunk) {
      if (line === '\\ No newline at end of file') {
        if (currentHunk.lines.length === 0) {
          return fail('patch_parse_error', 'no-newline marker without a preceding line');
        }
        currentHunk.lines[currentHunk.lines.length - 1].noNewline = true;
        continue;
      }

      if (line.startsWith(' ')) {
        currentHunk.lines.push({ kind: 'context', text: line.slice(1), noNewline: false });
      } else if (line.startsWith('+')) {
        currentHunk.lines.push({ kind: 'add', text: line.slice(1), noNewline: false });
      } else if (line.startsWith('-')) {
        currentHunk.lines.push({ kind: 'del', text: line.slice(1), noNewline: false });
      } else {
        return fail('patch_parse_error', `unexpected hunk body line: ${line}`);
      }
      continue;
    }

    if (line.trim() === '') {
      continue;
    }

    return fail('patch_parse_error', `unexpected patch line: ${line}`);
  }

  const finalizedHunk = finalizeHunk();
  if (finalizedHunk) return finalizedHunk;
  const finalizedFile = finalizeFile();
  if (finalizedFile) return finalizedFile;

  if (files.length === 0) {
    return fail('patch_empty', 'patch contains no files');
  }

  const totalHunks = files.reduce((sum, file) => sum + file.hunks.length, 0);
  if (totalHunks === 0) {
    return fail('patch_empty', 'patch contains no hunks');
  }

  return { ok: true, files };
}
