/**
 * cap_held_candidate_pipeline_101 - held-candidate pipeline coordinator kernel.
 *
 * One coordinator owns the held final_answer and runs a fixed-order stage
 * list with digest-bound verdicts and a single continuation budget.
 *
 * Honest scope (see docs/held-candidate-pipeline-status.md):
 *  - This module is NOT invoked by AgentRuntime.run. Main has no pre-finalize
 *    seam, no workspace generation reader and no multi-call admission hold, so
 *    every runtime-facing dependency is a host-supplied port here.
 *  - MAIN_STAGE_MANIFEST marks diff_review (98), self_review (33),
 *    test_synthesis (79) and claim_support as unavailable, because they are
 *    not on main. Requesting them against the default manifest fails startup.
 *    No startup-exclusion is lifted by this file.
 */
import { HeldCandidateSeam, digestText, parseStrictAnswer } from '../structured/types';

export type HeldCandidateStage =
  | 'self_review'
  | 'structured_output'
  | 'evidence_validator'
  | 'diff_review'
  | 'test_synthesis'
  | 'claim_support'
  | 'task_contract'
  | 'lifecycle';

/** Fixed order; not host- or model-reorderable. */
export const STAGE_ORDER: readonly HeldCandidateStage[] = Object.freeze([
  'self_review',
  'structured_output',
  'evidence_validator',
  'diff_review',
  'test_synthesis',
  'claim_support',
  'task_contract',
  'lifecycle',
]);

export type GateClass = 'mandatory' | 'optional';

export const STAGE_CLASS: Readonly<Record<HeldCandidateStage, GateClass>> = Object.freeze({
  self_review: 'optional',
  structured_output: 'mandatory',
  evidence_validator: 'mandatory',
  diff_review: 'optional',
  test_synthesis: 'optional',
  claim_support: 'mandatory',
  task_contract: 'mandatory',
  lifecycle: 'mandatory',
});

export interface ManifestEntry {
  available: boolean;
  mechanism: string | null;
  note: string;
}
export type StageManifest = Readonly<Record<HeldCandidateStage, ManifestEntry>>;

/** What main actually has at the time of writing. */
export const MAIN_STAGE_MANIFEST: StageManifest = Object.freeze({
  self_review: {
    available: false,
    mechanism: 'cap_answer_self_review_33',
    note: 'not on main (docs/answer-self-review-preflight-blocker.md)',
  },
  structured_output: {
    available: true,
    mechanism: 'cap_structured_output_80',
    note: 'src/runtime/structured/types',
  },
  evidence_validator: {
    available: true,
    mechanism: null,
    note: 'src/runtime/evidence_validator (host adapts it as a mount)',
  },
  diff_review: {
    available: false,
    mechanism: 'cap_diff_review_98',
    note: 'not on main (docs/diff-review-preflight-blocker.md)',
  },
  test_synthesis: {
    available: false,
    mechanism: 'cap_test_synthesis_79',
    note: 'not on main; conflict_79_165 stays open',
  },
  claim_support: {
    available: false,
    mechanism: 'cap_claim_support',
    note: 'not on main (docs/claim-support-preflight-blocker.md)',
  },
  task_contract: {
    available: true,
    mechanism: null,
    note: 'src/runtime/finalizer TaskContract (host adapts it as a mount)',
  },
  lifecycle: {
    available: true,
    mechanism: null,
    note: 'host lifecycle gate',
  },
});

/** Co-mounts that stay startup-rejected while the pipeline is enabled. */
export const REJECTED_CO_MOUNTS: readonly string[] = Object.freeze([
  'cap_verifier_repair_78',
  'cap_test_synthesis_79',
  'durable',
  'session',
  'composed',
  'router',
  'deliberation_76',
  'adaptive_effort_72',
  'goal_planner_83',
  'trials_60',
  'alternatives_67',
  'async_workers_66',
  'batching_48',
  'oversight_enforce_99',
  'child_run',
]);

