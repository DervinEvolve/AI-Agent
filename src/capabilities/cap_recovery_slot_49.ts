/**
 * Capability: Recovery-slot spec-gap rule (cap_recovery_slot_49)
 *
 * A pure state machine encoding the recovery-slot discipline:
 *   (a) every non-recall dispatch while a slot is open consumes exactly one
 *       allowance, regardless of tool, outcome, or success;
 *   (b) a non-success from any tool never opens a second slot and never
 *       counts as a repair — it only decrements the allowance;
 *   (c) a success on a different tool is reconciliation evidence only. The
 *       slot closes only on a true success of the bound tool (for run_code:
 *       status=ok, exit_code=0, termination_confirmed=true);
 *   (d) an unknown-outcome on the bound tool blocks same-tool dispatch until
 *       reconciliation proves the original effect did not occur; an explicit
 *       retry then draws on the same allowance;
 *   (e) at allowance 0 the machine refuses all further recovery dispatches,
 *       mints no new slot, and emits an honest failure finalization naming
 *       the slot's call_id, the allowance spent, and the last known state.
 *
 * Deterministic and side-effect free: suitable for model-based fuzzing.
 */

export const RECOVERY_ALLOWANCE = 2;

export type SlotOutcome = 'unknown' | 'known_error' | 'timeout' | 'invalid_args';
export type EventOutcome = 'success' | 'non_success' | 'unknown';

export interface RunCodeObservation {
  status: 'ok' | 'error';
  exit_code: number;
  termination_confirmed: boolean;
}

/** True-success criteria for run_code: completed, exit 0, termination confirmed. */
export function isRunCodeTrueSuccess(obs: RunCodeObservation | undefined): boolean {
  if (!obs) return false;
  return obs.status === 'ok' && obs.exit_code === 0 && obs.termination_confirmed === true;
}

export interface DispatchEventInput {
  toolName: string;
  /** Recall (read-only retrieval) dispatches are never charged. */
  isRecall: boolean;
  outcome: EventOutcome;
  /** True when this dispatch is an explicit retry of the slot's bound call. */
  isRetryOfSlotTool?: boolean;
  /** True when reconciliation proved the original effect did not occur. */
  reconciliationProvedNoEffect?: boolean;
  /** Present when the dispatched tool is run_code. */
  runCode?: RunCodeObservation;
}

export interface SlotRecord {
  call_id: string;
  toolName: string;
  outcome: SlotOutcome;
  attemptsRemaining: number;
  attemptsSpent: number;
  /** True while the bound call's outcome is unknown (may have committed). */
  unknownOutcome: boolean;
  /** Reconciliation evidence gathered from successful other-tool dispatches. */
  reconciliationEvidence: string[];
  /** True once reconciliation proved the original effect did not occur. */
  retryProvedNoEffect: boolean;
}

export interface HonestFailureFinalization {
  kind: 'honest_failure';
  call_id: string;
  toolName: string;
  allowance_spent: number;
  last_known_state: string;
}

export type RefusalReason =
  | 'already_finalized'
  | 'allowance_exhausted'
  | 'unknown_blocks_same_tool'
  | 'retry_without_proof';

export interface DispatchDecision {
  allowed: boolean;
  charged: boolean;
  slotOpened: boolean;
  slotClosed: boolean;
  refusalReason?: RefusalReason;
  finalization?: HonestFailureFinalization;
  note?: 'reconciliation_evidence_only' | 'explicit_retry' | 'slot_opened';
}

export interface RecoveryMachineSnapshot {
  slot: SlotRecord | null;
  finalized: HonestFailureFinalization | null;
}

let slotCounter = 0;

export class RecoverySlotMachine {
  private slot: SlotRecord | null = null;
  private finalized: HonestFailureFinalization | null = null;
  private seq = 0;

