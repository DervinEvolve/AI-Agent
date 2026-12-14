import { describe, expect, it } from 'vitest';
import {
  assessContinuationGate,
  CONTINUATION_GATE_MANIFEST,
  type ContinuationGateEvidence,
} from '../live_smoke_continuation_gate';

const sha = CONTINUATION_GATE_MANIFEST.inspectedMainSha;
// Scripted gate-policy inputs, not recorded test execution or provider traces.
function evidence(): ContinuationGateEvidence {
  return {
    testedSha: sha,
    dirtyTree: false,
    files: CONTINUATION_GATE_MANIFEST.files.map(file => ({
      path: file.path,
      exitCode: 0,
      timedOut: false,
      elapsedMs: 1,
      cases: file.cases.map(name => ({ name, status: 'passed' })),
    })),
  };
}

describe('live smoke continuation evidence admission', () => {
  it('requires execution, not supplied source coverage', () => {
    expect(assessContinuationGate(sha, null)).toMatchObject({
      status: 'could-not-run', reason: 'execution_unavailable', score_available: false, pass_count: null,
    });
  });

  it('accepts complete revision-bound evidence without manufacturing a live score', () => {
    const input = evidence();
    const before = structuredClone(input);
    const result = assessContinuationGate(sha, input);
    expect(result.status).toBe('pass');
    expect(Object.values(result.passedCounts)).toEqual([3, 9]);
    expect(result.score_available).toBe(false);
    expect(result.pass_count).toBeNull();
    expect(input).toEqual(before);
  });

  it('rejects stale and dirty checkouts', () => {
    expect(assessContinuationGate('a'.repeat(40), evidence()).reason).toBe('revision_mismatch');
    expect(assessContinuationGate(sha, { ...evidence(), dirtyTree: true }).reason).toBe('dirty_tree');
  });

  it('requires each case, including both reasoning continuation variants', () => {
    for (const required of CONTINUATION_GATE_MANIFEST.files) {
      for (const name of required.cases) {
        const input = evidence();
        input.files = input.files.map(file => file.path === required.path
          ? { ...file, cases: file.cases.filter(test => test.name !== name) }
          : file);
        expect(assessContinuationGate(sha, input).reason, name).toBe('case_evidence_missing');
      }
    }
  });

  it.each(['skipped', 'todo'] as const)('does not accept %s cases as execution', status => {
    const input = evidence();
    input.files = input.files.map(file => ({ ...file, cases: file.cases.map(test => ({ ...test, status })) }));
    expect(assessContinuationGate(sha, input).status).toBe('could-not-run');
  });

  it('retains nonzero inner exits and classifies reproduced failures before missing files', () => {
    const input = evidence();
    input.files = input.files.slice(1).map(file => ({ ...file, exitCode: 1 }));
    expect(assessContinuationGate(sha, input)).toMatchObject({ status: 'fail', reason: 'matrix_failed' });
  });

  it('rejects timeouts, collected-only runs and duplicate file evidence', () => {
    const input = evidence();
    expect(assessContinuationGate(sha, { ...input, files: input.files.map(file => ({ ...file, timedOut: true })) }).status).toBe('could-not-run');
    expect(assessContinuationGate(sha, { ...input, files: input.files.map(file => ({ ...file, exitCode: null })) }).status).toBe('could-not-run');
    expect(assessContinuationGate(sha, { ...input, files: [...input.files, ...input.files] }).reason).toBe('file_evidence_missing');
  });

  it('does not echo arbitrary diagnostics into the bounded decision', () => {
    const input = evidence();
    input.files = input.files.map(file => ({ ...file, cases: [{ name: 'credential-shaped-private-value', status: 'failed' }] }));
    expect(JSON.stringify(assessContinuationGate(sha, input))).not.toContain('credential-shaped-private-value');
  });
});
