/**
 * Shared startup-validation seam.
 *
 * AgentRuntime.run (src/runtime/agent_runtime.ts) has no side-effect-free
 * startup rejection function. In-loop reasons (caps, deadline, decoder
 * rejects, contract finalization) are not startup checks and must not be
 * copied into a second matrix. Until those checks are extracted unchanged
 * from AgentRuntime, this seam reports that coverage is absent.
 *
 * Matrix generation and profile startup both call this function. Neither
 * may invent accept/reject outcomes in its place.
 */
export const SHARED_STARTUP_VALIDATOR_ID = 'agent_runtime_startup_validation';

export interface SharedStartupValidation {
  validatorId: typeof SHARED_STARTUP_VALIDATOR_ID;
  available: false;
  reason_code: 'blocked_validator_absent';
  checks: readonly [];
  note: string;
}

export function sharedStartupValidation(): SharedStartupValidation {
  return {
    validatorId: SHARED_STARTUP_VALIDATOR_ID,
    available: false,
    reason_code: 'blocked_validator_absent',
    checks: [],
    note:
      'AgentRuntime exposes no extractable startup rejections. Compatibility outcomes stay unchecked; this is not acceptance.',
  };
}
