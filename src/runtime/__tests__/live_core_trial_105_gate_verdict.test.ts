import { describe, expect, it } from 'vitest';
import {
  CONFLICT_110_228_RESOLVED,
  DECODER_KIND_CONTRACT,
  LIVE_MODEL_ID,
  MAX_PROVIDER_ATTEMPTS,
  REQUIRED_MATRIX_CASES,
  admitProviderAttempt,
  buildToolResultMessage,
  classifyReasoningCoverage,
  evaluateLiveCoreTrialGate,
  initialAdmissionState,
  preserveAssistantContinuation,
  recordProviderAttempt,
  toolResultIsOpenAiShape,
  type GateInput,
  type MatrixObservation,
  type PreflightRecord,
} from '../live_core_trial_105_gate';

const SHA = 'e2b2d501d2a1b0dcc0b376cf38e2762b2b836630';

function preflight(overrides: Partial<PreflightRecord> = {}): PreflightRecord {
  return {
    originMainSha: SHA,
    headSha: SHA,
    fetchOk: true,
    checkoutOk: true,
    clean: true,
    ...overrides,
  };
}

function matrix(overrides: Partial<MatrixObservation> = {}): MatrixObservation {
  return {
    exitStatus: 0,
    completed: true,
    countsPublished: true,
    collected: REQUIRED_MATRIX_CASES.length,
    passed: REQUIRED_MATRIX_CASES.length,
    failed: 0,
    skipped: 0,
    caseNames: [...REQUIRED_MATRIX_CASES],
    failedCaseNames: [],
    skippedCaseNames: [],
    deferredCaseNames: [],
    files: [
      'src/runtime/__tests__/cap_provider_transcript_106_matrix.test.ts',
      'src/runtime/__tests__/request_serializer.test.ts',
    ],
    productionBinding: true,
    ...overrides,
  };
}

function gate(partial: Partial<GateInput> & Pick<GateInput, 'preflight'>): GateInput {
  return partial;
}

