/**
 * cap_live_core_trial_105 — one verdict gate.
 *
 * Decides whether a contribution may repair the serializer or open a live arm.
 * It is not a second runner and does not implement a second request builder.
 *
 * Pinned production matrix (quoted, not reimplemented):
 *   import { ActionDecoder, type DecodedAction } from '../action_decoder';
 *   import { serializeChatCompletionRequest, serializeRequest } from '../request_serializer';
 * Production invocation exercised by that matrix and request_serializer tests:
 *   serializeChatCompletionRequest(payload) and serializeRequest(payload)
 *   (serializeRequest is an alias of the same call site, not a second builder).
 *
 * Authoritative envelope kind union (cap_provider_transcript_106.decoder_kind_contract):
 *   rejected | legacy | native
 * conflict_110_228 is not resolved here. delivery_gate_109 is preserved, not edited.
 */

export const CAPABILITY_ID = 'cap_live_core_trial_105' as const;

export const LIVE_MODEL_ID = 'google/gemini-3.8-flash' as const;

/** Sequential provider-attempt ceiling inside session remaining limits. */
export const MAX_PROVIDER_ATTEMPTS = 15 as const;

/** Preserved unchanged. This amendment does not edit the contract. */
export const DECODER_KIND_CONTRACT = ['rejected', 'legacy', 'native'] as const;

export type DecoderKindContract = (typeof DECODER_KIND_CONTRACT)[number];

export const DELIVERY_GATE_109_PRESERVED = true as const;

/** This amendment does not declare the conflict resolved. */
export const CONFLICT_110_228_RESOLVED = false as const;

export const PINNED_MATRIX_FILE =
  'src/runtime/__tests__/cap_provider_transcript_106_matrix.test.ts' as const;

export const PINNED_SERIALIZER_TEST_FILE =
  'src/runtime/__tests__/request_serializer.test.ts' as const;

/** Quoted import lines from the pinned matrix on main. */
export const PINNED_MATRIX_IMPORTS = [
  "import { ActionDecoder, type DecodedAction } from '../action_decoder';",
  "import { serializeChatCompletionRequest, serializeRequest } from '../request_serializer';",
] as const;

/** Quoted production invocation names. Not a second builder. */
export const PRODUCTION_SERIALIZER_INVOCATION = [
  'serializeChatCompletionRequest',
  'serializeRequest',
] as const;

/**
 * Required single-action cases from the pinned matrix.
 * Relabeling any of these as deferred is refused.
 */
export const REQUIRED_MATRIX_CASES = [
  'malformed_null',
  'malformed_array',
  'unknown_kind',
  'multi_action_conflict',
  'valid_final_answer',
  'valid_plan_revision',
  'tool_call_valid',
  'tool_call_unknown_tool',
] as const;

export type RequiredMatrixCase = (typeof REQUIRED_MATRIX_CASES)[number];

export type GateBranch = 'no_verdict' | 'could_not_run' | 'green' | 'assertion_failure' | 'blocked';

export type CouldNotRunReason =
  | 'missing_files'
  | 'zero_collection'
  | 'counts_not_published'
  | 'exit_without_counts'
  | 'required_case_skip'
  | 'required_case_relabelled_deferred'
  | 'incomplete_suite'
  | 'helper_only_matrix'
  | 'required_case_not_collected';

export interface PreflightRecord {
  /** Successfully fetched origin/main SHA, or null if fetch failed. */
  originMainSha: string | null;
  /** Detached checkout HEAD, or null if checkout failed. */
  headSha: string | null;
  fetchOk: boolean;
  checkoutOk: boolean;
  /** Working tree clean. Dirtiness cannot produce a verdict. */
  clean: boolean;
}