export type ContinuationKind = 'reemit' | 'ordinary_revise' | 'synthesis_reconcile';

/** Which stage may request which continuation in this slice. */
const CONTINUATION_OWNER: Readonly<Record<ContinuationKind, HeldCandidateStage | null>> =
  Object.freeze({
    reemit: 'structured_output',
    ordinary_revise: 'diff_review',
    synthesis_reconcile: null,
  });

export interface CandidateBinding {
  readonly candidate_digest: string;
  readonly workspace_generation: number;
  readonly snapshot_digest: string;
  readonly contract_digest: string | null;
}

export interface StageInput {
  readonly candidate_bytes: string;
  readonly binding: CandidateBinding;
  readonly mode: 'full' | 'check_only';
  readonly round: number;
}

export type StageOutcome = (
  | { kind: 'pass' }
  | { kind: 'skip'; reason: string }
  | { kind: 'replace_candidate'; bytes: string }
  | { kind: 'continue'; continuation: ContinuationKind; feedback: string }
  | { kind: 'block'; reason: string }
  | { kind: 'fail_open'; reason: string }
) & { record?: unknown };

export interface CallBounds {
  maxPromptBytes?: number;
  maxCompletionTokens?: number;
}
export interface PlannedCall extends CallBounds {
  purpose: string;
}

export interface StageMount {
  run(input: StageInput): StageOutcome | Promise<StageOutcome>;
  /** The mechanism's own per-stage continuation cap (e.g. cap_80 maxReemits). Default 1. */
  maxContinuations?: number;
  /** Set when every run of this stage performs one inference call. */
  inference?: CallBounds;
  /** Bounds of a continuation call this stage may request. */
  continuationCall?: CallBounds;
}

export const BLOCKER_PRECEDENCE = [
  'abort',
  'unknown_usage',
  'deadline',
  'oversight_latch',
  'unknown_outcomes',
  'workspace_quarantine',
  'recovery_exhausted',
  'active_writers',
  'unresolved_lifecycle',
] as const;
export type BlockerName = (typeof BLOCKER_PRECEDENCE)[number];
export type BlockerState = Partial<Record<BlockerName, boolean>>;

export interface TaggedFeedback {
  stage: HeldCandidateStage;
  origin: string;
  bytes: string;
  trusted: false;
}

export type HoldResult = { ok: true; release(): void } | { ok: false; reason?: string };

export interface ContinuationRequest {
  kind: ContinuationKind;
  stage: HeldCandidateStage;
  feedback: string;
  /** false for reemit: the host must dispatch zero tools. */
  toolsAllowed: boolean;
  round: number;
}
export type ContinuationResult = { kind: 'final_answer'; text: string } | { kind: 'none' };

export interface HeldCandidatePipelinePorts {
  /** Published supported-stage manifest. Defaults to MAIN_STAGE_MANIFEST. */
  manifest?: StageManifest;
  mounts: Partial<Record<HeldCandidateStage, StageMount>>;
  /** Mechanism / mode ids mounted on the runtime outside this pipeline. */
  coMounts?: readonly string[];
  ifcEnabled?: boolean;
  /** Non-store IFC ingest seam; called before any continuation inference. */
  ingestFeedback?: (feedback: TaggedFeedback) => void | Promise<void>;
  /** SecretRedactor where mounted. */
  redact?: (text: string) => string;
  readBinding(): {
    workspace_generation: number;
    snapshot_digest: string;
    contract_digest: string | null;
  };
  blockers?: () => BlockerState;
  /** The existing admission primitive applied to a bounded list of planned calls. */
  acquireHold(plan: readonly PlannedCall[]): HoldResult;
  runContinuation(request: ContinuationRequest): Promise<ContinuationResult> | ContinuationResult;
  withWorkspaceLock?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** The existing Finalizer / publication boundary. Receives only the final candidate. */
  publish(final: { text: string; binding: CandidateBinding }): void | Promise<void>;
}

