import { createHash } from 'node:crypto';
import { compareOutputs, toDisplay } from './compare';
import type {
  CitationCheck,
  CompareMode,
  NotRunReason,
  OracleCoMount,
  OracleExecRequest,
  OracleExecResult,
  OracleHostSeams,
  OracleRefusalCode,
  ProbeClassification,
  ProbeEntry,
  ProbeReferenceTool,
  ProbeReport,
  ProbeToolResult,
  ProbeVerdict,
  ReferenceOracleConfig,
  RevealMode,
} from './types';

export const ORACLE_RESULT_LABEL =
  'orchestration, comparison and launch arguments verified against fakes; real container isolation of the bundle not exercised in CI';

export type OracleStartupCode =
  | 'oracle_config_invalid'
  | 'oracle_comount_rejected'
  | 'oracle_bundle_missing'
  | 'oracle_ack_missing'
  | 'oracle_digest_mismatch'
  | 'oracle_port_missing'
  | 'oracle_seam_missing';

export class OracleStartupError extends Error {
  readonly code: OracleStartupCode;
  constructor(code: OracleStartupCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'OracleStartupError';
    this.code = code;
  }
}

/** [default, hard maximum] */
export const ORACLE_LIMITS = {
  maxProbesPerRun: [8, 32],
  maxInputsPerProbe: [8, 32],
  maxTotalInputsPerRun: [64, 256],
  maxInputBytes: [4096, 65536],
  maxCompareBytesPerSide: [65536, 262144],
  maxDisplayBytesPerSide: [2048, 8192],
  perInputTimeoutMs: [5000, 10000],
  maxProbeWallMs: [60000, 240000],
} as const;

type LimitName = keyof typeof ORACLE_LIMITS;

const REJECTED_COMOUNTS: readonly OracleCoMount[] = [
  'workspace_trials',
  'edit_alternatives',
  'durable_runs',
  'sessions',
  'composed_runtime',
  'sandbox_egress',
];

const VERDICTS: readonly ProbeVerdict[] = [
  'match',
  'mismatch',
  'candidate_error',
  'candidate_timeout',
  'candidate_output_limit',
  'comparison_unavailable',
  'not_run',
];

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function resolveLimit(name: LimitName, value: number | undefined): number {
  const [def, max] = ORACLE_LIMITS[name];
  if (value === undefined) return def;
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new OracleStartupError('oracle_config_invalid', `${name} must be an integer in 1..${max}`);
  }
  return value;
}

/** Lexical refusal only. Symlink and realpath escapes are refused by the workspace seam. */
function lexicallySafePath(p: string): boolean {
  if (p.length === 0 || p.length > 1024) return false;
  if (p.includes('\0') || p.includes('\\')) return false;
  if (p.startsWith('/') || p.startsWith('-') || p.startsWith('~')) return false;
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.' || seg === '..') return false;
  }
  return true;
}

function parseArgs(args: unknown): { candidate_path: string; inputs: string[] } | null {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return null;
  const bag = args as Record<string, unknown>;
  for (const key of Object.keys(bag)) {
    if (key !== 'candidate_path' && key !== 'inputs') return null;
  }
  if (typeof bag.candidate_path !== 'string') return null;
  if (!Array.isArray(bag.inputs) || bag.inputs.length === 0) return null;
  if (!bag.inputs.every((x) => typeof x === 'string')) return null;
  return { candidate_path: bag.candidate_path, inputs: bag.inputs as string[] };
}

function refusal(code: OracleRefusalCode | 'invalid_args'): ProbeToolResult {
  return {
    toolName: 'probe_reference',
    status: code === 'invalid_args' ? 'invalid_args' : 'refused',
    started: false,
    error: code,
    termination_confirmed: true,
    cleanup_confirmed: true,
  };
}

/**
 * Shared-classifier rule for probe_reference. Success depends on lifecycle
 * only, never on verdicts.
 */
export function classifyProbeReference(result: ProbeToolResult): ProbeClassification {
  if (result.started && (result.termination_confirmed !== true || result.cleanup_confirmed !== true)) {
    return 'unknown';
  }
  if (
    result.status === 'ok' &&
    result.output?.ok === true &&
    result.termination_confirmed === true &&
    result.cleanup_confirmed === true
  ) {
    return 'success';
  }
  return 'known_failure';
}

/** Evidence rule: the single claim a probe citation supports, and when it is stale. */
export function checkProbeCitation(report: ProbeReport, currentWorkspaceGeneration: number): CitationCheck {
  const h = report.header;
  return {
    status: currentWorkspaceGeneration === h.workspace_generation ? 'supported' : 'stale_candidate',
    claim:
      `the workspace at generation ${h.workspace_generation}, candidate ${h.candidate_path}, ` +
      `matched reference ${h.reference_sha256} on ${h.counts.match} of ${h.counts.total} probed inputs`,
    satisfies_task_contract: false,
    satisfies_run_check: false,
    settles_unknown_outcome: false,
    closes_recovery_slot: false,
  };
}