export interface MatrixObservation {
  /** Process exit status, or null if the suite did not finish. */
  exitStatus: number | null;
  /** True only when the reporter finished and published a complete summary. */
  completed: boolean;
  /** True when collected/passed/failed/skipped were actually published. */
  countsPublished: boolean;
  collected: number;
  passed: number;
  failed: number;
  skipped: number;
  caseNames: readonly string[];
  failedCaseNames?: readonly string[];
  skippedCaseNames?: readonly string[];
  /** Names moved into a deferred bucket. Required names here are a could-not-run. */
  deferredCaseNames?: readonly string[];
  /** Files the run actually loaded. Helper-only runs omit the pinned matrix. */
  files: readonly string[];
  /** True only if the run imported the production decoder and serializer binding. */
  productionBinding: boolean;
  /** Decoder's own rejection reasons, keyed by case, when a failure was observed. */
  decoderRejectionReasons?: Readonly<Record<string, string>>;
}

export interface InspectionRecord {
  /** Epoch-110 CI SHA was readable. */
  ciShaInspectable: boolean;
  /** Production request-builder source and call site were readable. */
  requestBuilderInspectable: boolean;
  /** Quoted production invocation, when inspected. */
  quotedInvocation?: string;
}

export interface LiveArmObservation {
  /** A session endpoint was available. Absence is not rewritten as never-attempted. */
  endpointAvailable: boolean;
  /** True once any live or fixture attempt was started. */
  attempted: boolean;
  /** Partial observations kept even if execution stopped. */
  observations: readonly string[];
}

export interface SessionLimits {
  remainingCalls: number;
  remainingSpendUsd: number;
  lifetimeRemainingMs: number;
}

export interface AdmissionState {
  attemptsUsed: number;
  inFlight: boolean;
}

export interface ToolResultMessage {
  role: 'tool';
  tool_call_id: string;
  content: string;
}

export interface AssistantContinuation {
  role: 'assistant';
  content: unknown;
  tool_calls?: unknown;
  reasoning_details?: unknown;
  [key: string]: unknown;
}

export type ReasoningCoverage =
  | { kind: 'reasoning_details_coverage'; echoedUnchanged: true; length: number }
  | { kind: 'ordinary_tool_call_continuation'; reasoningDetails: 'absent' };

export interface GateInput {
  preflight: PreflightRecord;
  matrix?: MatrixObservation | null;
  inspection?: InspectionRecord | null;
  live?: LiveArmObservation | null;
  /** Bindings already present on the inspected runner. Missing ones are listed, not invented here as a second runner. */
  existingBindings?: {
    modelId?: string | null;
    attemptCap?: number | null;
    continuationPreservation?: boolean;
  };
}

export interface GateVerdict {
  capabilityId: typeof CAPABILITY_ID;
  branch: GateBranch;
  /** Exit 0 is not itself a pass. */
  passClaim: boolean;
  authorizeSerializerRepair: boolean;
  authorizeLiveArm: boolean;
  /** A PR that repairs-on-green or lives-on-red is refused. */
  authorizePr: boolean;
  couldNotRunReasons: CouldNotRunReason[];
  preflightStop: string | null;
  requiredCases: readonly string[];
  observed: {
    collected: number;
    passed: number;
    failed: number;
    skipped: number;
    caseNames: readonly string[];
    failedCaseNames: readonly string[];
    decoderRejectionReasons: Readonly<Record<string, string>>;
    files: readonly string[];
    exitStatus: number | null;
    completed: boolean;
    countsPublished: boolean;
  } | null;
  /** Attempted runs stay attempted. */
  liveAttempted: boolean;
  liveObservations: readonly string[];
  missingBindings: Array<'model' | 'attempt_cap' | 'continuation'>;
  preservation: {
    delivery_gate_109: true;
    decoder_kind_contract: typeof DECODER_KIND_CONTRACT;
    conflict_110_228_resolved: false;
    cap_provider_transcript_106_edited: false;
  };
  modelId: typeof LIVE_MODEL_ID;
  maxProviderAttempts: typeof MAX_PROVIDER_ATTEMPTS;
  notes: string[];
}

