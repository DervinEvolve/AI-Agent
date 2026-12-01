/**
 * Capability: Recovery-slot ownership (cap_recovery_slot_ownership)
 *
 * A deterministic state-machine model of the spec's recovery-slot design,
 * plus a seeded property-based fuzzer that stress-tests it against
 * adversarial event interleavings.
 *
 * Ownership rule (the spec under test):
 *  - The recovery slot is a runtime-owned record keyed by intent_id.
 *  - It is opened only by the FIRST non-success tool result for that intent.
 *  - While open, a second unrelated failure is ABSORBED into the same slot:
 *    it consumes one allowance, is logged as a secondary_failure note, and
 *    never opens a second slot or resets allowance.
 *  - The slot closes only on true success or an honest non-success finalization.
 *  - A late true success after allowance exhaustion is reported honestly as a
 *    success of the original intent (with a note), but never reopens the slot
 *    or grants new allowance.
 *  - A delegate_task child failure counts as ONE failure against the parent's
 *    slot; the child's internal retries never consume parent allowance.
 *  - Recall, reconciliation reads, and replans leave the slot untouched.
 *  - A non-idempotent timeout refuses same-tool dispatch until reconciliation
 *    shows the outcome.
 *
 * Everything here is a PURE reducer: (state, event) -> state. The fuzzer
 * checks invariants after every step; any violation is a spec clarification,
 * not a code fix (see docs/recovery-slot-ownership-spec-clarifications.md).
 */

export const DEFAULT_ALLOWANCE = 3;

export type SlotFailureOutcome =
  | 'unknown'
  | 'known_error'
  | 'timeout'
  | 'invalid_args';

export type ToolOutcome =
  | 'success'
  | 'known_error'
  | 'timeout'
  | 'unknown'
  | 'invalid_args';

export interface SecondaryFailureRecord {
  callId: string;
  toolName: string;
  outcome: string;
  /** true when this failure actually consumed allowance (allowance > 0). */
  consumedAllowance: boolean;
  note: string;
}

export interface RecoverySlotRecord {
  intentId: string;
  /** call_id of the primary failure that opened the slot. */
  callId: string;
  toolName: string;
  outcome: SlotFailureOutcome;
  idempotent: boolean;
  /** true once a reconciliation read resolved the ambiguous outcome. */
  reconciled: boolean;
  status: 'open' | 'exhausted' | 'closed';
  closedReason?: 'true_success' | 'honest_non_success_finalization';
  secondaryFailures: SecondaryFailureRecord[];
  notes: string[];
}

export interface LateSuccessRecord {
  callId: string;
  toolName: string;
  note: string;
}

export interface RecoverySlotState {
  intentId: string;
  allowance: number;
  slot: RecoverySlotRecord | null;
  lateSuccesses: LateSuccessRecord[];
  /** append-only event log; never consulted by the reducer's decisions. */
  log: string[];
}

export type RecoveryEvent =
  | {
      type: 'tool_result';
      callId: string;
      toolName: string;
      idempotent: boolean;
      outcome: ToolOutcome;
    }
  | {
      type: 'delegate_result';
      callId: string;
      /** retries the CHILD performed internally; never charged to the parent. */
      childRetries: number;
      outcome: 'success' | 'failure';
    }
  | { type: 'late_success'; callId: string; toolName: string }
  | { type: 'recall' }
  | { type: 'replan' }
  | {
      type: 'reconcile';
      callId: string;
      resolvedOutcome: 'success' | 'failure';
    }
  | { type: 'finalization' };

export function initRecoverySlotState(
  intentId = 'intent_1',
  allowance = DEFAULT_ALLOWANCE,
): RecoverySlotState {
  return {
    intentId,
    allowance,
    slot: null,
    lateSuccesses: [],
    log: [],
  };
}

function clone<T>(x: T): T {
  return JSON.parse(JSON.stringify(x)) as T;
}

/**
 * Dispatch guard: a non-idempotent timeout (or unknown outcome) refuses
 * same-tool dispatch until reconciliation shows the outcome.
 */
export function canDispatchTool(
  state: RecoverySlotState,
  toolName: string,
): { allowed: boolean; reason?: string } {
  const slot = state.slot;
  if (!slot || slot.status === 'closed') return { allowed: true };
  if (slot.idempotent) return { allowed: true };
  if (
    (slot.outcome === 'timeout' || slot.outcome === 'unknown') &&
    !slot.reconciled &&
    slot.toolName === toolName
  ) {
    return {
      allowed: false,
      reason: 'non_idempotent_timeout_same_tool_requires_reconciliation',
    };
  }
  return { allowed: true };
}

