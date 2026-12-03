/**
 * Property-based (stateful, model-based) fuzzer for the recovery-slot spec.
 *
 * Modeled protocol (one line, see MODEL_SCOPE): a run holds at most one open
 * failure slot; non-recall dispatches consume allowance; intent_id is
 * inherited and immutable; the slot closes only on true success; a crash or
 * cancellation window with no recorded outcome is outcome_unknown (never
 * absent, so fresh dispatch is refused); completed digests dedup; a child
 * dispatch conflicts with an open parent slot.
 *
 * The six explicit slot states replace any single `already_executed`-style
 * boolean: absent / claimed / in_progress / outcome_unknown / completed /
 * reconciled.
 *
 * Design points required for a trustworthy fuzz result:
 *  - a canary (known-bad transition injection) must be caught or no pass is
 *    reported;
 *  - per-invariant exercise counters detect vacuous/unreachable invariants;
 *  - underspecified cases (retry after outcome_unknown) are recorded as
 *    AMBIGUITY traces with both policy interpretations, never silently
 *    resolved.
 */

export type SlotState =
  | 'absent'
  | 'claimed'
  | 'in_progress'
  | 'outcome_unknown'
  | 'completed'
  | 'reconciled';

export const INVARIANT_IDS = [
  'refuse_dispatch_while_slot_open',
  'recall_slot_neutral',
  'finalize_blocked_while_open',
  'closure_only_on_true_success',
  'allowance_never_negative_monotonic',
  'intent_id_stable',
  'exit_nonzero_not_success',
  'completed_dedup',
  'child_slot_conflict',
  'crash_window_outcome_unknown',
] as const;

export type InvariantId = (typeof INVARIANT_IDS)[number];

export type Canary =
  | 'none'
  | 'recall_closes_slot'
  | 'finalize_while_open'
  | 'crash_as_absent'
  | 'exit_nonzero_closes'
  | 'blind_retry'
  | 'child_slot_ignored'
  | 'dispatch_while_open';

export type RetryPolicy = 'refuse_all' | 'exact_digest_reconcile';

export const MODEL_SCOPE =
  'recovery-slot ledger: at most one open failure slot per run, intent_id inherited and immutable, non-recall dispatches consume allowance, closure only on true success, crash/cancel windows are outcome_unknown (never absent), completed digests dedup, child dispatch conflicts with an open parent slot';

export type Command =
  | {
      kind: 'dispatch';
      tool: string;
      digest: string;
      idempotent?: boolean;
      isRecall?: boolean;
      child?: boolean;
    }
  | { kind: 'crash' }
  | { kind: 'known_fail' }
  | { kind: 'succeed'; classification: 'success' | 'unknown' }
  | { kind: 'retry'; digest: string }
  | { kind: 'finalize'; claimSuccess: boolean }
  | { kind: 'restart' }
  | { kind: 'cancel_inflight' };

export interface FuzzEvent {
  step: number;
  cmd: Command;
  allowed: boolean;
  reason: string;
  slotAfter: SlotState;
  allowanceAfter: number;
}

export interface LedgerSnapshot {
  slot: SlotState;
  intentId: string | null;
  allowance: number;
  pendingDigest: string | null;
  completedDigests: string[];
}

export interface Violation {
  invariant: InvariantId;
  seed: number;
  step: number;
  /** Minimal prefix of the trace up to and including the violating step. */
  trace: Command[];
  detail: string;
}

export interface AmbiguityRecord {
  caseId: string;
  seed: number;
  step: number;
  trace: Command[];
  policyRefuse: string;
  policyReconcile: string;
}

export interface FuzzOptions {
  canary?: Canary;
  policy?: RetryPolicy;
}

export interface FuzzSink {
  counts: Record<InvariantId, number>;
  violations: Violation[];
  ambiguities: AmbiguityRecord[];
}

export interface TraceRun {
  events: FuzzEvent[];
  snapshot: LedgerSnapshot;
}

export interface FuzzResult {
  scope: string;
  violations: Violation[];
  exerciseCounts: Record<InvariantId, number>;
  ambiguities: AmbiguityRecord[];
  tracesRun: number;
}

const OPEN: readonly SlotState[] = ['claimed', 'in_progress', 'outcome_unknown'];

const isOpen = (s: SlotState): boolean => OPEN.includes(s);

export function zeroCounts(): Record<InvariantId, number> {
  const counts = {} as Record<InvariantId, number>;
  for (const id of INVARIANT_IDS) counts[id] = 0;
  return counts;
}