function emptyObserved(matrix: MatrixObservation | null | undefined): GateVerdict['observed'] {
  if (!matrix) return null;
  return {
    collected: matrix.collected,
    passed: matrix.passed,
    failed: matrix.failed,
    skipped: matrix.skipped,
    caseNames: matrix.caseNames,
    failedCaseNames: matrix.failedCaseNames ?? [],
    decoderRejectionReasons: matrix.decoderRejectionReasons ?? {},
    files: matrix.files,
    exitStatus: matrix.exitStatus,
    completed: matrix.completed,
    countsPublished: matrix.countsPublished,
  };
}

export function preflightStop(preflight: PreflightRecord): string | null {
  if (!preflight.fetchOk || !preflight.originMainSha) return 'preflight_fetch_failure';
  if (!preflight.checkoutOk || !preflight.headSha) return 'preflight_checkout_failure';
  if (!preflight.clean) return 'preflight_dirty';
  if (preflight.headSha !== preflight.originMainSha) return 'preflight_sha_mismatch';
  return null;
}

function requiredSkipped(matrix: MatrixObservation): string[] {
  const skipped = new Set(matrix.skippedCaseNames ?? []);
  return REQUIRED_MATRIX_CASES.filter((name) => skipped.has(name));
}

function requiredDeferred(matrix: MatrixObservation): string[] {
  const deferred = new Set(matrix.deferredCaseNames ?? []);
  return REQUIRED_MATRIX_CASES.filter((name) => deferred.has(name));
}

function requiredMissing(matrix: MatrixObservation): string[] {
  const names = new Set(matrix.caseNames);
  return REQUIRED_MATRIX_CASES.filter((name) => !names.has(name));
}

function pinnedFilesPresent(matrix: MatrixObservation): boolean {
  return (
    matrix.files.includes(PINNED_MATRIX_FILE) &&
    matrix.files.includes(PINNED_SERIALIZER_TEST_FILE)
  );
}

function baseVerdict(input: GateInput, branch: GateBranch): GateVerdict {
  return {
    capabilityId: CAPABILITY_ID,
    branch,
    passClaim: false,
    authorizeSerializerRepair: false,
    authorizeLiveArm: false,
    authorizePr: false,
    couldNotRunReasons: [],
    preflightStop: preflightStop(input.preflight),
    requiredCases: REQUIRED_MATRIX_CASES,
    observed: emptyObserved(input.matrix),
    liveAttempted: input.live?.attempted === true,
    liveObservations: input.live?.observations ?? [],
    missingBindings: [],
    preservation: {
      delivery_gate_109: DELIVERY_GATE_109_PRESERVED,
      decoder_kind_contract: DECODER_KIND_CONTRACT,
      conflict_110_228_resolved: CONFLICT_110_228_RESOLVED,
      cap_provider_transcript_106_edited: false,
    },
    modelId: LIVE_MODEL_ID,
    maxProviderAttempts: MAX_PROVIDER_ATTEMPTS,
    notes: [],
  };
}

function missingBindings(input: GateInput): GateVerdict['missingBindings'] {
  const b = input.existingBindings;
  const missing: GateVerdict['missingBindings'] = [];
  if (!b || b.modelId !== LIVE_MODEL_ID) missing.push('model');
  if (!b || b.attemptCap !== MAX_PROVIDER_ATTEMPTS) missing.push('attempt_cap');
  if (!b || b.continuationPreservation !== true) missing.push('continuation');
  return missing;
}

/**
 * Single verdict. Preflight failure yields no verdict (not green, not red, not pass).
 * Green forbids serializer repair. Assertion failure forbids the live arm.
 * Zero collection, unpublished counts, required skips, helper-only matrices,
 * and incomplete suites are could-not-run: no PR and no pass claim.
 */