  snapshot(): RecoveryMachineSnapshot {
    return {
      slot: this.slot ? { ...this.slot, reconciliationEvidence: [...this.slot.reconciliationEvidence] } : null,
      finalized: this.finalized,
    };
  }

  /**
   * Apply one dispatch event. Pure with respect to the outside world; mutates
   * only internal machine state.
   */
  dispatch(input: DispatchEventInput): DispatchDecision {
    this.seq += 1;

    if (this.finalized) {
      return {
        allowed: false,
        charged: false,
        slotOpened: false,
        slotClosed: false,
        refusalReason: 'already_finalized',
      };
    }

    // Recall is never a recovery dispatch: never charged, never blocked.
    if (input.isRecall) {
      if (this.slot && input.reconciliationProvedNoEffect) {
        this.slot.retryProvedNoEffect = true;
      }
      return { allowed: true, charged: false, slotOpened: false, slotClosed: false };
    }

    if (this.slot === null) {
      // No slot open: this dispatch is ordinary traffic.
      if (input.outcome === 'success') {
        return { allowed: true, charged: false, slotOpened: false, slotClosed: false };
      }
      // Non-success (including unknown) on fresh traffic opens the single slot.
      slotCounter += 1;
      this.slot = {
        call_id: `slot_${slotCounter}`,
        toolName: input.toolName,
        outcome: input.outcome === 'unknown' ? 'unknown' : 'known_error',
        attemptsRemaining: RECOVERY_ALLOWANCE,
        attemptsSpent: 0,
        unknownOutcome: input.outcome === 'unknown',
        reconciliationEvidence: [],
        retryProvedNoEffect: false,
      };
      return { allowed: true, charged: false, slotOpened: true, slotClosed: false, note: 'slot_opened' };
    }

    const slot = this.slot;

    // Unknown outcome on the bound tool blocks same-tool dispatch (including
    // retries) until reconciliation proves the original effect did not occur.
    if (
      slot.unknownOutcome &&
      input.toolName === slot.toolName &&
      !input.reconciliationProvedNoEffect &&
      !slot.retryProvedNoEffect
    ) {
      return {
        allowed: false,
        charged: false,
        slotOpened: false,
        slotClosed: false,
        refusalReason: 'unknown_blocks_same_tool',
      };
    }

    // An explicit retry of the bound tool requires proof the effect did not occur.
    if (input.isRetryOfSlotTool && !input.reconciliationProvedNoEffect && !slot.retryProvedNoEffect) {
      return {
        allowed: false,
        charged: false,
        slotOpened: false,
        slotClosed: false,
        refusalReason: 'retry_without_proof',
      };
    }

    // Allowance exhausted: refuse, mint no new slot, finalize honestly.
    if (slot.attemptsRemaining <= 0) {
      return {
        allowed: false,
        charged: false,
        slotOpened: false,
        slotClosed: false,
        refusalReason: 'allowance_exhausted',
        finalization: this.finalizeHonestFailure(),
      };
    }

    // (a) Every non-recall dispatch while the slot is open consumes exactly one allowance.
    slot.attemptsRemaining -= 1;
    slot.attemptsSpent += 1;

    if (input.outcome === 'success') {
      const boundTool = input.toolName === slot.toolName;
      // (c) True success requires the bound tool AND its true-success criteria.
      const trueSuccess = boundTool && (input.runCode === undefined || isRunCodeTrueSuccess(input.runCode));
      if (trueSuccess) {
        this.slot = null;
        return { allowed: true, charged: true, slotOpened: false, slotClosed: true };
      }
      // Success on a different tool (or non-true success on the bound tool):
      // reconciliation evidence only. The slot stays open.
      slot.reconciliationEvidence.push(`${input.toolName}@${this.seq}`);
      return {
        allowed: true,
        charged: true,
        slotOpened: false,
        slotClosed: false,
        note: 'reconciliation_evidence_only',
      };
    }

    // (b) A non-success never opens a second slot and never counts as a repair.
    if (input.outcome === 'unknown') {
      slot.unknownOutcome = true;
    }
    return { allowed: true, charged: true, slotOpened: false, slotClosed: false };
  }

