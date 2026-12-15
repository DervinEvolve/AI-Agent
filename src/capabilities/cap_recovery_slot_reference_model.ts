/**
 * Executable reference model for the recovery-slot disambiguation rule.
 *
 * Semantics encoded (each is a spec clarification derived from the rule text):
 *  (a) One slot per intent, bound to the first non-success call_id. A second,
 *      unrelated failure while a slot is open does NOT mint a second slot; it
 *      consumes exactly 1 allowance (charged at admission) and is recorded as
 *      a sub-failure on the existing slot.
 *  (b) A reconciliation call (idempotent tool used after a non-idempotent
 *      timeout) consumes 1 allowance whether it succeeds or fails, and never
 *      closes the slot. Reconciliation attempts are bounded per slot; beyond
 *      the bound the dispatch is blocked (never admitted, consumes nothing).
 *  (c) A recall of the timed-out call costs 0 allowance, never mutates slot
 *      state, and does not count as reconciliation. A recall that returns a
 *      definitive (non-unknown) outcome raises AmbiguousSpecError: the spec
 *      does not decide whether that closes the slot.
 *  (d) A delegate_task child failure does not inherit the parent's slot or
 *      allowance: the child runs its own RecoverySlotMachine. The parent sees
 *      only the child's final outcome as a single dispatch result, which
 *      consumes 1 parent allowance if the parent slot is open (charged at
 *      admission) and is recorded as a sub-failure / mints the parent slot if
 *      none is open.
 *  (e) Once allowance is 0, the only admissible dispatch is a final answer;
 *      any tool_call / delegate_task / reconciliation is blocked with
 *      blockedReason='exhausted' and no new slot is minted. (Recall remains
 *      admissible because it is a read of recorded state, not a dispatch:
 *      cost 0, no mutation.)
 *  (f) A dispatch blocked for exhaustion, for repeating a timed-out
 *      non-idempotent tool, or for exceeding the reconciliation bound consumes
 *      no allowance, because it was never admitted.
 *
 * Any transition the rule text cannot decide raises AmbiguousSpecError rather
 * than being guessed. Allowance is charged at admission, never at success, and
 * exactly once per admitted attributed dispatch (never fractional, never
 * double-charged).
 */

export const DEFAULT_INITIAL_ALLOWANCE = 2;
export const DEFAULT_MAX_RECONCILIATIONS_PER_SLOT = 2;

export class AmbiguousSpecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AmbiguousSpecError';
  }
}

export type SlotOutcome = 'unknown' | 'known_error' | 'timeout' | 'invalid_args';
export type ReportedOutcome = 'success' | SlotOutcome;

export interface RecoverySlotModel {
  callId: string;
  toolName: string;
  outcome: SlotOutcome;
  allowanceRemaining: number;
  subFailures: Array<{ callId: string; toolName: string; outcome: SlotOutcome }>;
  reconciliationsAttempted: number;
}

export type DispatchKind = 'tool_call' | 'delegate_task' | 'final_answer' | 'recall';

export interface DispatchRequest {
  kind: DispatchKind;
  callId: string;
  toolName?: string;
  idempotent?: boolean;
  /** True when this dispatch is a reconciliation attempt (idempotent tool after a non-idempotent timeout). */
  isReconciliation?: boolean;
  /** True when this dispatch is a delegate_task spawn whose execution runs in a child slot machine. */
  isChildDelegate?: boolean;
}

export type BlockedReason = 'exhausted' | 'repeat_timed_out_non_idempotent' | 'reconciliation_limit';

export interface AdmissionDecision {
  admitted: boolean;
  allowanceCost: 0 | 1;
  blockedReason?: BlockedReason;
  attributedToSlot: boolean;
}

export interface DispatchOutcomeReport {
  callId: string;
  toolName: string;
  outcome: ReportedOutcome;
  idempotent?: boolean;
  isReconciliation?: boolean;
  isRecall?: boolean;
  isChildDelegate?: boolean;
}

export interface RecoveryModelConfig {
  initialAllowance: number;
  maxReconciliationsPerSlot: number;
}