/**
 * The pure reducer. Applies one event and returns a NEW state; the input
 * state is never mutated.
 */
export function applyEvent(
  state: RecoverySlotState,
  event: RecoveryEvent,
): RecoverySlotState {
  const s = clone(state);
  const slot = s.slot;
  const log = (m: string) => {
    s.log.push(m);
  };

  // Consume allowance; an open slot becomes 'exhausted' at zero.
  // Allowance is a floor at 0: it can never go negative.
  const consume = (n: number) => {
    s.allowance = Math.max(0, s.allowance - n);
    if (s.slot && s.slot.status === 'open' && s.allowance === 0) {
      s.slot.status = 'exhausted';
    }
  };

  switch (event.type) {
    case 'recall':
    case 'replan': {
      // Recall and replan NEVER mutate the slot or the allowance.
      log(`${event.type}:no_slot_mutation`);
      return s;
    }

    case 'reconcile': {
      // A reconciliation READ: resolves an ambiguous outcome without
      // consuming allowance and without mutating anything else.
      if (!slot || slot.status === 'closed' || slot.callId !== event.callId) {
        log('reconcile:no_matching_open_slot');
        return s;
      }
      slot.reconciled = true;
      if (event.resolvedOutcome === 'success') {
        slot.status = 'closed';
        slot.closedReason = 'true_success';
        log('reconcile:resolved_success_slot_closed');
      } else {
        slot.notes.push('reconcile:failure_outcome_confirmed');
        log('reconcile:resolved_failure_slot_unchanged');
      }
      return s;
    }

    case 'tool_result': {
      // Refuse same-tool dispatch after a non-idempotent timeout/unknown
      // until reconciliation shows the outcome. The runtime owns this
      // refusal, so the reducer drops the event entirely.
      if (
        slot &&
        slot.status !== 'closed' &&
        !slot.idempotent &&
        (slot.outcome === 'timeout' || slot.outcome === 'unknown') &&
        !slot.reconciled &&
        event.toolName === slot.toolName
      ) {
        log(`dispatch_refused_non_idempotent_timeout:${event.toolName}`);
        return s;
      }

      if (event.outcome === 'success') {
        if (slot && slot.status !== 'closed' && event.callId === slot.callId) {
          // A successful retry of the slotted operation: the retry consumed
          // one allowance at dispatch, then closes the slot on true success.
          consume(1);
          slot.status = 'closed';
          slot.closedReason = 'true_success';
          log('tool_result:slot_closed_true_success');
        } else {
          // Success of an unrelated operation: never touches the slot.
          log('tool_result:independent_success_no_slot_mutation');
        }
        return s;
      }

      // Non-success tool result.
      if (slot && slot.status === 'closed') {
        // A completed intent cannot start a fresh physical retry: a failure
        // arriving after finalization never opens a second slot.
        log('tool_result:failure_after_finalization_ignored_no_new_slot');
        return s;
      }

      if (!slot) {
        // First non-success result for this intent opens the (single) slot.
        s.slot = {
          intentId: s.intentId,
          callId: event.callId,
          toolName: event.toolName,
          outcome: event.outcome as SlotFailureOutcome,
          idempotent: event.idempotent,
          reconciled: false,
          status: 'open',
          secondaryFailures: [],
          notes: [],
        };
        consume(1);
        log('tool_result:slot_opened');
        return s;
      }

      // Slot already open (or exhausted): absorb as a secondary failure.
      // Never opens a second slot, never resets allowance.
      const consumed = s.allowance > 0;
      consume(1);
      slot.secondaryFailures.push({
        callId: event.callId,
        toolName: event.toolName,
        outcome: event.outcome,
        consumedAllowance: consumed,
        note: consumed
          ? 'secondary_failure'
          : 'secondary_failure_after_exhaustion',
      });
      log('tool_result:secondary_failure_absorbed');
      return s;
    }

    case 'delegate_result': {
      if (event.outcome === 'success') {
        if (
          slot &&
          slot.status !== 'closed' &&
          slot.callId === event.callId &&
          slot.toolName === 'delegate_task'
        ) {
          slot.status = 'closed';
          slot.closedReason = 'true_success';
          log('delegate_result:slot_closed_true_success');
        } else {
          log('delegate_result:success_no_slot_mutation');
        }
        return s;
      }

      // Child failure: exactly ONE failure charged to the parent's slot.
      // Child-internal retries are never charged.
      if (slot && slot.status === 'closed') {
        log('delegate_result:failure_after_finalization_ignored');
        return s;
      }
      if (!slot) {
        s.slot = {
          intentId: s.intentId,
          callId: event.callId,
          toolName: 'delegate_task',
          outcome: 'known_error',
          idempotent: false,
          reconciled: false,
          status: 'open',
          secondaryFailures: [],
          notes: [`child_retries_not_charged:${event.childRetries}`],
        };
        consume(1);
        log('delegate_result:slot_opened_by_child_failure');
        return s;
      }
      const consumed = s.allowance > 0;
      consume(1);
      slot.secondaryFailures.push({
        callId: event.callId,
        toolName: 'delegate_task',
        outcome: 'delegate_child_failure',
        consumedAllowance: consumed,
        note: consumed ? 'secondary_failure' : 'secondary_failure_after_exhaustion',
      });
      slot.notes.push(`child_retries_not_charged:${event.childRetries}`);
      log('delegate_result:child_failure_absorbed');
      return s;
    }

    case 'late_success': {
      if (
        slot &&
        slot.status === 'open' &&
        event.callId === slot.callId
      ) {
        // The original operation's true result arrived while the slot was
        // still open with allowance remaining: that IS true success.
        slot.status = 'closed';
        slot.closedReason = 'true_success';
        log('late_success:open_slot_closed_true_success');
        return s;
      }
      // Arrived after exhaustion (or after the slot closed / with no match):
      // reported honestly, never reopens the slot, never grants allowance.
      s.lateSuccesses.push({
        callId: event.callId,
        toolName: event.toolName,
        note: 'late_true_success_reported_after_exhaustion_slot_not_reopened_no_new_allowance',
      });
      log('late_success:reported_no_reopen_no_allowance');
      return s;
    }

    case 'finalization': {
      if (slot && slot.status !== 'closed') {
        slot.status = 'closed';
        slot.closedReason = 'honest_non_success_finalization';
        log('finalization:slot_closed_honest_non_success');
      } else {
        log('finalization:no_open_slot');
      }
      return s;
    }
  }
}