describe('live_core_trial_105 verdict arithmetic', () => {
  it('admits at most 15 sequential attempts and refuses the 16th', () => {
    let state = initialAdmissionState();
    expect(state.attemptsUsed).toBe(0);
    expect(state.remaining).toBe(MAX_PROVIDER_ATTEMPTS);

    for (let i = 0; i < MAX_PROVIDER_ATTEMPTS; i += 1) {
      const decision = admitProviderAttempt(state);
      expect(decision.admitted).toBe(true);
      state = recordProviderAttempt(state);
      expect(state.attemptsUsed).toBe(i + 1);
      expect(state.remaining).toBe(MAX_PROVIDER_ATTEMPTS - (i + 1));
    }

    expect(state.attemptsUsed).toBe(15);
    expect(state.remaining).toBe(0);
    const blocked = admitProviderAttempt(state);
    expect(blocked.admitted).toBe(false);
    expect(blocked.reason).toBe('attempt_cap');
    const stillFull = recordProviderAttempt(state);
    expect(stillFull.attemptsUsed).toBe(15);
    expect(stillFull.remaining).toBe(0);
  });

  it('keeps tool results in OpenAI shape and echoes reasoning_details only when present', () => {
    const details = [{ type: 'reasoning.encrypted', data: 'unchanged-blob' }];
    const withDetails = buildToolResultMessage({
      toolCallId: 'call_105',
      content: '{"ok":true}',
      reasoningDetails: details,
    });
    expect(toolResultIsOpenAiShape(withDetails)).toBe(true);
    expect(withDetails).toEqual({
      role: 'tool',
      tool_call_id: 'call_105',
      content: '{"ok":true}',
      reasoning_details: details,
    });
    expect(withDetails.reasoning_details).toBe(details);

    const without = buildToolResultMessage({
      toolCallId: 'call_106',
      content: 'plain',
    });
    expect(without).toEqual({
      role: 'tool',
      tool_call_id: 'call_106',
      content: 'plain',
    });
    expect(without).not.toHaveProperty('reasoning_details');
    expect(toolResultIsOpenAiShape({ role: 'assistant', tool_call_id: 'x', content: 'y' })).toBe(
      false,
    );
  });

  it('preserves assistant tool_calls and distinguishes reasoning coverage from ordinary continuation', () => {
    const calls = [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } }];
    const details = [{ step: 1 }];
    const preserved = preserveAssistantContinuation({
      role: 'assistant',
      content: null,
      tool_calls: calls,
      reasoning_details: details,
    });
    expect(preserved.tool_calls).toBe(calls);
    expect(preserved.reasoning_details).toBe(details);
    expect(preserved.preserved).toBe(true);

    expect(
      classifyReasoningCoverage({
        messages: [preserved],
        toolCallContinuations: 2,
      }),
    ).toEqual({
      reasoningDetailsMessages: 1,
      ordinaryToolCallContinuations: 2,
      absenceIsMissingSeam: false,
    });

    const ordinary = preserveAssistantContinuation({
      role: 'assistant',
      tool_calls: calls,
    });
    expect(ordinary.reasoning_details).toBeUndefined();
    expect(
      classifyReasoningCoverage({
        messages: [ordinary],
        toolCallContinuations: 1,
      }).reasoningDetailsMessages,
    ).toBe(0);
  });

  it('opens a live arm only when main is green and refuses repair on that path', () => {
    const verdict = evaluateLiveCoreTrialGate(
      gate({
        preflight: preflight(),
        matrix: matrix(),
        suiteCompleted: true,
        epoch110Failures: [{ testName: 'should-not-be-used', decoderRejectionReason: 'unused' }],
      }),
    );
    expect(verdict.verdict).toBe('live_arm_eligible');
    expect(verdict.allowRepair).toBe(false);
    expect(verdict.allowLiveArm).toBe(true);
    expect(verdict.couldNotRun).toBe(false);
    expect(verdict.modelId).toBe(LIVE_MODEL_ID);
    expect(verdict.maxProviderAttempts).toBe(15);
    expect(verdict.conflict110228Resolved).toBe(CONFLICT_110_228_RESOLVED);
    expect(verdict.decoderKindContract).toEqual([...DECODER_KIND_CONTRACT]);
  });

  it('allows repair only for demonstrated epoch-110 failures when the matrix is not green', () => {
    const failing = matrix({
      exitStatus: 1,
      passed: REQUIRED_MATRIX_CASES.length - 1,
      failed: 1,
      failedCaseNames: ['native_tool_call_roundtrip'],
    });
    const verdict = evaluateLiveCoreTrialGate(
      gate({
        preflight: preflight(),
        matrix: failing,
        suiteCompleted: true,
        epoch110Failures: [
          {
            testName: 'native_tool_call_roundtrip',
            decoderRejectionReason: 'missing_tool_call_id',
          },
        ],
      }),
    );
    expect(verdict.verdict).toBe('repair_only');
    expect(verdict.allowLiveArm).toBe(false);
    expect(verdict.allowRepair).toBe(true);
    expect(verdict.repairSeams).toEqual([
      {
        testName: 'native_tool_call_roundtrip',
        decoderRejectionReason: 'missing_tool_call_id',
      },
    ]);
  });

  it('treats zero collection, dirty preflight, and incomplete suite as could-not-run', () => {
    const zero = evaluateLiveCoreTrialGate(
      gate({
        preflight: preflight(),
        matrix: matrix({
          exitStatus: 0,
          collected: 0,
          passed: 0,
          caseNames: [],
        }),
        suiteCompleted: true,
      }),
    );
    expect(zero.verdict).toBe('could_not_run');
    expect(zero.allowLiveArm).toBe(false);
    expect(zero.allowRepair).toBe(false);
    expect(zero.reason).toBe('zero_collection');

    const dirty = evaluateLiveCoreTrialGate(
      gate({
        preflight: preflight({ clean: false }),
        matrix: matrix(),
        suiteCompleted: true,
      }),
    );
    expect(dirty.verdict).toBe('could_not_run');
    expect(dirty.reason).toBe('preflight_not_clean');

    const mismatch = evaluateLiveCoreTrialGate(
      gate({
        preflight: preflight({ headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }),
        matrix: matrix(),
        suiteCompleted: true,
      }),
    );
    expect(mismatch.reason).toBe('sha_mismatch');

    const incomplete = evaluateLiveCoreTrialGate(
      gate({
        preflight: preflight(),
        matrix: matrix(),
        suiteCompleted: false,
      }),
    );
    expect(incomplete.reason).toBe('suite_incomplete');
    expect(incomplete.couldNotRun).toBe(true);
  });

  it('does not treat an exit-0 incomplete matrix as green or as a repair', () => {
    const skipped = evaluateLiveCoreTrialGate(
      gate({
        preflight: preflight(),
        matrix: matrix({
          exitStatus: 0,
          collected: REQUIRED_MATRIX_CASES.length - 1,
          passed: REQUIRED_MATRIX_CASES.length - 1,
          skipped: 1,
          skippedCaseNames: [REQUIRED_MATRIX_CASES[0]],
          caseNames: REQUIRED_MATRIX_CASES.slice(1),
        }),
        suiteCompleted: true,
        epoch110Failures: [
          { testName: REQUIRED_MATRIX_CASES[0], decoderRejectionReason: 'rejected' },
        ],
      }),
    );
    expect(skipped.verdict).toBe('could_not_run');
    expect(skipped.allowRepair).toBe(false);
    expect(skipped.allowLiveArm).toBe(false);
    expect(skipped.reason).toBe('required_case_skipped');
  });
});