export interface RecoverySnapshot {
  slot: Readonly<RecoverySlotModel> | null;
  timedOutNonIdempotentTool: string | null;
}

export type DispatchClass =
  | 'final_answer'
  | 'recall'
  | 'reconciliation'
  | 'child_delegate'
  | 'blocked_exhausted'
  | 'blocked_repeat_timed_out_non_idempotent'
  | 'normal_dispatch';

export type OutcomeClass =
  | 'recall_outcome'
  | 'reconciliation_outcome'
  | 'fresh_failure'
  | 'unrelated_second_failure'
  | 'slot_resolving_success'
  | 'plain_success';

/** Pre-dispatch trigger classification (pure, no mutation). */
export function classifyDispatch(snapshot: RecoverySnapshot, req: DispatchRequest): DispatchClass {
  if (req.kind === 'final_answer') return 'final_answer';
  if (req.kind === 'recall') return 'recall';
  if (snapshot.slot !== null && snapshot.slot.allowanceRemaining === 0) return 'blocked_exhausted';
  if (
    req.kind === 'tool_call' &&
    req.idempotent !== true &&
    req.toolName !== undefined &&
    req.toolName === snapshot.timedOutNonIdempotentTool
  ) {
    return 'blocked_repeat_timed_out_non_idempotent';
  }
  if (req.isReconciliation === true) return 'reconciliation';
  if (req.isChildDelegate === true) return 'child_delegate';
  return 'normal_dispatch';
}

/** Post-outcome classification (pure, no mutation). */
export function classifyOutcomeReport(snapshot: RecoverySnapshot, rep: DispatchOutcomeReport): OutcomeClass {
  if (rep.isRecall === true) return 'recall_outcome';
  if (rep.isReconciliation === true) return 'reconciliation_outcome';
  if (snapshot.slot === null) {
    return rep.outcome === 'success' ? 'plain_success' : 'fresh_failure';
  }
  return rep.outcome === 'success' ? 'slot_resolving_success' : 'unrelated_second_failure';
}

export class RecoverySlotMachine {
  private slot: RecoverySlotModel | null = null;
  private timedOutTool: string | null = null;
  private admittedCallIds = new Set<string>();
  readonly stats = { admitted: 0, blocked: 0, charged: 0 };

  constructor(
    readonly config: RecoveryModelConfig = {
      initialAllowance: DEFAULT_INITIAL_ALLOWANCE,
      maxReconciliationsPerSlot: DEFAULT_MAX_RECONCILIATIONS_PER_SLOT,
    },
  ) {}

  getSlot(): Readonly<RecoverySlotModel> | null {
    if (this.slot === null) return null;
    return {
      ...this.slot,
      subFailures: this.slot.subFailures.map((f) => ({ ...f })),
    };
  }

  getTimedOutNonIdempotentTool(): string | null {
    return this.timedOutTool;
  }

  isExhausted(): boolean {
    return this.slot !== null && this.slot.allowanceRemaining === 0;
  }

  snapshot(): RecoverySnapshot {
    return {
      slot: this.getSlot(),
      timedOutNonIdempotentTool: this.timedOutTool,
    };
  }

  classify(req: DispatchRequest): DispatchClass {
    return classifyDispatch(this.snapshot(), req);
  }