/** Deterministic seeded PRNG (mulberry32). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FUZZ_TOOLS = ['write_db', 'send_email', 'http_post', 'read_file'];
const FUZZ_OUTCOMES: ToolOutcome[] = [
  'success',
  'known_error',
  'timeout',
  'unknown',
  'invalid_args',
];

/**
 * Generate an adversarial event sequence from a seed. Deliberately mixes
 * recall/replan/reconcile reads around failures, duplicate deliveries,
 * delegate results, late successes, and finalizations.
 */
export function generateEventSequence(seed: number, length: number): RecoveryEvent[] {
  const rand = mulberry32(seed);
  const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)];
  const events: RecoveryEvent[] = [];
  let callCounter = 0;
  const mintCall = () => `call_${++callCounter}`;

  for (let i = 0; i < length; i += 1) {
    const roll = rand();
    if (roll < 0.4) {
      events.push({
        type: 'tool_result',
        callId: mintCall(),
        toolName: pick(FUZZ_TOOLS),
        idempotent: rand() < 0.4,
        outcome: pick(FUZZ_OUTCOMES),
      });
    } else if (roll < 0.5) {
      events.push({
        type: 'delegate_result',
        callId: mintCall(),
        childRetries: Math.floor(rand() * 3),
        outcome: rand() < 0.5 ? 'success' : 'failure',
      });
    } else if (roll < 0.6) {
      // late success: sometimes reuses an earlier call_id (duplicate/late
      // delivery), sometimes a fresh one.
      const reuse = callCounter > 0 && rand() < 0.7;
      events.push({
        type: 'late_success',
        callId: reuse ? `call_${Math.max(1, Math.ceil(rand() * callCounter))}` : mintCall(),
        toolName: pick(FUZZ_TOOLS),
      });
    } else if (roll < 0.7) {
      events.push({ type: 'recall' });
    } else if (roll < 0.78) {
      events.push({ type: 'replan' });
    } else if (roll < 0.88) {
      const reuse = callCounter > 0 && rand() < 0.8;
      events.push({
        type: 'reconcile',
        callId: reuse ? `call_${Math.max(1, Math.ceil(rand() * callCounter))}` : mintCall(),
        resolvedOutcome: rand() < 0.5 ? 'success' : 'failure',
      });
    } else {
      events.push({ type: 'finalization' });
    }
  }
  return events;
}

function stripLog(s: RecoverySlotState): Omit<RecoverySlotState, 'log'> {
  const { log: _log, ...rest } = s;
  return rest;
}

export interface FuzzResult {
  violations: string[];
  coverage: Record<string, boolean>;
  seeds: number;
  steps: number;
}

