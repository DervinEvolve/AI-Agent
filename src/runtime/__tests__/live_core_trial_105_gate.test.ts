import { describe, it, expect } from 'vitest';
import {
  CONFLICT_110_228_RESOLVED,
  DECODER_KIND_CONTRACT,
  DELIVERY_GATE_109_PRESERVED,
  LIVE_MODEL_ID,
  MAX_PROVIDER_ATTEMPTS,
  PINNED_MATRIX_FILE,
  PINNED_MATRIX_IMPORTS,
  PINNED_SERIALIZER_TEST_FILE,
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

function cleanPreflight(overrides: Partial<PreflightRecord> = {}): PreflightRecord {
  return {
    originMainSha: SHA,
    headSha: SHA,
    fetchOk: true,
    checkoutOk: true,
    clean: true,
    ...overrides,
  };
}

function greenMatrix(overrides: Partial<MatrixObservation> = {}): MatrixObservation {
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
    files: [PINNED_MATRIX_FILE, PINNED_SERIALIZER_TEST_FILE],
    productionBinding: true,
    ...overrides,
  };
}

function input(partial: Partial<GateInput> & Pick<GateInput, 'preflight'>): GateInput {
  return partial;
}

describe('live_core_trial_105 gate', () => {
  it('quotes the pinned matrix import and does not edit preserved contracts', () => {
    expect(PINNED_MATRIX_IMPORTS[0]).toContain("from '../action_decoder'");
    expect(PINNED_MATRIX_IMPORTS[1]).toContain('serializeChatCompletionRequest');
    expect(PINNED_MATRIX_IMPORTS[1]).toContain('serializeRequest');
    expect(DECODER_KIND_CONTRACT).toEqual(['rejected', 'legacy', 'native']);
    expect(DELIVERY_GATE_109_PRESERVED).toBe(true);
    expect(CONFLICT_110_228_RESOLVED).toBe(false);
    expect(LIVE_MODEL_ID).toBe('google/gemini-3.8-flash');
    expect(MAX_PROVIDER_ATTEMPTS).toBe(15);
  });

  it('preflight dirtiness or SHA mismatch yields no verdict and no PR', () => {
    for (const preflight of [
      cleanPreflight({ fetchOk: false, originMainSha: null }),
      cleanPreflight({ checkoutOk: false, headSha: null }),
      cleanPreflight({ clean: false }),
      cleanPreflight({ headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }),
    ]) {
      const verdict = evaluateLiveCoreTrialGate(
        input({ preflight, matrix: greenMatrix() }),
      );
      expect(verdict.branch).toBe('no_verdict');
      expect(verdict.passClaim).toBe(false);
      expect(verdict.authorizePr).toBe(false);
      expect(verdict.authorizeLiveArm).toBe(false);
      expect(verdict.authorizeSerializerRepair).toBe(false);
      expect(verdict.preflightStop).not.toBeNull();
    }
  });

  it('exit 0 with unpublished counts or zero collection is could-not-run, not green', () => {
    const unpublished = evaluateLiveCoreTrialGate(
      input({
        preflight: cleanPreflight(),
        matrix: greenMatrix({
          countsPublished: false,
          collected: 0,
          passed: 0,
          caseNames: [],
        }),
      }),
    );
    expect(unpublished.branch).toBe('could_not_run');
    expect(unpublished.passClaim).toBe(false);
    expect(unpublished.authorizePr).toBe(false);
    expect(unpublished.authorizeLiveArm).toBe(false);
    expect(unpublished.couldNotRunReasons).toContain('counts_not_published');
    expect(unpublished.couldNotRunReasons).toContain('exit_without_counts');

    const zero = evaluateLiveCoreTrialGate(
      input({
        preflight: cleanPreflight(),
        matrix: greenMatrix({ collected: 0, passed: 0, caseNames: [] }),
      }),
    );
    expect(zero.branch).toBe('could_not_run');
    expect(zero.couldNotRunReasons).toContain('zero_collection');
    expect(zero.passClaim).toBe(false);
  });

  it('helper-only matrix, missing files, required skips, and deferred relabel are could-not-run', () => {
    const helper = evaluateLiveCoreTrialGate(
      input({
        preflight: cleanPreflight(),
        matrix: greenMatrix({
          productionBinding: false,
          files: ['src/runtime/__tests__/live_chat_wire.helpers.test.ts'],
        }),
      }),
    );
    expect(helper.branch).toBe('could_not_run');
    expect(helper.couldNotRunReasons).toContain('helper_only_matrix');
    expect(helper.couldNotRunReasons).toContain('missing_files');
    expect(helper.authorizeSerializerRepair).toBe(false);

    const skipped = evaluateLiveCoreTrialGate(
      input({
        preflight: cleanPreflight(),
        matrix: greenMatrix({
          skipped: 1,
          skippedCaseNames: ['tool_call_valid'],
          collected: REQUIRED_MATRIX_CASES.length,
          passed: REQUIRED_MATRIX_CASES.length - 1,
        }),
      }),
    );
    expect(skipped.branch).toBe('could_not_run');
    expect(skipped.couldNotRunReasons).toContain('required_case_skip');

    const deferred = evaluateLiveCoreTrialGate(
      input({
        preflight: cleanPreflight(),
        matrix: greenMatrix({ deferredCaseNames: ['malformed_null'] }),
      }),
    );
    expect(deferred.branch).toBe('could_not_run');
    expect(deferred.couldNotRunReasons).toContain('required_case_relabelled_deferred');
  });

  it('incomplete suite preserves attempted observations and is not a pass', () => {
    const verdict = evaluateLiveCoreTrialGate(
      input({
        preflight: cleanPreflight(),
        matrix: greenMatrix({ completed: false, exitStatus: null }),
        live: { endpointAvailable: true, attempted: true, observations: ['partial body'] },
      }),
    );
    expect(verdict.branch).toBe('could_not_run');
    expect(verdict.couldNotRunReasons).toContain('incomplete_suite');
    expect(verdict.passClaim).toBe(false);
    expect(verdict.liveAttempted).toBe(true);
    expect(verdict.liveObservations).toEqual(['partial body']);
    expect(verdict.notes.join(' ')).toContain('not rewritten as never-attempted');
  });

  it('green forbids serializer repair and does not manufacture a PR when bindings exist', () => {
    const verdict = evaluateLiveCoreTrialGate(
      input({
        preflight: cleanPreflight(),
        matrix: greenMatrix(),
        existingBindings: {
          modelId: LIVE_MODEL_ID,
          attemptCap: MAX_PROVIDER_ATTEMPTS,
          continuationPreservation: true,
        },
      }),
    );
    expect(verdict.branch).toBe('green');
    expect(verdict.passClaim).toBe(true);
    expect(verdict.authorizeSerializerRepair).toBe(false);
    expect(verdict.authorizeLiveArm).toBe(true);
    expect(verdict.authorizePr).toBe(false);
    expect(verdict.missingBindings).toEqual([]);
    expect(verdict.preservation.conflict_110_228_resolved).toBe(false);
    expect(verdict.preservation.cap_provider_transcript_106_edited).toBe(false);
  });

  it('green lists only missing model, cap, or continuation and still forbids serializer repair', () => {
    const verdict = evaluateLiveCoreTrialGate(
      input({
        preflight: cleanPreflight(),
        matrix: greenMatrix(),
        existingBindings: { modelId: null, attemptCap: null, continuationPreservation: false },
      }),
    );
    expect(verdict.branch).toBe('green');
    expect(verdict.authorizeSerializerRepair).toBe(false);
    expect(verdict.authorizeLiveArm).toBe(true);
    expect(verdict.authorizePr).toBe(true);
    expect(verdict.missingBindings).toEqual(['model', 'attempt_cap', 'continuation']);
  });

  it('assertion failure forbids the live arm and blocks repair when SHA or binding cannot be inspected', () => {
    const blocked = evaluateLiveCoreTrialGate(
      input({
        preflight: cleanPreflight(),
        matrix: greenMatrix({
          failed: 1,
          passed: REQUIRED_MATRIX_CASES.length - 1,
          exitStatus: 1,
          failedCaseNames: ['tool_call_unknown_tool'],
          decoderRejectionReasons: { tool_call_unknown_tool: 'unknown_tool' },
        }),
        inspection: { ciShaInspectable: false, requestBuilderInspectable: false },
      }),
    );
    expect(blocked.branch).toBe('blocked');
    expect(blocked.authorizeLiveArm).toBe(false);
    expect(blocked.authorizeSerializerRepair).toBe(false);
    expect(blocked.authorizePr).toBe(false);
    expect(blocked.passClaim).toBe(false);
    expect(blocked.observed?.decoderRejectionReasons.tool_call_unknown_tool).toBe('unknown_tool');

    const diagnosed = evaluateLiveCoreTrialGate(
      input({
        preflight: cleanPreflight(),
        matrix: greenMatrix({
          failed: 1,
          passed: REQUIRED_MATRIX_CASES.length - 1,
          exitStatus: 1,
          failedCaseNames: ['malformed_null'],
          decoderRejectionReasons: { malformed_null: 'malformed_response' },
        }),
        inspection: {
          ciShaInspectable: true,
          requestBuilderInspectable: true,
          quotedInvocation: 'serializeChatCompletionRequest(payload)',
        },
      }),
    );
    expect(diagnosed.branch).toBe('assertion_failure');
    expect(diagnosed.authorizeLiveArm).toBe(false);
    expect(diagnosed.authorizeSerializerRepair).toBe(false);
    expect(diagnosed.notes.join(' ')).toContain('serializeChatCompletionRequest(payload)');
    expect(diagnosed.notes.join(' ')).toContain('malformed_response');
  });
});

