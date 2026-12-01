/**
 * Types for cap_reference_oracle_92 (sealed reference I/O oracle).
 *
 * The host owns the bundle. The model only ever supplies a workspace-relative
 * candidate_path and a bounded list of stdin inputs.
 */

export type CompareMode = 'exact' | 'trim_trailing_whitespace';
export type RevealMode = 'expected' | 'verdict_only';

export interface ReferenceBundle {
  reference_id: string;
  bytes: Uint8Array;
  /** Lowercase hex sha256 of `bytes`. A mismatch fails startup. */
  sha256: string;
  language: 'python';
  protocol: 'stdin_stdout';
  /** Default: 'trim_trailing_whitespace'. */
  compare?: CompareMode;
  /** Host-authored text. Never model-authored. */
  trusted_description: string;
  /** Host statement that reference stdout may be disclosed in the chosen reveal mode. */
  stdoutDisclosureAck: true;
}

export type OracleExecRole = 'reference' | 'candidate';

export interface OracleExecRequest {
  role: OracleExecRole;
  stdin: Uint8Array;
  timeoutMs: number;
  /** Capture limit for stdout. Exceeding it is `output_limit`, never a truncated success. */
  maxOutputBytes: number;
  /** Present only when role === 'reference'. */
  bundle?: { reference_id: string; bytes: Uint8Array };
  /** Present only when role === 'candidate'. Workspace-relative, already resolved. */
  candidate?: { path: string };
  signal?: AbortSignal;
}

/**
 * There is deliberately no stderr field: stderr of either side is never
 * forwarded out of the execution port.
 */
export interface OracleExecResult {
  started: boolean;
  outcome: 'completed' | 'timeout' | 'output_limit' | 'infrastructure_error';
  exit_code: number | null;
  stdout: Uint8Array;
  termination_confirmed: boolean;
  cleanup_confirmed: boolean;
}

export interface OracleExecPort {
  run(request: OracleExecRequest): Promise<OracleExecResult>;
}

/** Features that may not be co-mounted with the oracle. */
export type OracleCoMount =
  | 'workspace_trials'
  | 'edit_alternatives'
  | 'durable_runs'
  | 'sessions'
  | 'composed_runtime'
  | 'sandbox_egress'
  | 'scored_evaluation';

export interface ReferenceOracleConfig {
  /** Default false. `{ enabled: false }` is a complete config. */
  enabled: boolean;
  bundle?: ReferenceBundle;
  port?: OracleExecPort;
  /** Default 'expected'. */
  reveal?: RevealMode;
  /** Default 8, hard max 32. */
  maxProbesPerRun?: number;
  /** Default 8, hard max 32. */
  maxInputsPerProbe?: number;
  /** Default 64, hard max 256. */
  maxTotalInputsPerRun?: number;
  /** Default 4096, hard max 65536. */
  maxInputBytes?: number;
  /** Capture and comparison limit. Default 65536, hard max 262144. */
  maxCompareBytesPerSide?: number;
  /** Presentation only. Default 2048, hard max 8192. */
  maxDisplayBytesPerSide?: number;
  /** Default 5000, hard max 10000. */
  perInputTimeoutMs?: number;
  /** Default 60000, hard max 240000. */
  maxProbeWallMs?: number;
  /** Other features the host has enabled for this run. Listed ones are startup-rejected. */
  coMounts?: readonly OracleCoMount[];
  /** Host opt-in that permits the 'scored_evaluation' co-mount. Default false. */
  allowScoredEvaluation?: boolean;
}

export type OracleRefusalCode =
  | 'oracle_probe_limit'
  | 'oracle_input_limit'
  | 'oracle_input_too_large'
  | 'oracle_candidate_not_found'
  | 'oracle_path_refused'
  | 'oracle_blocked'
  | 'oracle_unavailable';

export type ComparisonUnavailableReason =
  | 'reference_error'
  | 'reference_timeout'
  | 'reference_output_limit';

export type NotRunReason = 'deadline' | 'aborted' | 'probe_wall_limit' | 'infrastructure';