export function evaluateLiveCoreTrialGate(input: GateInput): GateVerdict {
  const stop = preflightStop(input.preflight);
  if (stop) {
    const verdict = baseVerdict(input, 'no_verdict');
    verdict.notes.push(stop);
    verdict.notes.push('no gate verdict; do not discard existing work');
    return verdict;
  }

  const matrix = input.matrix;
  if (!matrix) {
    const verdict = baseVerdict(input, 'could_not_run');
    verdict.couldNotRunReasons = ['missing_files'];
    verdict.notes.push('matrix observation absent: could-not-run, no PR, no pass');
    return verdict;
  }

  const reasons: CouldNotRunReason[] = [];
  if (!pinnedFilesPresent(matrix)) reasons.push('missing_files');
  if (!matrix.productionBinding) reasons.push('helper_only_matrix');
  if (!matrix.countsPublished) {
    reasons.push('counts_not_published');
    if (matrix.exitStatus === 0) reasons.push('exit_without_counts');
  }
  if (matrix.countsPublished && matrix.collected === 0) reasons.push('zero_collection');
  if (!matrix.completed) reasons.push('incomplete_suite');
  const skippedReq = requiredSkipped(matrix);
  if (skippedReq.length > 0) reasons.push('required_case_skip');
  const deferredReq = requiredDeferred(matrix);
  if (deferredReq.length > 0) reasons.push('required_case_relabelled_deferred');
  const missingReq = matrix.countsPublished ? requiredMissing(matrix) : [];
  if (missingReq.length > 0 && matrix.completed && matrix.productionBinding) {
    reasons.push('required_case_not_collected');
  }

  if (reasons.length > 0) {
    const verdict = baseVerdict(input, 'could_not_run');
    verdict.couldNotRunReasons = reasons;
    verdict.notes.push(
      'could-not-run: no PR, no pass claim. exit 0 without published counts is not a matrix pass.',
    );
    if (skippedReq.length > 0) verdict.notes.push(`required skips: ${skippedReq.join(', ')}`);
    if (deferredReq.length > 0) {
      verdict.notes.push(`required cases relabelled deferred: ${deferredReq.join(', ')}`);
    }
    if (input.live?.attempted) {
      verdict.notes.push('attempted run preserved; not rewritten as never-attempted');
    }
    return verdict;
  }

  const failedNames = matrix.failedCaseNames ?? [];
  const assertionFailure =
    matrix.failed > 0 || failedNames.length > 0 || matrix.exitStatus !== 0 || matrix.passed !== matrix.collected;

  if (assertionFailure) {
    const inspection = input.inspection;
    const inspectable =
      inspection?.ciShaInspectable === true && inspection.requestBuilderInspectable === true;
    const verdict = baseVerdict(input, inspectable ? 'assertion_failure' : 'blocked');
    verdict.authorizeLiveArm = false;
    verdict.authorizeSerializerRepair = false;
    verdict.authorizePr = false;
    if (!inspectable) {
      verdict.notes.push(
        'blocked: CI SHA or production request-builder call site cannot be inspected; no invented repair',
      );
    } else {
      verdict.notes.push(
        'assertion failure: no live arm. Repair only the demonstrated seam via the existing request-builder; serializeRequest may alias that call site but must not be a second builder.',
      );
      if (inspection?.quotedInvocation) {
        verdict.notes.push(`quoted invocation: ${inspection.quotedInvocation}`);
      }
      const reasonsMap = matrix.decoderRejectionReasons ?? {};
      for (const name of failedNames) {
        const reason = reasonsMap[name];
        verdict.notes.push(
          reason
            ? `failing case ${name}: decoder reason ${reason}`
            : `failing case ${name}: decoder reason not published`,
        );
      }
    }
    return verdict;
  }

  // Green: every required case collected and passed against the production binding.
  const verdict = baseVerdict(input, 'green');
  verdict.passClaim = true;
  verdict.authorizeSerializerRepair = false;
  verdict.authorizeLiveArm = true;
  verdict.missingBindings = missingBindings(input);
  verdict.authorizePr = verdict.missingBindings.length > 0;
  verdict.notes.push(
    'green: serializer repair forbidden. Live-arm prerequisite is evidence for the recorded revision, not a SHA-scoped conflict mutation.',
  );
  if (verdict.missingBindings.length === 0) {
    verdict.notes.push('bindings already present: do not manufacture a PR');
    verdict.authorizePr = false;
  } else {
    verdict.notes.push(`missing bindings only: ${verdict.missingBindings.join(', ')}`);
  }
  return verdict;
}