describe('admission cap and continuation wire', () => {
  it('admits at most 15 sequential attempts and counts HTTP 400s', () => {
    let state = initialAdmissionState();
    const limits = { remainingCalls: 20, remainingSpendUsd: 0.25, lifetimeRemainingMs: 60_000 };
    for (let i = 0; i < 15; i += 1) {
      const decision = admitProviderAttempt(state, limits);
      expect(decision.admitted).toBe(true);
      if (!decision.admitted) return;
      state = recordProviderAttempt(decision.state, { status: i === 3 ? 400 : 200, counted: true });
    }
    expect(state.attemptsUsed).toBe(15);
    const blocked = admitProviderAttempt(state, limits);
    expect(blocked.admitted).toBe(false);
    if (blocked.admitted) return;
    expect(blocked.reason).toBe('attempt_cap');

    const inflight = admitProviderAttempt(initialAdmissionState(), limits);
    expect(inflight.admitted).toBe(true);
    if (!inflight.admitted) return;
    const second = admitProviderAttempt(inflight.state, limits);
    expect(second.admitted).toBe(false);
    if (second.admitted) return;
    expect(second.reason).toBe('not_sequential');
  });

  it('refuses admission outside session call, spend, or lifetime limits', () => {
    const state = initialAdmissionState();
    expect(admitProviderAttempt(state, { remainingCalls: 0, remainingSpendUsd: 1, lifetimeRemainingMs: 1 }).admitted).toBe(false);
    expect(admitProviderAttempt(state, { remainingCalls: 1, remainingSpendUsd: 0, lifetimeRemainingMs: 1 }).admitted).toBe(false);
    expect(admitProviderAttempt(state, { remainingCalls: 1, remainingSpendUsd: 1, lifetimeRemainingMs: 0 }).admitted).toBe(false);
  });

  it('tool results are exactly {role, tool_call_id, content} and reasoning_details echo or stay absent', () => {
    const tool = buildToolResultMessage('call_prov_9f3a', '{"sum":1}');
    expect(tool).toEqual({ role: 'tool', tool_call_id: 'call_prov_9f3a', content: '{"sum":1}' });
    expect(toolResultIsOpenAiShape(tool)).toBe(true);
    expect(Object.keys(tool)).toEqual(['role', 'tool_call_id', 'content']);
    expect(toolResultIsOpenAiShape({ ...tool, name: 'add' })).toBe(false);

    const details = [{ type: 'reasoning.encrypted', data: 'opaque-vault-bytes' }];
    const withDetails = preserveAssistantContinuation({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_prov_9f3a', type: 'function', function: { name: 'add', arguments: '{}' } }],
      reasoning_details: details,
    });
    expect(withDetails.reasoning_details).toEqual(details);
    expect(withDetails.reasoning_details).not.toBe(details);
    expect(classifyReasoningCoverage(withDetails).kind).toBe('reasoning_details_coverage');

    const without = preserveAssistantContinuation({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_prov_9f3a' }],
    });
    expect(Object.prototype.hasOwnProperty.call(without, 'reasoning_details')).toBe(false);
    expect(classifyReasoningCoverage(without)).toEqual({
      kind: 'ordinary_tool_call_continuation',
      reasoningDetails: 'absent',
    });
  });
});