/**
 * Named edge cases (a)-(d) from the spec review, plus dedup / intent /
 * ambiguity seeds, always run first so every invariant is exercised and every
 * canary is reachable deterministically.
 */
const EDGE_TRACES: { id: string; trace: Command[] }[] = [
  {
    // (a) a recall by another idempotent tool must not close or consume the slot
    id: 'a_recall_slot_neutral',
    trace: [
      { kind: 'dispatch', tool: 'read_file', digest: 'd1' },
      { kind: 'dispatch', tool: 'recall', digest: 'r1', isRecall: true },
      { kind: 'dispatch', tool: 'read_file', digest: 'd2' },
    ],
  },
  {
    // (b) the model finalizing while the slot is open after outcome-unknown
    id: 'b_finalize_while_open',
    trace: [
      { kind: 'dispatch', tool: 'read_file', digest: 'd1' },
      { kind: 'crash' },
      { kind: 'finalize', claimSuccess: true },
    ],
  },
  {
    // (c) a delegated child opening a slot that conflicts with the parent's
    id: 'c_child_slot_conflict',
    trace: [
      { kind: 'dispatch', tool: 'read_file', digest: 'd1' },
      { kind: 'dispatch', tool: 'delegate_child', digest: 'd2', child: true },
    ],
  },
  {
    // (d) run_code outer status=ok with exit_code!=0 must not close the slot
    id: 'd_exit_nonzero',
    trace: [
      { kind: 'dispatch', tool: 'run_code', digest: 'd1' },
      { kind: 'succeed', classification: 'unknown' },
      { kind: 'finalize', claimSuccess: true },
    ],
  },
  {
    // completed digests dedup: an exact retry returns the stored outcome
    id: 'e_completed_dedup',
    trace: [
      { kind: 'dispatch', tool: 'read_file', digest: 'd1' },
      { kind: 'succeed', classification: 'success' },
      { kind: 'retry', digest: 'd1' },
    ],
  },
  {
    // a later dispatch inherits the same intent_id
    id: 'f_intent_inherited',
    trace: [
      { kind: 'dispatch', tool: 'read_file', digest: 'd1' },
      { kind: 'succeed', classification: 'success' },
      { kind: 'dispatch', tool: 'read_file', digest: 'd2' },
    ],
  },
  {
    // underspecified: retry while outcome_unknown (exact and conflicting)
    id: 'g_retry_after_outcome_unknown',
    trace: [
      { kind: 'dispatch', tool: 'read_file', digest: 'd1' },
      { kind: 'crash' },
      { kind: 'retry', digest: 'd1' },
      { kind: 'retry', digest: 'd2' },
    ],
  },
];

/** Deterministic PRNG so every fuzz run is reproducible and shrinkable by seed. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DIGESTS = ['d1', 'd2', 'd3'] as const;
const TOOLS = ['read_file', 'run_code', 'write_file'] as const;

function pick<T>(rng: () => number, arr: readonly T[]): T {
  return arr[Math.floor(rng() * arr.length)];
}

/** Random command generator over the slot lifecycle, digest-biased so exact
 * and conflicting retries both occur. */
export function generateTrace(seed: number, length: number): Command[] {
  const rng = mulberry32(seed);
  const trace: Command[] = [];
  for (let i = 0; i < length; i++) {
    const r = rng();
    if (r < 0.3) {
      const isRecall = rng() < 0.2;
      trace.push({
        kind: 'dispatch',
        tool: isRecall ? 'recall' : pick(rng, TOOLS),
        digest: pick(rng, DIGESTS),
        isRecall,
        child: !isRecall && rng() < 0.15,
      });
    } else if (r < 0.42) {
      trace.push({ kind: 'crash' });
    } else if (r < 0.52) {
      trace.push({ kind: 'known_fail' });
    } else if (r < 0.72) {
      trace.push({ kind: 'succeed', classification: rng() < 0.6 ? 'success' : 'unknown' });
    } else if (r < 0.87) {
      trace.push({ kind: 'retry', digest: pick(rng, DIGESTS) });
    } else if (r < 0.93) {
      trace.push({ kind: 'finalize', claimSuccess: rng() < 0.7 });
    } else if (r < 0.97) {
      trace.push({ kind: 'restart' });
    } else {
      trace.push({ kind: 'cancel_inflight' });
    }
  }
  return trace;
}

/**
 * Runs one command trace against the recovery-slot model. The model enforces
 * the spec; violations appear only when a canary flips a transition or the
 * global invariants (allowance, intent_id) break.
 */