export type ProbeVerdict =
  | 'match'
  | 'mismatch'
  | 'candidate_error'
  | 'candidate_timeout'
  | 'candidate_output_limit'
  | 'comparison_unavailable'
  | 'not_run';

export interface ProbeEntry {
  index: number;
  input_sha256: string;
  verdict: ProbeVerdict;
  reason?: ComparisonUnavailableReason | NotRunReason;
  candidate_exit_code?: number | null;
  /** reveal=expected only. Untrusted text. Bounded, normalized capture. */
  candidate_stdout?: string;
  /** reveal=expected only. Untrusted text. Bounded, normalized capture. */
  expected_stdout?: string;
  /** reveal=expected only. Byte offset into the normalized UTF-8 captures; null on match. */
  first_diff_offset?: number | null;
  candidate_stdout_truncated?: boolean;
  expected_stdout_truncated?: boolean;
  /** Set when a displayed capture was not valid UTF-8 and holds replacement characters. */
  invalid_utf8_replaced?: boolean;
}

export interface ProbeReportHeader {
  reference_id: string;
  reference_sha256: string;
  candidate_path: string;
  candidate_sha256: string;
  workspace_generation: number;
  compare: CompareMode;
  reveal: RevealMode;
  counts: Record<ProbeVerdict, number> & { total: number };
}

export interface ProbeReport {
  /** True when every started container confirmed termination and cleanup and no infrastructure failure occurred. Independent of verdicts. */
  ok: boolean;
  header: ProbeReportHeader;
  results: ProbeEntry[];
  lifecycle: {
    containers_started: number;
    termination_confirmed: boolean;
    cleanup_confirmed: boolean;
  };
  /** Which basis first_diff_offset and displayed text use. */
  display_basis: 'normalized_capture';
  /** Fields whose content is program output and must be treated as untrusted data. */
  untrusted_fields: readonly string[];
  label: string;
}

export interface ProbeToolResult {
  toolName: 'probe_reference';
  status: 'ok' | 'error' | 'refused' | 'invalid_args';
  started: boolean;
  error?: OracleRefusalCode | 'invalid_args' | 'oracle_lifecycle_unconfirmed' | 'oracle_infrastructure';
  output?: ProbeReport;
  termination_confirmed: boolean;
  cleanup_confirmed: boolean;
}

export type CandidateResolution =
  | { ok: true; path: string; sha256: string }
  | { ok: false; code: 'oracle_candidate_not_found' | 'oracle_path_refused' };

/** Host workspace seam: path helper (symlink/escape refusal), generation counter and lock. */
export interface OracleWorkspacePort {
  resolveCandidate(candidatePath: string): Promise<CandidateResolution>;
  generation(): number;
  withLock<T>(fn: () => Promise<T>): Promise<T>;
}

/** Host run seam: recovery state, abort and deadline. */
export interface OracleRunGate {
  /** True while an unknown outcome is unresolved or the workspace is quarantined. */
  blocked(): boolean;
  signal?: AbortSignal;
  /** Absolute epoch milliseconds. */
  deadlineAt?: number;
  now?: () => number;
}

export interface OracleHostSeams {
  workspace: OracleWorkspacePort;
  gate: OracleRunGate;
}

export type ProbeClassification = 'success' | 'known_failure' | 'unknown';

export interface CitationCheck {
  status: 'supported' | 'stale_candidate';
  /** The only claim a citation of this probe can support. */
  claim: string;
  satisfies_task_contract: false;
  satisfies_run_check: false;
  settles_unknown_outcome: false;
  closes_recovery_slot: false;
}

export interface ProbeReferenceTool {
  name: 'probe_reference';
  description: string;
  inputSchema: Record<string, unknown>;
  idempotent: true;
  concurrentSafe: false;
  autoRetry: false;
  recoveryPolicy: 'neutral';
  handler(args: unknown): Promise<ProbeToolResult>;
  classify(result: ProbeToolResult): ProbeClassification;
  checkCitation(report: ProbeReport, currentWorkspaceGeneration: number): CitationCheck;
  /** True once a started container failed to confirm termination or cleanup. */
  completionBlocked(): boolean;
  quota(): { probesUsed: number; inputsUsed: number };
}