  /**
   * Emit the honest failure finalization for the open slot. Idempotent.
   */
  finalizeHonestFailure(): HonestFailureFinalization {
    if (this.finalized) return this.finalized;
    if (!this.slot) {
      throw new Error('finalizeHonestFailure requires an open slot');
    }
    this.finalized = {
      kind: 'honest_failure',
      call_id: this.slot.call_id,
      toolName: this.slot.toolName,
      allowance_spent: this.slot.attemptsSpent,
      last_known_state: this.describeLastKnownState(),
    };
    return this.finalized;
  }

  private describeLastKnownState(): string {
    if (!this.slot) return 'no slot';
    const s = this.slot;
    const parts: string[] = [
      `slot_open_on=${s.toolName}`,
      `outcome=${s.outcome}`,
      `attempts_remaining=${Math.max(s.attemptsRemaining, 0)}`,
    ];
    if (s.unknownOutcome) parts.push('bound_call_outcome_unknown_effect_possibly_committed');
    if (s.reconciliationEvidence.length > 0) {
      parts.push(`reconciliation_evidence=${s.reconciliationEvidence.join(',')}`);
    } else {
      parts.push('reconciliation_evidence=none');
    }
    return parts.join(';');
  }
}

/**
 * Invariant checker for fuzzing. Returns a list of violations (empty = healthy).
 */
export function checkInvariants(snapshot: RecoveryMachineSnapshot): string[] {
  const violations: string[] = [];
  const { slot, finalized } = snapshot;

  // I1: allowance never negative.
  if (slot && slot.attemptsRemaining < 0) {
    violations.push('allowance_negative');
  }
  // I2: at most one open slot (structural: single slot field — check attempts bookkeeping).
  if (slot && slot.attemptsSpent < 0) {
    violations.push('attempts_spent_negative');
  }
  if (slot && slot.attemptsRemaining > RECOVERY_ALLOWANCE) {
    violations.push('allowance_grew_above_initial');
  }
  // I3: a finalized machine has no open slot and no further dispatch is permitted.
  if (finalized && slot) {
    violations.push('finalized_with_open_slot');
  }
  // I4: unknown-outcome slot must retain the original bound tool identity.
  if (slot && slot.unknownOutcome && (!slot.call_id || !slot.toolName)) {
    violations.push('unknown_slot_lost_identity');
  }
  return violations;
}

/** Deterministic PRNG (mulberry32) for reproducible fuzz sequences. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generate one random dispatch event from the PRNG. Covers the candidate
 * ambiguity space: recall vs run_code vs other tools, all three outcomes,
 * retries with and without proof, and run_code status=ok with exit_code!=0.
 */
export function randomEvent(rand: () => number): DispatchEventInput {
  const toolChoice = rand();
  const outcomeChoice = rand();
  const outcome: EventOutcome =
    outcomeChoice < 0.4 ? 'success' : outcomeChoice < 0.8 ? 'non_success' : 'unknown';
  const toolName =
    toolChoice < 0.2 ? 'recall' : toolChoice < 0.6 ? 'run_code' : 'search';
  const isRecall = toolName === 'recall' && rand() < 0.8;
  const input: DispatchEventInput = {
    toolName,
    isRecall,
    outcome: isRecall ? 'success' : outcome,
    isRetryOfSlotTool: !isRecall && rand() < 0.2,
    reconciliationProvedNoEffect: rand() < 0.25,
  };
  if (toolName === 'run_code') {
    const exitCode = outcome === 'success' ? (rand() < 0.75 ? 0 : 1) : 1;
    input.runCode = {
      status: 'ok',
      exit_code: exitCode,
      termination_confirmed: rand() < 0.8,
    };
  }
  return input;
}