export interface HeldCandidatePipelineConfig {
  enabled: boolean;
  stages?: readonly string[];
  /** Default 3, hard maximum 5. */
  maxTotalContinuations?: number;
}

export interface PipelineEvent {
  round: number;
  stage: HeldCandidateStage | 'publication';
  mode: 'full' | 'check_only' | null;
  digest: string;
  outcome: string;
  reason?: string;
}

export interface PipelineRecord {
  stage_order: readonly HeldCandidateStage[];
  events: PipelineEvent[];
  truncated: boolean;
  rounds_used: number;
  continuations_used: number;
  stale_restarts: number;
  final_digest: string | null;
  citable: false;
  protected: true;
}

export interface PipelineResult {
  published: boolean;
  outcome: 'published' | 'incomplete' | 'blocked';
  reason: string;
  text: string | null;
  binding: CandidateBinding | null;
  record: PipelineRecord;
}

export interface HeldCandidatePipeline {
  readonly stages: readonly HeldCandidateStage[];
  readonly maxTotalContinuations: number;
  run(candidateText: string): Promise<PipelineResult>;
}

export type StartupRejectCode =
  | 'invalid_config'
  | 'unknown_stage'
  | 'stage_not_in_manifest'
  | 'stage_without_mount'
  | 'mandatory_stage_missing'
  | 'mounted_outside_pipeline'
  | 'co_mount_rejected'
  | 'ifc_seam_missing';

export type MountResult =
  | { ok: true; pipeline: HeldCandidatePipeline | null; stages: readonly HeldCandidateStage[] }
  | { ok: false; code: StartupRejectCode; detail: string };

export const DEFAULT_MAX_TOTAL_CONTINUATIONS = 3;
export const HARD_MAX_TOTAL_CONTINUATIONS = 5;
export const MAX_STALE_RESTARTS = 2;
export const MAX_PIPELINE_EVENTS = 128;

function isStage(id: string): id is HeldCandidateStage {
  return (STAGE_ORDER as readonly string[]).includes(id);
}

function firstBlocker(ports: HeldCandidatePipelinePorts): BlockerName | null {
  if (!ports.blockers) return null;
  const state = ports.blockers();
  for (const name of BLOCKER_PRECEDENCE) {
    if (state[name] === true) return name;
  }
  return null;
}

interface ResolvedStage {
  stage: HeldCandidateStage;
  mount: StageMount;
  mandatory: boolean;
}

/**
 * Validates startup and returns the coordinator. `{enabled:false}` returns
 * `pipeline: null` and touches no port.
 */
export function mountHeldCandidatePipeline(
  config: HeldCandidatePipelineConfig,
  ports: HeldCandidatePipelinePorts,
): MountResult {
  if (!config || config.enabled !== true) {
    return { ok: true, pipeline: null, stages: [] };
  }
  const reject = (code: StartupRejectCode, detail: string): MountResult => ({
    ok: false,
    code,
    detail,
  });

  const max = config.maxTotalContinuations ?? DEFAULT_MAX_TOTAL_CONTINUATIONS;
  if (!Number.isInteger(max) || max < 0 || max > HARD_MAX_TOTAL_CONTINUATIONS) {
    return reject('invalid_config', 'maxTotalContinuations');
  }

  const manifest = ports.manifest ?? MAIN_STAGE_MANIFEST;
  const mounts = ports.mounts ?? {};
  let wanted: HeldCandidateStage[];
  if (config.stages === undefined) {
    wanted = STAGE_ORDER.filter((s) => manifest[s].available && mounts[s] !== undefined);
  } else {
    const picked = new Set<HeldCandidateStage>();
    for (const id of config.stages) {
      if (typeof id !== 'string' || !isStage(id)) return reject('unknown_stage', String(id));
      if (!manifest[id].available) return reject('stage_not_in_manifest', id);
      picked.add(id);
    }
    wanted = STAGE_ORDER.filter((s) => picked.has(s));
  }

  const resolved: ResolvedStage[] = [];
  for (const stage of wanted) {
    const mount = mounts[stage];
    if (!mount || typeof mount.run !== 'function') return reject('stage_without_mount', stage);
    resolved.push({ stage, mount, mandatory: STAGE_CLASS[stage] === 'mandatory' });
  }
  for (const required of ['evidence_validator', 'lifecycle'] as const) {
    if (!wanted.includes(required)) return reject('mandatory_stage_missing', required);
  }

  const co = ports.coMounts ?? [];
  for (const id of co) {
    if (REJECTED_CO_MOUNTS.includes(id)) return reject('co_mount_rejected', id);
    for (const stage of STAGE_ORDER) {
      if (manifest[stage].mechanism === id) return reject('mounted_outside_pipeline', id);
    }
  }
  if (ports.ifcEnabled === true && typeof ports.ingestFeedback !== 'function') {
    return reject('ifc_seam_missing', 'non-store IFC ingest seam');
  }

  const stages = Object.freeze(resolved.map((r) => r.stage));
  const pipeline: HeldCandidatePipeline = {
    stages,
    maxTotalContinuations: max,
    run: (text: string) => runPipeline(resolved, max, ports, text),
  };
  return { ok: true, pipeline, stages };
}