  /**
   * Admission gate. Allowance is charged here (at admission), never at success.
   * Blocked dispatches never mutate state and never consume allowance (rule f).
   */
  admit(req: DispatchRequest): AdmissionDecision {
    if (req.kind === 'final_answer') {
      return { admitted: true, allowanceCost: 0, attributedToSlot: false };
    }

    if (req.kind === 'recall') {
      if (this.timedOutTool === null || req.toolName !== this.timedOutTool) {
        throw new AmbiguousSpecError(
          'recall is only specified for the recorded timed-out non-idempotent tool; recall of anything else is undecided',
        );
      }
      return { admitted: true, allowanceCost: 0, attributedToSlot: false };
    }

    // tool_call or delegate_task dispatch
    if (this.slot !== null && this.slot.allowanceRemaining === 0) {
      this.stats.blocked += 1;
      return { admitted: false, allowanceCost: 0, blockedReason: 'exhausted', attributedToSlot: false };
    }

    if (
      req.kind === 'tool_call' &&
      req.idempotent !== true &&
      req.toolName !== undefined &&
      req.toolName === this.timedOutTool
    ) {
      this.stats.blocked += 1;
      return {
        admitted: false,
        allowanceCost: 0,
        blockedReason: 'repeat_timed_out_non_idempotent',
        attributedToSlot: false,
      };
    }

    if (req.isReconciliation === true) {
      if (this.slot === null) {
        throw new AmbiguousSpecError('reconciliation with no open slot is undecided by the spec');
      }
      if (this.slot.outcome !== 'timeout') {
        throw new AmbiguousSpecError(
          'reconciliation is only specified after a timeout; reconciliation after ' +
            this.slot.outcome +
            ' is undecided',
        );
      }
      if (req.idempotent !== true) {
        throw new AmbiguousSpecError('reconciliation requires an idempotent tool; non-idempotent reconciliation is undecided');
      }
      if (this.slot.reconciliationsAttempted >= this.config.maxReconciliationsPerSlot) {
        this.stats.blocked += 1;
        return { admitted: false, allowanceCost: 0, blockedReason: 'reconciliation_limit', attributedToSlot: false };
      }
      this.slot.reconciliationsAttempted += 1;
    }

    this.admittedCallIds.add(req.callId);
    this.stats.admitted += 1;

    let cost: 0 | 1 = 0;
    if (this.slot !== null) {
      this.slot.allowanceRemaining -= 1;
      this.stats.charged += 1;
      cost = 1;
    }
    return { admitted: true, allowanceCost: cost, attributedToSlot: this.slot !== null };
  }

  /**
   * Report the outcome of an admitted dispatch. Exactly one report per
   * admission; a second report for the same call_id raises AmbiguousSpecError.
   */
  report(rep: DispatchOutcomeReport): void {
    if (!this.admittedCallIds.has(rep.callId)) {
      throw new AmbiguousSpecError(
        `outcome reported for unadmitted or already-reported dispatch ${rep.callId}`,
      );
    }
    this.admittedCallIds.delete(rep.callId);

    if (rep.isRecall === true) {
      if (rep.outcome !== 'unknown') {
        throw new AmbiguousSpecError(
          'recall returned a definitive outcome; whether that closes the slot is undecided',
        );
      }
      return; // rule (c): zero cost, no mutation, not reconciliation
    }

    if (rep.isReconciliation === true) {
      if (this.slot === null) {
        throw new AmbiguousSpecError('reconciliation outcome with no open slot is undecided');
      }
      if (rep.outcome !== 'success') {
        this.slot.subFailures.push({ callId: rep.callId, toolName: rep.toolName, outcome: rep.outcome });
        if (rep.outcome === 'timeout' && rep.idempotent !== true) {
          this.timedOutTool = rep.toolName;
        }
      }
      return; // rule (b): never closes the slot, success or failure
    }

    if (this.slot === null) {
      if (rep.outcome !== 'success') {
        this.slot = {
          callId: rep.callId,
          toolName: rep.toolName,
          outcome: rep.outcome,
          allowanceRemaining: this.config.initialAllowance,
          subFailures: [],
          reconciliationsAttempted: 0,
        };
        if (rep.outcome === 'timeout' && rep.idempotent !== true) {
          this.timedOutTool = rep.toolName;
        }
      }
      return;
    }

    // Slot open: every later dispatch is attributed to this slot (rule a).
    if (rep.outcome === 'success') {
      this.slot = null;
      this.timedOutTool = null;
    } else {
      this.slot.subFailures.push({ callId: rep.callId, toolName: rep.toolName, outcome: rep.outcome });
      if (rep.outcome === 'timeout' && rep.idempotent !== true) {
        this.timedOutTool = rep.toolName;
      }
    }
  }
}