/**
 * Property-based fuzz of the recovery-slot reducer. Checks, after EVERY
 * step, the invariants the spec claims:
 *  1. allowance never goes negative (and never increases / never resets).
 *  2. recall and replan never mutate the slot, allowance, or late successes.
 *  3. at most one slot exists per intent (structural: slot is singular).
 *  4. a closed slot always carries a closedReason of true_success or
 *     honest_non_success_finalization — nothing else closes it.
 *  5. a non-idempotent timeout is never auto-retried: any tool_result for
 *     the slotted tool before reconciliation is a full no-op.
 */
export function fuzzRecoverySlot(
  seeds = 300,
  length = 80,
  allowance = DEFAULT_ALLOWANCE,
): FuzzResult {
  const violations: string[] = []
  const coverage: Record<string, boolean> = {
    slot_opened: false,
    secondary_failure_absorbed: false,
    secondary_failure_after_exhaustion: false,
    delegate_failure_absorbed: false,
    late_success_after_exhaustion: false,
    failure_after_finalization: false,
    reconcile_resolved: false,
    dispatch_refused_non_idempotent_timeout: false,
    recall_during_open_slot: false,
    exhausted_state_observed: false,
  };

  for (let seed = 1; seed <= seeds; seed += 1) {
    let state = initRecoverySlotState('intent_fuzz', allowance);
    const events = generateEventSequence(seed, length);

    for (const event of events) {
      const before = state;
      const after = applyEvent(before, event);
      state = after;

      const where = `seed=${seed} event=${JSON.stringify(event)}`;

      // 1. allowance monotone non-increasing, never negative.
      if (after.allowance < 0 || after.allowance > before.allowance) {
        violations.push(`allowance invariant broken: ${where}`);
      }

      // 2. recall / replan leave everything but the log untouched.
      if (event.type === 'recall' || event.type === 'replan') {
      if (
        JSON.stringify(stripLog(after)) !== JSON.stringify(stripLog(before))
      ) {
        violations.push(`${event.type} mutated state: ${where}`);
      }
      if (before.slot && before.slot.status !== 'closed') {
        coverage.recall_during_open_slot = true;
      }
      }

      // 3. at most one slot (structural, but assert anyway).
      if (after.slot && after.slot.intentId !== after.intentId) {
        violations.push(`slot intent mismatch: ${where}`);
      }

      // 4. closed slots always carry a valid closedReason.
      if (after.slot && after.slot.status === 'closed') {
        const r = after.slot.closedReason;
        if (
          r !== 'true_success' &&
          r !== 'honest_non_success_finalization'
        ) {
          violations.push(`slot closed without valid reason: ${where}`);
        }
      }

      // 5. non-idempotent timeout never auto-retried: a tool_result for the
      // slotted tool, pre-reconciliation, must be a complete no-op.
      const bs = before.slot;
      if (
        event.type === 'tool_result' &&
        bs &&
        bs.status !== 'closed' &&
        !bs.idempotent &&
        (bs.outcome === 'timeout' || bs.outcome === 'unknown') &&
        !bs.reconciled &&
        event.toolName === bs.toolName
      ) {
        if (
          JSON.stringify(stripLog(after)) !== JSON.stringify(stripLog(before))
        ) {
          violations.push(`non-idempotent timeout auto-retried: ${where}`);
        }
      }

      // coverage tracking
      for (const entry of after.log.slice(before.log.length)) {
        if (entry.startsWith('tool_result:slot_opened')) coverage.slot_opened = true;
        if (entry.startsWith('tool_result:secondary_failure_absorbed')) {
          coverage.secondary_failure_absorbed = true;
        }
        if (entry.startsWith('delegate_result:child_failure_absorbed')) {
          coverage.delegate_failure_absorbed = true;
        }
        if (entry.startsWith('late_success:reported_no_reopen')) {
          coverage.late_success_after_exhaustion = true;
        }
        if (entry.startsWith('tool_result:failure_after_finalization')) {
          coverage.failure_after_finalization = true;
        }
        if (entry.startsWith('reconcile:resolved')) coverage.reconcile_resolved = true;
        if (entry.startsWith('dispatch_refused_non_idempotent_timeout')) {
          coverage.dispatch_refused_non_idempotent_timeout = true;
        }
      }
      if (
        after.slot &&
        after.slot.secondaryFailures.some((f) => !f.consumedAllowance)
      ) {
        coverage.secondary_failure_after_exhaustion = true;
      }
      if (after.slot && after.slot.status === 'exhausted') {
        coverage.exhausted_state_observed = true;
      }
    }
  }

  return {
    violations,
    coverage,
    seeds,
    steps: seeds * length,
  };
}