export function initialAdmissionState(): AdmissionState {
  return { attemptsUsed: 0, inFlight: false };
}

export type AdmissionDecision =
  | { admitted: true; state: AdmissionState }
  | { admitted: false; state: AdmissionState; reason: 'attempt_cap' | 'session_calls' | 'session_spend' | 'session_lifetime' | 'not_sequential' };

/**
 * Admit one sequential provider attempt inside the 15-attempt cap and session limits.
 * Does not itself perform a network call.
 */
export function admitProviderAttempt(
  state: AdmissionState,
  limits: SessionLimits,
): AdmissionDecision {
  if (state.inFlight) {
    return { admitted: false, state, reason: 'not_sequential' };
  }
  if (state.attemptsUsed >= MAX_PROVIDER_ATTEMPTS) {
    return { admitted: false, state, reason: 'attempt_cap' };
  }
  if (!(limits.remainingCalls > state.attemptsUsed)) {
    return { admitted: false, state, reason: 'session_calls' };
  }
  if (!(limits.remainingSpendUsd > 0)) {
    return { admitted: false, state, reason: 'session_spend' };
  }
  if (!(limits.lifetimeRemainingMs > 0)) {
    return { admitted: false, state, reason: 'session_lifetime' };
  }
  return {
    admitted: true,
    state: { attemptsUsed: state.attemptsUsed, inFlight: true },
  };
}

/**
 * Count a finished provider attempt, including HTTP 400s, toward the cap.
 * inFlight is cleared so the next admission can proceed sequentially.
 */
export function recordProviderAttempt(
  state: AdmissionState,
  _outcome: { status?: number; counted: true },
): AdmissionState {
  return {
    attemptsUsed: state.attemptsUsed + 1,
    inFlight: false,
  };
}

/** OpenAI ChatCompletionToolMessageParam shape. name is not required and is omitted. */
export function buildToolResultMessage(toolCallId: string, content: string): ToolResultMessage {
  return { role: 'tool', tool_call_id: toolCallId, content };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Echo assistant tool_calls and, when present, reasoning_details unchanged and in order.
 * Absence of reasoning_details is ordinary continuation, not a missing seam: the key is omitted.
 */
export function preserveAssistantContinuation(message: Record<string, unknown>): AssistantContinuation {
  const out: AssistantContinuation = {
    role: 'assistant',
    content: Object.prototype.hasOwnProperty.call(message, 'content') ? message.content : null,
  };
  if (Object.prototype.hasOwnProperty.call(message, 'tool_calls')) {
    out.tool_calls = structuredClone(message.tool_calls);
  }
  if (Object.prototype.hasOwnProperty.call(message, 'reasoning_details')) {
    out.reasoning_details = structuredClone(message.reasoning_details);
  }
  return out;
}

export function classifyReasoningCoverage(message: Record<string, unknown>): ReasoningCoverage {
  if (!Object.prototype.hasOwnProperty.call(message, 'reasoning_details')) {
    return { kind: 'ordinary_tool_call_continuation', reasoningDetails: 'absent' };
  }
  const details = message.reasoning_details;
  const length = Array.isArray(details) ? details.length : 0;
  return { kind: 'reasoning_details_coverage', echoedUnchanged: true, length };
}

export function toolResultIsOpenAiShape(value: unknown): value is ToolResultMessage {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value).sort();
  return (
    keys.length === 3 &&
    value.role === 'tool' &&
    typeof value.tool_call_id === 'string' &&
    typeof value.content === 'string' &&
    keys[0] === 'content' &&
    keys[1] === 'role' &&
    keys[2] === 'tool_call_id'
  );
}