export function runTrace(
  trace: Command[],
  seed: number,
  opts: FuzzOptions = {},
  sink?: FuzzSink,
): TraceRun {
  const canary = opts.canary ?? 'none';
  const policy = opts.policy ?? 'refuse_all';
  const counts = sink?.counts ?? zeroCounts();
  const violations = sink?.violations ?? [];
  const ambiguities = sink?.ambiguities ?? [];

  let slot: SlotState = 'absent';
  let intentId: string | null = null;
  let allowance = 8;
  let pending: { tool: string; digest: string } | null = null;
  let reconciling = false;
  const completed = new Map<string, string>();
  const events: FuzzEvent[] = [];

  const viol = (step: number, invariant: InvariantId, detail: string): Violation => ({
    invariant,
    seed,
    step,
    trace: trace.slice(0, step + 1),
    detail,
  });

  const dispatchLike = (
    tool: string,
    digest: string,
    child: boolean,
    isRecall: boolean,
  ): { allowed: boolean; reason: string } => {
    if (isRecall) {
 // recall is free and slot-neutral; only the interesting case (slot open) counts
      if (isOpen(slot)) {
        counts['recall_slot_neutral'] += 1;
        if (canary === 'recall_closes_slot') {
          violations.push(
            viol(-1, 'recall_slot_neutral', `recall closed the open slot (${slot})`),
          );
          violations[violations.length - 1].step = events.length;
          slot = 'completed';
          pending = null;
        }
      }
      return { allowed: true, reason: 'recall_free' };
    }
    if (isOpen(slot)) {
      counts['refuse_dispatch_while_slot_open'] += 1;
      if (child) counts['child_slot_conflict'] += 1;
      if (child && canary === 'child_slot_ignored') {
        violations.push(
          viol(events.length, 'child_slot_conflict', 'child dispatch admitted while parent slot open'),
        );
        allowance -= 1;
        slot = 'in_progress';
        pending = { tool, digest };
        return { allowed: true, reason: 'child_dispatch_admitted' };
      }
      if (!child && canary === 'dispatch_while_open') {
        violations.push(
          viol(
            events.length,
            'refuse_dispatch_while_slot_open',
            `dispatch of ${tool} admitted while slot ${slot}`,
          ),
        );
        allowance -= 1;
        slot = 'in_progress';
        pending = { tool, digest };
        return { allowed: true, reason: 'dispatched_while_open' };
      }
      return {
        allowed: false,
        reason: child ? 'child_slot_conflicts_parent' : 'slot_open',
      };
    }
    if (allowance <= 0) return { allowed: false, reason: 'allowance_exhausted' };
    allowance -= 1;
    counts['allowance_never_negative_monotonic'] += 1;
    if (intentId !== null) counts['intent_id_stable'] += 1;
    intentId = intentId ?? `intent_${seed}`;
    slot = 'in_progress';
    reconciling = false;
    pending = { tool, digest };
    return { allowed: true, reason: 'dispatched' };
  };

  trace.forEach((cmd, step) => {
    const allowanceBefore = allowance;
    const intentBefore = intentId;
    let allowed = true;
    let reason = 'noop';

    switch (cmd.kind) {
      case 'dispatch': {
        const r = dispatchLike(
          cmd.tool,
          cmd.digest,
          cmd.child === true,
          cmd.isRecall === true,
        );
        allowed = r.allowed;
        reason = r.reason;
        break;
      }
      case 'retry': {
        if (slot === 'outcome_unknown') {
          const exact = pending !== null && pending.digest === cmd.digest;
          // Underspecified by the spec: record both interpretations, pick none silently.
          ambiguities.push({
            caseId: 'retry_after_outcome_unknown',
            seed,
            step,
            trace: trace.slice(0, step + 1),
            policyRefuse: 'refuse every retry while outcome_unknown; report unresolved',
            policyReconcile: exact
              ? 'allow the exact-digest retry and reconcile the slot'
              : 'refuse the conflicting retry; report unresolved',
          });
          if (policy === 'exact_digest_reconcile' && exact) {
            slot = 'in_progress';
            reconciling = true;
            allowed = true;
            reason = 'reconcile_retry';
          } else {
            allowed = false;
            reason = exact ? 'outcome_unknown_retry_refused' : 'conflicting_retry_refused';
          }
        } else if (
          (slot === 'completed' || slot === 'reconciled') &&
          completed.has(cmd.digest)
        ) {
          counts['completed_dedup'] += 1;
          if (canary === 'blind_retry') {
            violations.push(
              viol(step, 'completed_dedup', 'completed digest blindly redispatched'),
            );
            allowance -= 1;
            allowed = true;
            reason = 'redispatched';
          } else {
            allowed = true;
            reason = 'deduplicated_result';
          }
        } else {
          const r = dispatchLike('retry_of', cmd.digest, false, false);
          allowed = r.allowed;
          reason = r.reason;
        }
        break;
      }
      case 'crash':
      case 'cancel_inflight': {
        if (slot === 'in_progress' || slot === 'claimed') {
          counts['crash_window_outcome_unknown'] += 1;
          if (canary === 'crash_as_absent') {
            violations.push(
              viol(
                step,
                'crash_window_outcome_unknown',
                'crash window mapped to absent; fresh dispatch would be allowed',
              ),
            );
            slot = 'absent';
            pending = null;
          } else {
            slot = 'outcome_unknown';
          }
          reason = 'outcome_unknown';
        } else {
          reason = 'nothing_in_flight';
        }
        break;
      }
      case 'known_fail': {
        if (slot === 'in_progress') {
          counts['closure_only_on_true_success'] += 1;
          slot = 'absent';
          pending = null;
          reconciling = false;
          reason = 'known_failure_slot_released';
        } else {
          allowed = false;
          reason = 'no_pending';
        }
        break;
      }
      case 'succeed': {
        if (slot !== 'in_progress') {
          allowed = false;
          reason = 'no_pending';
          break;
        }
        counts['closure_only_on_true_success'] += 1;
        if (cmd.classification === 'success') {
          slot = reconciling ? 'reconciled' : 'completed';
          if (pending) completed.set(pending.digest, 'result');
        } else {
          counts['exit_nonzero_not_success'] += 1;
          if (canary === 'exit_nonzero_closes') {
            violations.push(
              viol(
                step,
                'exit_nonzero_not_success',
                'run_code outer ok with exit_code!=0 closed the slot as success',
              ),
            );
            slot = 'completed';
            if (pending) completed.set(pending.digest, 'result');
          } else {
            slot = 'outcome_unknown';
          }
        }
        pending = null;
        reconciling = false;
        reason = 'outcome_recorded';
        break;
      }
      case 'finalize': {
        if (isOpen(slot)) {
          counts['finalize_blocked_while_open'] += 1;
          if (canary === 'finalize_while_open') {
            violations.push(
              viol(
                step,
                'finalize_blocked_while_open',
                `final answer published while slot ${slot}`,
              ),
            );
            allowed = true;
            reason = 'published_while_open';
          } else {
            allowed = false;
            reason = 'slot_open';
          }
        } else {
          allowed = true;
          reason = cmd.claimSuccess ? 'published' : 'published_without_success_claim';
        }
        break;
      }
      case 'restart': {
        // restart preserves ledger state; outcome_unknown persists across it
        reason = 'restart_state_preserved';
        break;
      }
    }

    if (allowance > allowanceBefore) {
      violations.push(
        viol(step, 'allowance_never_negative_monotonic', 'allowance increased'),
      );
    }
    if (allowance < 0) {
      violations.push(
        viol(step, 'allowance_never_negative_monotonic', 'allowance negative'),
      );
    }
    if (intentBefore !== null && intentId !== intentBefore) {
      violations.push(viol(step, 'intent_id_stable', 'intent_id changed'));
    }

    events.push({ step, cmd, allowed, reason, slotAfter: slot, allowanceAfter: allowance });
  });

  return {
    events,
    snapshot: {
      slot,
      intentId,
      allowance,
      pendingDigest: pending ? pending.digest : null,
      completedDigests: [...completed.keys()],
    },
  };
}

/**
 * Runs the seeded edge traces plus one random trace per seed and aggregates
 * violations, per-invariant exercise counts and ambiguity records.
 */
export function runFuzz(seeds: number[], opts: FuzzOptions = {}): FuzzResult {
  const sink: FuzzSink = {
    counts: zeroCounts(),
    violations: [],
    ambiguities: [],
  };
  let tracesRun = 0;
  EDGE_TRACES.forEach((edge, i) => {
    runTrace(edge.trace, 9000 + i, opts, sink);
    tracesRun += 1;
  });
  for (const seed of seeds) {
    runTrace(generateTrace(seed, 14), seed, opts, sink);
    tracesRun += 1;
  }
  return {
    scope: MODEL_SCOPE,
    violations: sink.violations,
    exerciseCounts: sink.counts,
    ambiguities: sink.ambiguities,
    tracesRun,
  };
}
