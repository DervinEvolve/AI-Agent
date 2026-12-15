/**
 * Continuation-gate assessor for cap_live_smoke_delivery_128.
 *
 * Policy and typing only. This module does not start a runner, open a socket,
 * or read a model key. A live score is not produced here: pass_count stays null
 * and score_available stays false until a later keyed non-CI session executes
 * an existing runner. Main has no such runner, so the live arm stays blocked.
 *
 * testedSha is an argument (git rev-parse HEAD of the tree just tested), never
 * a SHA constant in this file.
 */
import { BASELINE_TASK_IDS } from './eval_baseline_blocked';

export type GateCaseStatus = 'passed' | 'failed' | 'skipped' | 'todo';

export interface GateCaseEvidence {
  readonly name: string;
  readonly status: GateCaseStatus;
}

/** Process result. timedOut is required so a hang is not read as exit 0. */
export interface CommandResult {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly elapsedMs: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** exitCode lives on the file element and is not mutated by the assessor. */
export interface GateFileEvidence {
  readonly name: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly elapsedMs: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly cases: readonly GateCaseEvidence[];
}

export interface ContinuationGateEvidence {
  readonly testedSha: string;
  readonly headSha: string;
  readonly treeClean: boolean;
  readonly files: readonly GateFileEvidence[];
  readonly requiredFiles: readonly string[];
  readonly requiredCases: readonly string[];
}

export interface LiveTaskRecord {
  readonly task_id: string;
  readonly executed: false;
}

export interface GateAssessment {
  readonly classification: 'passed' | 'matrix_failed' | 'blocked';
  readonly reason: string | null;
  readonly score_available: false;
  readonly pass_count: null;
  readonly liveArmExecuted: false;
  readonly testedSha: string;
  readonly tasks: readonly LiveTaskRecord[];
}

export const CONTINUATION_GATE_FILES: readonly string[] = [
  'src/runtime/__tests__/cap_provider_transcript_106_matrix.test.ts',
  'src/runtime/__tests__/cap_provider_transcript_106_e113_cases.test.ts',
];

/** it() titles the vitest reporter must actually emit. Not a planned-run list. */
export const CONTINUATION_REPORTER_TITLES: readonly string[] = [
  'verifies request serializer exports are defined and functions',
  'guarantees byte-identical serialization without mutation or wrapper drift',
  'evaluates ActionDecoder against test matrix cases and emits per-case kind/reason diagnostics',
  'serializer imports resolve to functions (import unresolved is not a decoder failure)',
  'case native: a well-formed single native call decodes native',
  'case legacy: an envelope without tool_calls decodes legacy',
  'case malformed (unparseable arguments): decodes rejected',
  'case malformed (empty provider id): decodes rejected',
  'case malformed (tool_calls not an array): decodes rejected',
  'slice policy, batch dispatcher not mounted: two native calls in one turn are rejected',
  'reasoning_details present',
  'reasoning_details absent',
];

const SHA_RE = /^[0-9a-f]{40}$/;

export function gateCase(name: string, status: GateCaseStatus): GateCaseEvidence {
  return { name, status };
}

export function gateFile(
  name: string,
  command: CommandResult,
  cases: readonly GateCaseEvidence[],
): GateFileEvidence {
  return {
    name,
    exitCode: command.exitCode,
    timedOut: command.timedOut,
    elapsedMs: command.elapsedMs,
    stdout: command.stdout,
    stderr: command.stderr,
    cases: cases.map((item): GateCaseEvidence => ({ name: item.name, status: item.status })),
  };
}

export function unexecutedLiveTasks(): readonly LiveTaskRecord[] {
  return BASELINE_TASK_IDS.map((task_id): LiveTaskRecord => ({ task_id, executed: false }));
}

function isStatus(value: string): value is GateCaseStatus {
  return value === 'passed' || value === 'failed' || value === 'skipped' || value === 'todo';
}

function reporterStatus(mark: string): GateCaseStatus | null {
  if (mark === '\u2713' || mark === '\u221a' || mark === '\u2714' || mark === 'PASS') return 'passed';
  if (mark === '\u00d7' || mark === '\u2716' || mark === '\u2715' || mark === 'FAIL') return 'failed';
  if (mark === '\u2193' || mark === '\u25cb' || mark === 'SKIP') return 'skipped';
  if (mark === 'TODO') return 'todo';
  return null;
}

/** Parse vitest verbose/default glyphs into case evidence. Unknown lines are ignored. */
export function casesFromReporterOutput(stdout: string): GateCaseEvidence[] {
  const found: GateCaseEvidence[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\S+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const status = reporterStatus(match[1]);
    if (!status) continue;
    found.push({ name: match[2], status });
  }
  return found;
}

export function reporterTitle(name: string): string {
  const parts = name.split(' > ');
  return parts[parts.length - 1] ?? name;
}

function titlesMatch(emitted: string, required: string): boolean {
  return emitted === required || reporterTitle(emitted) === required;
}

function copyEvidence(input: ContinuationGateEvidence): ContinuationGateEvidence {
  return {
    testedSha: input.testedSha,
    headSha: input.headSha,
    treeClean: input.treeClean,
    requiredFiles: input.requiredFiles.map((name): string => name),
    requiredCases: input.requiredCases.map((name): string => name),
    files: input.files.map((file): GateFileEvidence => ({
      name: file.name,
      exitCode: file.exitCode,
      timedOut: file.timedOut,
      elapsedMs: file.elapsedMs,
      stdout: file.stdout,
      stderr: file.stderr,
      cases: file.cases.map((item): GateCaseEvidence => ({ name: item.name, status: item.status })),
    })),
  };
}

function blocked(testedSha: string, reason: string): GateAssessment {
  return {
    classification: 'blocked',
    reason,
    score_available: false,
    pass_count: null,
    liveArmExecuted: false,
    testedSha,
    tasks: unexecutedLiveTasks(),
  };
}

function couldNotRun(file: GateFileEvidence): boolean {
  if (file.timedOut) return true;
  if (file.exitCode === null) return true;
  if (typeof file.elapsedMs !== 'number') return true;
  if (!Number.isFinite(file.elapsedMs) || file.elapsedMs < 0) return true;
  return false;
}

function caseFor(file: GateFileEvidence, required: string): GateCaseEvidence | null {
  for (const item of file.cases) {
    if (titlesMatch(item.name, required)) return item;
  }
  return null;
}

/**
 * Decide the continuation gate without mutating input.
 * Precedence: dirty_tree, invalid_sha, sha_mismatch, missing_file,
 * duplicate_file, missing_cases, could_not_run, title_mismatch,
 * skipped_or_todo, matrix_failed, then passed.
 * A pass is decoder-plus-serializer evidence only, never a live score.
 */
export function assessContinuationGate(input: ContinuationGateEvidence): GateAssessment {
  const evidence = copyEvidence(input);
  const testedSha = evidence.testedSha;

  if (!evidence.treeClean) return blocked(testedSha, 'dirty_tree');

  if (!SHA_RE.test(evidence.testedSha) || !SHA_RE.test(evidence.headSha)) {
    return blocked(testedSha, 'invalid_sha');
  }
  if (evidence.testedSha !== evidence.headSha) return blocked(testedSha, 'sha_mismatch');

  if (evidence.requiredFiles.length === 0) return blocked(testedSha, 'missing_file');

  const seen = new Map<string, GateFileEvidence>();
  for (const file of evidence.files) {
    if (seen.has(file.name)) return blocked(testedSha, 'duplicate_file');
    seen.set(file.name, file);
  }
  for (const required of evidence.requiredFiles) {
    if (!seen.has(required)) return blocked(testedSha, 'missing_file');
  }

  if (evidence.requiredCases.length === 0) return blocked(testedSha, 'missing_cases');

  const requiredFiles = evidence.requiredFiles.map((name): GateFileEvidence => {
    const file = seen.get(name);
    if (!file) {
      return {
        name,
        exitCode: null,
        timedOut: false,
        elapsedMs: 0,
        stdout: '',
        stderr: '',
        cases: [],
      };
    }
    return file;
  });

  for (const file of requiredFiles) {
    if (couldNotRun(file)) return blocked(testedSha, 'could_not_run');
  }

  for (const file of requiredFiles) {
    for (const item of file.cases) {
      if (!isStatus(item.status)) return blocked(testedSha, 'invalid_status');
    }
  }

  for (const required of evidence.requiredCases) {
    let found = false;
    for (const file of requiredFiles) {
      if (caseFor(file, required)) {
        found = true;
        break;
      }
    }
    if (!found) return blocked(testedSha, 'title_mismatch');
  }

  for (const required of evidence.requiredCases) {
    for (const file of requiredFiles) {
      const item = caseFor(file, required);
      if (!item) continue;
      if (item.status === 'skipped' || item.status === 'todo') {
        return blocked(testedSha, 'skipped_or_todo');
      }
    }
  }

  let matrixFailed = false;
  for (const file of requiredFiles) {
    if (file.exitCode !== 0) matrixFailed = true;
    for (const item of file.cases) {
      if (item.status === 'failed') matrixFailed = true;
    }
  }
  for (const required of evidence.requiredCases) {
    for (const file of requiredFiles) {
      const item = caseFor(file, required);
      if (item && item.status !== 'passed') matrixFailed = true;
    }
  }
  if (matrixFailed) {
    return {
      classification: 'matrix_failed',
      reason: 'matrix_failed',
      score_available: false,
      pass_count: null,
      liveArmExecuted: false,
      testedSha,
      tasks: unexecutedLiveTasks(),
    };
  }

  return {
    classification: 'passed',
    reason: null,
    score_available: false,
    pass_count: null,
    liveArmExecuted: false,
    testedSha,
    tasks: unexecutedLiveTasks(),
  };
}
