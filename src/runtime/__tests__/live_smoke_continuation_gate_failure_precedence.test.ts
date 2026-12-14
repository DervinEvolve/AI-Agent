import { describe, expect, it } from 'vitest';
import {
  assessContinuationGate,
  CONTINUATION_GATE_MANIFEST,
  type ContinuationGateEvidence,
} from '../live_smoke_continuation_gate';

// Scripted policy evidence only: these inputs do not represent executed
// continuation tests, provider traces, or a live trial.
function completeEvidence(): ContinuationGateEvidence {
  return {
    testedSha: CONTINUATION_GATE_MANIFEST.inspectedMainSha,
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

 describe('continuation gate failure precedence over missing evidence', () => {
  for (const requiredFile of CONTINUATION_GATE_MANIFEST.files) {
    it(`preserves a failed invocation when only ${requiredFile.path} is available`, () => {
      const input = completeEvidence();
      for (const file of input.files) {
        if (file.path === requiredFile.path) file.exitCode = 1;
      }
      const sha = CONTINUATION_GATE_MANIFEST.inspectedMainSha;
      const completeResult = assessContinuationGate(sha, input);
      expect(completeResult.status).not.toBe('pass');
      expect(completeResult.status).not.toBe('could-not-run');

      input.files = input.files.filter(file => file.path === requiredFile.path);
      const before = structuredClone(input);
      const partialResult = assessContinuationGate(sha, input);
      expect(partialResult.status).toBe(completeResult.status);
      expect(partialResult.score_available).toBe(false);
      expect(partialResult.pass_count).toBeNull();
      expect(input).toEqual(before);
    });
  }
});