async function runPipeline(
  stages: readonly ResolvedStage[],
  maxTotal: number,
  ports: HeldCandidatePipelinePorts,
  text: string,
): Promise<PipelineResult> {
  const seam = new HeldCandidateSeam();
  const events: PipelineEvent[] = [];
  let truncated = false;
  let round = 0;
  let continuations = 0;
  let staleRestarts = 0;

  const log = (e: PipelineEvent): void => {
    if (events.length < MAX_PIPELINE_EVENTS) events.push(e);
    else truncated = true;
  };
  const record = (finalDigest: string | null): PipelineRecord => ({
    stage_order: stages.map((s) => s.stage),
    events,
    truncated,
    rounds_used: round + 1,
    continuations_used: continuations,
    stale_restarts: staleRestarts,
    final_digest: finalDigest,
    citable: false,
    protected: true,
  });
  const finish = (
    outcome: 'incomplete' | 'blocked',
    reason: string,
    binding: CandidateBinding | null,
  ): PipelineResult => {
    seam.drop();
    return { published: false, outcome, reason, text: null, binding, record: record(null) };
  };

  const entryBlocker = firstBlocker(ports);
  if (entryBlocker) return finish('blocked', entryBlocker, null);
  if (typeof text !== 'string') return finish('incomplete', 'pipeline_no_candidate', null);

  const bind = (t: string): CandidateBinding => {
    seam.hold(t);
    const cur = ports.readBinding();
    return Object.freeze({
      candidate_digest: digestText(t),
      workspace_generation: cur.workspace_generation,
      snapshot_digest: cur.snapshot_digest,
      contract_digest: cur.contract_digest,
    });
  };

  let candidate = text;
  let current: CandidateBinding = bind(candidate);
  const end = (outcome: 'incomplete' | 'blocked', reason: string): PipelineResult =>
    finish(outcome, reason, current);

  const isStale = (): boolean => {
    const cur = ports.readBinding();
    return (
      cur.workspace_generation !== current.workspace_generation ||
      cur.snapshot_digest !== current.snapshot_digest ||
      cur.contract_digest !== current.contract_digest
    );
  };
  /** Discards verdicts and rebinds; no cap is replenished. */
  const onStale = (): PipelineResult | null => {
    staleRestarts += 1;
    if (staleRestarts > MAX_STALE_RESTARTS) return end('incomplete', 'stale_binding');
    current = bind(candidate);
    round += 1;
    return null;
  };
  const commit = (bytes: string): void => {
    candidate = bytes;
    current = bind(bytes);
    round += 1;
  };

  const perStage = new Map<HeldCandidateStage, number>();
  const invoked = new Set<string>();
  const reviewed = new Set<HeldCandidateStage>();
  const restartIndex = stages.length > 0 && stages[0].stage === 'self_review' ? 1 : 0;
  let start = 0;

  for (;;) {
    let restart = false;

    for (let i = start; i < stages.length && !restart; i += 1) {
      const { stage, mount, mandatory } = stages[i];

      const pre = firstBlocker(ports);
      if (pre) return end('blocked', pre);

      if (!mandatory && reviewed.has(stage)) {
        log({
          round,
          stage,
          mode: null,
          digest: current.candidate_digest,
          outcome: 'review_not_rerun',
        });
        continue;
      }

      const cap = mount.maxContinuations ?? 1;
      const used = perStage.get(stage) ?? 0;
      const mode: 'full' | 'check_only' =
        used < cap && continuations < maxTotal ? 'full' : 'check_only';
      const key = [
        current.candidate_digest,
        current.workspace_generation,
        current.snapshot_digest,
        stage,
        mode,
      ].join('|');
      if (invoked.has(key)) {
        // Never reuse a stale verdict for bytes that were already judged.
        return end('incomplete', `candidate_unchanged:${stage}`);
      }
      invoked.add(key);
      if (!mandatory) reviewed.add(stage);

      const input: StageInput = Object.freeze({
        candidate_bytes: candidate,
        binding: current,
        mode,
        round,
      });
      const ev = (outcome: string, reason?: string): void =>
        log({
          round: input.round,
          stage,
          mode,
          digest: input.binding.candidate_digest,
          outcome,
          ...(reason === undefined ? {} : { reason }),
        });

      let out: StageOutcome;
      try {
        out = await mount.run(input);
      } catch {
        if (mandatory) {
          ev('stage_error');
          return end('incomplete', `stage_error:${stage}`);
        }
        out = { kind: 'fail_open', reason: 'stage_error' };
      }

      const post = firstBlocker(ports);
      if (post) return end('blocked', post);
      if (isStale()) {
        ev('stale_binding');
        const r = onStale();
        if (r) return r;
        restart = true;
        continue;
      }

      if (!out || typeof out !== 'object') {
        ev('invalid_outcome');
        return end('incomplete', `invalid_outcome:${stage}`);
      }

      switch (out.kind) {
        case 'pass':
          ev('pass');
          break;
        case 'skip':
        case 'fail_open':
          ev(out.kind, out.reason);
          if (mandatory) return end('incomplete', `mandatory_gate_${out.kind}:${stage}`);
          break;
        case 'block':
          ev('block', out.reason);
          return end('incomplete', `gate_blocked:${stage}:${out.reason}`);
        case 'replace_candidate': {
          if (stage !== 'self_review' || typeof out.bytes !== 'string') {
            ev('invalid_outcome');
            return end('incomplete', `invalid_outcome:${stage}`);
          }
          if (continuations >= maxTotal) {
            ev('continuation_not_granted', 'continuation_cap_spent');
            break;
          }
          continuations += 1;
          ev('replace_candidate');
          commit(out.bytes);
          restart = true;
          break;
        }
        case 'continue': {
          const kind = out.continuation;
          if (CONTINUATION_OWNER[kind] !== stage || typeof out.feedback !== 'string') {
            ev('invalid_outcome');
            return end('incomplete', `invalid_outcome:${stage}`);
          }
          let refusal: string | null = mode === 'full' ? null : 'continuation_cap_spent';
          let hold: HoldResult | null = null;
          let feedback = out.feedback;

          if (refusal === null) {
            // Reserve first: a refused hold means zero calls and no handoff.
            const plan: PlannedCall[] = [
              { purpose: `continuation:${kind}`, ...(mount.continuationCall ?? {}) },
            ];
            for (const s of stages) {
              if (s.mandatory && s.mount.inference) {
                plan.push({ purpose: `gate:${s.stage}`, ...s.mount.inference });
              }
            }
            plan.push({ purpose: 'finalization' });
            hold = ports.acquireHold(plan);
            if (!hold.ok) refusal = 'hold_refused';
          }

          if (refusal !== null || hold === null || !hold.ok) {
            const why = refusal ?? 'hold_refused';
            ev('continuation_not_granted', why);
            if (mandatory) return end('incomplete', `gate_failed:${stage}:${why}`);
            break;
          }

          let result: ContinuationResult | null = null;
          let failure: string | null = null;
          try {
            if (ports.redact) feedback = ports.redact(feedback);
            if (ports.ingestFeedback) {
              await ports.ingestFeedback({
                stage,
                origin: `held_candidate:${stage}`,
                bytes: feedback,
                trusted: false,
              });
            }
            const mid = firstBlocker(ports);
            if (mid) {
              failure = `blocker:${mid}`;
            } else {
              continuations += 1;
              perStage.set(stage, used + 1);
              ev(`continue:${kind}`);
              result = await ports.runContinuation({
                kind,
                stage,
                feedback,
                toolsAllowed: kind === 'ordinary_revise',
                round,
              });
            }
          } catch {
            failure = 'continuation_error';
          } finally {
            hold.release();
          }

          const after = firstBlocker(ports);
          if (after) return end('blocked', after);
          if (failure !== null) {
            if (failure.startsWith('blocker:')) return end('blocked', failure.slice(8));
            return end('incomplete', failure);
          }
          if (!result || result.kind !== 'final_answer' || typeof result.text !== 'string') {
            return end('incomplete', 'pipeline_no_candidate');
          }
          commit(result.text);
          restart = true;
          break;
        }
        default:
          ev('invalid_outcome');
          return end('incomplete', `invalid_outcome:${stage}`);
      }
    }

    if (restart) {
      start = restartIndex;
      continue;
    }

    // Atomic publication boundary: recheck blockers and the binding under the lock.
    const lock = ports.withWorkspaceLock ?? (<T>(fn: () => Promise<T>): Promise<T> => fn());
    type Boundary =
      | { kind: 'done'; text: string }
      | { kind: 'stale' }
      | { kind: 'blocked'; name: BlockerName }
      | { kind: 'error'; reason: string };
    let boundary: Boundary;
    try {
      boundary = await lock<Boundary>(async () => {
        const b = firstBlocker(ports);
        if (b) return { kind: 'blocked', name: b };
        if (isStale()) return { kind: 'stale' };
        const released = seam.releaseToGates();
        if (!released || released.digest !== current.candidate_digest) {
          return { kind: 'error', reason: 'held_candidate_mismatch' };
        }
        await ports.publish({ text: released.text, binding: current });
        return { kind: 'done', text: released.text };
      });
    } catch {
      boundary = { kind: 'error', reason: 'publication_error' };
    }

    if (boundary.kind === 'blocked') return end('blocked', boundary.name);
    if (boundary.kind === 'error') return end('incomplete', boundary.reason);
    if (boundary.kind === 'stale') {
      log({
        round,
        stage: 'publication',
        mode: null,
        digest: current.candidate_digest,
        outcome: 'stale_binding',
      });
      const r = onStale();
      if (r) return r;
      start = restartIndex;
      continue;
    }

    log({
      round,
      stage: 'publication',
      mode: null,
      digest: current.candidate_digest,
      outcome: 'published',
    });
    return {
      published: true,
      outcome: 'published',
      reason: 'published',
      text: boundary.text,
      binding: current,
      record: record(current.candidate_digest),
    };
  }
}

/**
 * Minimal structured_output mount built on cap_80's real strict parser.
 * It checks strict-JSON well-formedness only (no schema); a host with an
 * output contract should adapt cap_80's schema validator instead.
 */
export function strictJsonStage(maxReemits = 1): StageMount {
  return {
    maxContinuations: maxReemits,
    run(input: StageInput): StageOutcome {
      const parsed = parseStrictAnswer(input.candidate_bytes);
      if (parsed.ok) return { kind: 'pass' };
      return {
        kind: 'continue',
        continuation: 'reemit',
        feedback: JSON.stringify([{ code: 'not_json', pointer: '', keyword: 'parse' }]),
      };
    },
  };
}
