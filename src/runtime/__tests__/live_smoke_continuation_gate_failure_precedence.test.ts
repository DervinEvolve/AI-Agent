import { describe, expect, it } from 'vitest';
import {
  assessContinuationGate,
  gateFile,
  type CommandResult,
  type ContinuationGateEvidence,
  type GateCaseEvidence,
  type GateCaseStatus,
  type GateFileEvidence,
} from '../live_smoke_continuation_gate';

const HEAD = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function command(exitCode: number | null, timedOut = false, elapsedMs = 12): CommandResult {
  return { exitCode, timedOut, elapsedMs, stdout: '', stderr: '' };
}

function cases(status: GateCaseStatus): readonly GateCaseEvidence[] {
  return ['native call', 'serializer bytes'].map((name): GateCaseEvidence => ({ name, status }));
}

function filesWith(status: GateCaseStatus, exitCode: number | null, timedOut = false, elapsedMs = 12): readonly GateFileEvidence[] {
  return ['a.test.ts', 'b.test.ts'].map((name): GateFileEvidence =>
    gateFile(name, command(exitCode, timedOut, elapsedMs), cases(status)),
  );
}

function evidence(
  files: readonly GateFileEvidence[],
  treeClean = true,
  testedSha = HEAD,
  headSha = HEAD,
): ContinuationGateEvidence {
  return {
    testedSha,
    headSha,
    treeClean,
    files,
    requiredFiles: ['a.test.ts', 'b.test.ts'],
    requiredCases: ['native call', 'serializer bytes'],
  };
}

describe('continuation gate failure precedence', () => {
  it('prefers a dirty tree over a reproduced matrix failure', () => {
    const input = evidence(filesWith('failed', 1), false);
    const before = JSON.stringify(input);
    const decision = assessContinuationGate(input);
    expect(JSON.stringify(input)).toBe(before);
    expect(decision.classification).toBe('blocked');
    expect(decision.reason).toBe('dirty_tree');
    expect(decision.score_available).toBe(false);
    expect(decision.pass_count).toBeNull();
    expect(decision.liveArmExecuted).toBe(false);
  });

  it('prefers could-not-run over a failing status when the command timed out', () => {
    const decision = assessContinuationGate(evidence(filesWith('failed', 1, true)));
    expect(decision.classification).toBe('blocked');
    expect(decision.reason).toBe('could_not_run');
    expect(decision.pass_count).toBeNull();
  });

  it('prefers title mismatch over matrix_failed when the reporter omitted a required title', () => {
    const mismatched = ['a.test.ts', 'b.test.ts'].map((name): GateFileEvidence =>
      gateFile(name, command(1), [{ name: 'some other title', status: 'failed' }]),
    );
    const decision = assessContinuationGate(evidence(mismatched));
    expect(decision.classification).toBe('blocked');
    expect(decision.reason).toBe('title_mismatch');
  });

  it('classifies a reproduced failing invocation as matrix_failed without a zero score', () => {
    const decision = assessContinuationGate(evidence(filesWith('failed', 1)));
    expect(decision.classification).toBe('matrix_failed');
    expect(decision.reason).toBe('matrix_failed');
    expect(decision.score_available).toBe(false);
    expect(decision.pass_count).toBeNull();
    expect(decision.tasks).toHaveLength(6);
    for (const task of decision.tasks) {
      expect(task.executed).toBe(false);
    }
  });

  it('rebuilds file evidence with spreads instead of assigning exitCode or files', () => {
    const original = evidence(filesWith('passed', 0));
    const rebuiltFiles = original.files.map((file): GateFileEvidence => ({
      name: file.name,
      exitCode: file.name === 'a.test.ts' ? 1 : file.exitCode,
      timedOut: file.timedOut,
      elapsedMs: file.elapsedMs,
      stdout: file.stdout,
      stderr: file.stderr,
      cases: file.cases.map((item): GateCaseEvidence => ({ name: item.name, status: 'failed' })),
    }));
    const rebuilt = evidence(rebuiltFiles);
    expect(original.files[0].exitCode).toBe(0);
    expect(original.files[0].cases[0].status).toBe('passed');
    expect(rebuilt.files[0].exitCode).toBe(1);
    expect(assessContinuationGate(rebuilt).classification).toBe('matrix_failed');
    expect(assessContinuationGate(original).classification).toBe('passed');
  });

  it('does not mutate a frozen input while assessing', () => {
    const input = evidence(filesWith('passed', 0));
    Object.freeze(input);
    Object.freeze(input.files);
    for (const file of input.files) {
      Object.freeze(file);
      Object.freeze(file.cases);
    }
    expect(() => assessContinuationGate(input)).not.toThrow();
    expect(assessContinuationGate(input).classification).toBe('passed');
  });

  it('blocks sha mismatch and invalid rev-parse arguments before matrix classification', () => {
    expect(assessContinuationGate(evidence(filesWith('failed', 1), true, HEAD, OTHER)).reason).toBe('sha_mismatch');
    expect(assessContinuationGate(evidence(filesWith('passed', 0), true, 'not-a-rev', HEAD)).reason).toBe('invalid_sha');
  });

  it('blocks skipped and todo required cases instead of treating them as passes', () => {
    expect(assessContinuationGate(evidence(filesWith('skipped', 0))).reason).toBe('skipped_or_todo');
    expect(assessContinuationGate(evidence(filesWith('todo', 0))).reason).toBe('skipped_or_todo');
  });
});
