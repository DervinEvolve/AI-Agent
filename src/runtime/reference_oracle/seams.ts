/**
 * Runtime seam probe for cap_reference_oracle_92.
 *
 * Mounting probe_reference on AgentRuntime needs seams that the runtime module
 * must export. This records which are absent; it does not invent substitutes.
 * As of main b15d6a2, agent_runtime.ts hard-codes `recall` as its only
 * recovery-neutral tool and exposes no validator extension, workspace
 * generation, abort or lifecycle-gate member.
 */

export const ORACLE_REQUIRED_RUNTIME_SEAMS = [
  'recovery_neutral_registration',
  'evidence_validator_extension',
  'workspace_lock_and_generation',
  'host_abort',
  'lifecycle_completion_gate',
] as const;

export type OracleRequiredRuntimeSeam = (typeof ORACLE_REQUIRED_RUNTIME_SEAMS)[number];

export interface OracleMountStatus {
  status: 'mountable' | 'blocked';
  present: readonly OracleRequiredRuntimeSeam[];
  missing: readonly OracleRequiredRuntimeSeam[];
}

export function referenceOracleMountStatus(runtimeModule: object): OracleMountStatus {
  const bag = runtimeModule as Record<string, unknown>;
  const markers: Record<OracleRequiredRuntimeSeam, unknown> = {
    recovery_neutral_registration: bag.registerRecoveryNeutralTool,
    evidence_validator_extension: bag.registerEvidenceRule,
    workspace_lock_and_generation: bag.withWorkspaceLock,
    host_abort: bag.abortRun ?? bag.HostAbort,
    lifecycle_completion_gate: bag.registerLifecycleGate,
  };
  const present: OracleRequiredRuntimeSeam[] = [];
  const missing: OracleRequiredRuntimeSeam[] = [];
  for (const name of ORACLE_REQUIRED_RUNTIME_SEAMS) {
    if (typeof markers[name] === 'function') present.push(name);
    else missing.push(name);
  }
  return { status: missing.length === 0 ? 'mountable' : 'blocked', present, missing };
}