/**
 * Builds the probe_reference tool. Returns null when the oracle is disabled, so
 * a disabled config adds no schema, no request bytes and no adapter calls.
 * Throws OracleStartupError before any inference for an invalid enabled config.
 *
 * This factory needs the host to pass the workspace and run-gate seams
 * explicitly; see docs/reference-oracle-92-status.md for which AgentRuntime
 * seams are still missing on main.
 */
export function createProbeReferenceTool(
  config: ReferenceOracleConfig,
  seams?: OracleHostSeams,
): ProbeReferenceTool | null {
  if (!config || config.enabled !== true) return null;

  for (const co of config.coMounts ?? []) {
    if (REJECTED_COMOUNTS.includes(co)) {
      throw new OracleStartupError('oracle_comount_rejected', co);
    }
    if (co === 'scored_evaluation' && config.allowScoredEvaluation !== true) {
      throw new OracleStartupError('oracle_comount_rejected', 'scored_evaluation requires host opt-in');
    }
  }

  const bundleIn = config.bundle;
  if (!bundleIn || !(bundleIn.bytes instanceof Uint8Array)) {
    throw new OracleStartupError('oracle_bundle_missing', 'enabled mode requires a ReferenceBundle');
  }
  if (bundleIn.stdoutDisclosureAck !== true) {
    throw new OracleStartupError('oracle_ack_missing', 'stdoutDisclosureAck must be true');
  }
  if (bundleIn.language !== 'python' || bundleIn.protocol !== 'stdin_stdout') {
    throw new OracleStartupError('oracle_config_invalid', 'only python stdin_stdout bundles are supported');
  }
  const compare: CompareMode = bundleIn.compare ?? 'trim_trailing_whitespace';
  if (compare !== 'exact' && compare !== 'trim_trailing_whitespace') {
    throw new OracleStartupError('oracle_config_invalid', 'unsupported compare mode');
  }
  if (typeof bundleIn.reference_id !== 'string' || bundleIn.reference_id.length === 0) {
    throw new OracleStartupError('oracle_config_invalid', 'reference_id is required');
  }
  const bundleBytes = Uint8Array.from(bundleIn.bytes);
  const digest = sha256Hex(bundleBytes);
  if (typeof bundleIn.sha256 !== 'string' || bundleIn.sha256 !== digest) {
    throw new OracleStartupError('oracle_digest_mismatch', 'bundle sha256 does not match bundle bytes');
  }
  const port = config.port;
  if (!port || typeof port.run !== 'function') {
    throw new OracleStartupError('oracle_port_missing', 'enabled mode requires an OracleExecPort');
  }
  if (!seams || !seams.workspace || !seams.gate) {
    throw new OracleStartupError('oracle_seam_missing', 'workspace and run-gate seams are required');
  }
  const reveal: RevealMode = config.reveal ?? 'expected';
  if (reveal !== 'expected' && reveal !== 'verdict_only') {
    throw new OracleStartupError('oracle_config_invalid', 'unsupported reveal mode');
  }

  const frozen = Object.freeze({
    reference_id: bundleIn.reference_id,
    reference_sha256: digest,
    compare,
    reveal,
    maxProbesPerRun: resolveLimit('maxProbesPerRun', config.maxProbesPerRun),
    maxInputsPerProbe: resolveLimit('maxInputsPerProbe', config.maxInputsPerProbe),
    maxTotalInputsPerRun: resolveLimit('maxTotalInputsPerRun', config.maxTotalInputsPerRun),
    maxInputBytes: resolveLimit('maxInputBytes', config.maxInputBytes),
    maxCompareBytesPerSide: resolveLimit('maxCompareBytesPerSide', config.maxCompareBytesPerSide),
    maxDisplayBytesPerSide: resolveLimit('maxDisplayBytesPerSide', config.maxDisplayBytesPerSide),
    perInputTimeoutMs: resolveLimit('perInputTimeoutMs', config.perInputTimeoutMs),
    maxProbeWallMs: resolveLimit('maxProbeWallMs', config.maxProbeWallMs),
  });

  const { workspace, gate } = seams;
  const now = (): number => (gate.now ? gate.now() : Date.now());

  let probesUsed = 0;
  let inputsUsed = 0;
  let lifecycleDirty = false;

  async function runProbe(
    candidatePath: string,
    candidateSha: string,
    generation: number,
    inputBytes: Uint8Array[],
  ): Promise<ProbeToolResult> {
    const wallStart = now();
    const entries: ProbeEntry[] = [];
    let stop: NotRunReason | null = null;
    let containers = 0;
    let termOk = true;
    let cleanOk = true;
    let infra = false;

    const checkGate = (): NotRunReason | null => {
      if (gate.signal?.aborted) return 'aborted';
      if (gate.deadlineAt !== undefined && now() >= gate.deadlineAt) return 'deadline';
      if (now() - wallStart >= frozen.maxProbeWallMs) return 'probe_wall_limit';
      return null;
    };
    const timeoutFor = (): number => {
      let t = Math.min(frozen.perInputTimeoutMs, frozen.maxProbeWallMs - (now() - wallStart));
      if (gate.deadlineAt !== undefined) t = Math.min(t, gate.deadlineAt - now());
      return Math.max(1, Math.floor(t));
    };
    const exec = async (req: OracleExecRequest): Promise<OracleExecResult | null> => {
      try {
        const r = await port.run(req);
        if (r.started) {
          containers += 1;
          if (r.termination_confirmed !== true) termOk = false;
          if (r.cleanup_confirmed !== true) cleanOk = false;
        }
        return r;
      } catch {
        // The error is deliberately dropped: it may carry reference text.
        containers += 1;
        termOk = false;
        cleanOk = false;
        return null;
      }
    };
    const failed = (r: OracleExecResult | null): boolean =>
      r === null || r.started !== true || r.outcome === 'infrastructure_error';

    for (let i = 0; i < inputBytes.length; i += 1) {
      const stdin = inputBytes[i];
      const base = { index: i, input_sha256: sha256Hex(stdin) };
      if (!stop) stop = checkGate();
      if (stop) {
        entries.push({ ...base, verdict: 'not_run', reason: stop });
        continue;
      }

      const ref = await exec({
        role: 'reference',
        stdin,
        timeoutMs: timeoutFor(),
        maxOutputBytes: frozen.maxCompareBytesPerSide,
        bundle: { reference_id: frozen.reference_id, bytes: bundleBytes },
        signal: gate.signal,
      });
      if (failed(ref) || ref === null) {
        infra = true;
        stop = 'infrastructure';
        entries.push({ ...base, verdict: 'not_run', reason: stop });
        continue;
      }
      if (ref.outcome === 'timeout') {
        entries.push({ ...base, verdict: 'comparison_unavailable', reason: 'reference_timeout' });
        continue;
      }
      if (ref.outcome === 'output_limit' || ref.stdout.length > frozen.maxCompareBytesPerSide) {
        entries.push({ ...base, verdict: 'comparison_unavailable', reason: 'reference_output_limit' });
        continue;
      }
      if (ref.exit_code !== 0) {
        entries.push({ ...base, verdict: 'comparison_unavailable', reason: 'reference_error' });
        continue;
      }

      stop = checkGate();
      if (stop) {
        entries.push({ ...base, verdict: 'not_run', reason: stop });
        continue;
      }

      const cand = await exec({
        role: 'candidate',
        stdin,
        timeoutMs: timeoutFor(),
        maxOutputBytes: frozen.maxCompareBytesPerSide,
        candidate: { path: candidatePath },
        signal: gate.signal,
      });
      if (failed(cand) || cand === null) {
        infra = true;
        stop = 'infrastructure';
        entries.push({ ...base, verdict: 'not_run', reason: stop });
        continue;
      }
      if (cand.outcome === 'timeout') {
        entries.push({ ...base, verdict: 'candidate_timeout', candidate_exit_code: null });
        continue;
      }
      if (cand.outcome === 'output_limit' || cand.stdout.length > frozen.maxCompareBytesPerSide) {
        entries.push({ ...base, verdict: 'candidate_output_limit', candidate_exit_code: cand.exit_code });
        continue;
      }
      if (cand.exit_code !== 0) {
        entries.push({ ...base, verdict: 'candidate_error', candidate_exit_code: cand.exit_code });
        continue;
      }

      // Comparison over the complete captures, before any display truncation.
      const cmp = compareOutputs(cand.stdout, ref.stdout, frozen.compare);
      const entry: ProbeEntry = {
        ...base,
        verdict: cmp.equal ? 'match' : 'mismatch',
        candidate_exit_code: cand.exit_code,
      };
      if (frozen.reveal === 'expected') {
        const c = toDisplay(cmp.candidate_normalized, frozen.maxDisplayBytesPerSide);
        const e = toDisplay(cmp.expected_normalized, frozen.maxDisplayBytesPerSide);
        entry.candidate_stdout = c.text;
        entry.expected_stdout = e.text;
        entry.first_diff_offset = cmp.first_diff_offset;
        entry.candidate_stdout_truncated = c.truncated;
        entry.expected_stdout_truncated = e.truncated;
        if (c.invalid_utf8 || e.invalid_utf8) entry.invalid_utf8_replaced = true;
      }
      entries.push(entry);
    }

    // Release input quota for everything that did not run.
    const notRun = entries.filter((x) => x.verdict === 'not_run').length;
    inputsUsed -= notRun;

    const counts = { total: entries.length } as Record<ProbeVerdict, number> & { total: number };
    for (const v of VERDICTS) counts[v] = 0;
    for (const e of entries) counts[e.verdict] += 1;

    const lifecycleOk = termOk && cleanOk;
    if (!lifecycleOk) lifecycleDirty = true;

    const report: ProbeReport = {
      ok: lifecycleOk && !infra,
      header: {
        reference_id: frozen.reference_id,
        reference_sha256: frozen.reference_sha256,
        candidate_path: candidatePath,
        candidate_sha256: candidateSha,
        workspace_generation: generation,
        compare: frozen.compare,
        reveal: frozen.reveal,
        counts,
      },
      results: entries,
      lifecycle: {
        containers_started: containers,
        termination_confirmed: termOk,
        cleanup_confirmed: cleanOk,
      },
      display_basis: 'normalized_capture',
      untrusted_fields: frozen.reveal === 'expected' ? ['candidate_stdout', 'expected_stdout'] : [],
      label: ORACLE_RESULT_LABEL,
    };

    const result: ProbeToolResult = {
      toolName: 'probe_reference',
      status: report.ok ? 'ok' : 'error',
      started: containers > 0,
      output: report,
      termination_confirmed: termOk,
      cleanup_confirmed: cleanOk,
    };
    if (!lifecycleOk) result.error = 'oracle_lifecycle_unconfirmed';
    else if (infra) result.error = 'oracle_infrastructure';
    return result;
  }

  async function handler(args: unknown): Promise<ProbeToolResult> {
    const parsed = parseArgs(args);
    if (!parsed) return refusal('invalid_args');

    let blocked = lifecycleDirty;
    if (!blocked) {
      try {
        blocked = gate.blocked() === true;
      } catch {
        blocked = true;
      }
    }
    if (blocked) return refusal('oracle_blocked');

    if (probesUsed >= frozen.maxProbesPerRun) return refusal('oracle_probe_limit');
    const n = parsed.inputs.length;
    if (n > frozen.maxInputsPerProbe || inputsUsed + n > frozen.maxTotalInputsPerRun) {
      return refusal('oracle_input_limit');
    }
    const encoder = new TextEncoder();
    const inputBytes = parsed.inputs.map((s) => encoder.encode(s));
    if (inputBytes.some((b) => b.length > frozen.maxInputBytes)) {
      return refusal('oracle_input_too_large');
    }
    if (!lexicallySafePath(parsed.candidate_path)) return refusal('oracle_path_refused');

    let finished: ProbeToolResult | undefined;
    try {
      // The lock is held from candidate capture until the last container exits.
      await workspace.withLock(async () => {
        let resolution;
        let generation: number;
        try {
          generation = workspace.generation();
          resolution = await workspace.resolveCandidate(parsed.candidate_path);
        } catch {
          finished = refusal('oracle_unavailable');
          return;
        }
        if (!resolution.ok) {
          finished = refusal(
            resolution.code === 'oracle_candidate_not_found'
              ? 'oracle_candidate_not_found'
              : 'oracle_path_refused',
          );
          return;
        }
        if (!lexicallySafePath(resolution.path) || !Number.isInteger(generation)) {
          finished = refusal('oracle_path_refused');
          return;
        }
        // Probe and input quota reserved together, before the first start.
        probesUsed += 1;
        inputsUsed += n;
        finished = await runProbe(resolution.path, resolution.sha256, generation, inputBytes);
      });
    } catch {
      if (finished === undefined) return refusal('oracle_unavailable');
    }
    return finished ?? refusal('oracle_unavailable');
  }

  return {
    name: 'probe_reference',
    description:
      'Runs a workspace candidate and a sealed host reference on the given stdin inputs in separate containers and ' +
      'returns a per-input comparison. Agreement is evidence about those inputs at that workspace generation only; ' +
      'it is not verification and does not satisfy any check.',
    inputSchema: {
      type: 'object',
      properties: {
        candidate_path: { type: 'string' },
        inputs: { type: 'array', items: { type: 'string' } },
      },
      required: ['candidate_path', 'inputs'],
      additionalProperties: false,
    },
    idempotent: true,
    concurrentSafe: false,
    autoRetry: false,
    recoveryPolicy: 'neutral',
    handler,
    classify: classifyProbeReference,
    checkCitation: checkProbeCitation,
    completionBlocked: () => lifecycleDirty,
    quota: () => ({ probesUsed, inputsUsed }),
  };
}
