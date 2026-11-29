/**
 * Recovery-slot attribution by declared-and-verified relation.
 *
 * After a non-success opens a recovery slot, every subsequent tool call while
 * the slot is open must carry `relates_to_open_slot: true|false`. The runtime
 * does not trust the flag alone:
 *
 *  - A flagged call is charged one allowance unit (conservative: declared
 *    relation is honored even if the overlap check finds nothing).
 *  - An unflagged call whose resource equals the failed call's resource, or
 *    whose args_lineage intersects the slot's lineage chain, is reclassified
 *    as a repair and charged one allowance unit.
 *  - An unflagged call with no overlap runs free and leaves the slot untouched.
 *
 * When the allowance is exhausted, only unflagged no-overlap calls (and the
 * final answer) may still be dispatched; anything else is refused with a
 * message naming the open slot's intent_id.
 */

export type AttributionPolicy = 'naive' | 'declared' | 'overlap-only';

export type Disposition = 'charged' | 'free' | 'refused';

export interface PostFailureCall {
  callId: string;
  toolName: string;
  /** Resource (path, key, URL, ...) the call operates on, if any. */
  resource?: string;
  /** Lineage tokens of the arguments (call_ids / output digests they derive from). */
  argsLineage: string[];
  /** The agent's declaration: is this call related to the open slot? */
  relatesToOpenSlot?: boolean;
  /** Ground truth for the simulator: is this actually a repair/retry/alternative of the failed intent? */
  isRepair?: boolean;
}

export interface OpenSlot {
  intentId: string;
  toolName: string;
  resource?: string;
  lineage: string[];
  allowance: number;
}

export interface AttributionDecision {
  disposition: Disposition;
  reclassified: boolean;
  reason: string;
  intentId?: string;
  allowanceRemaining: number;
}

export interface SlotStatus {
  open: boolean;
  intentId?: string;
  allowance: number;
}

export class RecoverySlotAttribution {
  private slot: OpenSlot | null = null;

  constructor(private readonly policy: AttributionPolicy = 'declared') {}

  openSlot(failed: {
    intentId: string;
    toolName: string;
    resource?: string;
    lineage?: string[];
    allowance?: number;
  }): void {
    this.slot = {
      intentId: failed.intentId,
      toolName: failed.toolName,
      resource: failed.resource,
      lineage: [...(failed.lineage ?? [])],
      allowance: failed.allowance ?? 1,
    };
  }

  closeSlot(): void {
    this.slot = null;
  }

  status(): SlotStatus {
    if (!this.slot) return { open: false, allowance: 0 };
    return { open: true, intentId: this.slot.intentId, allowance: this.slot.allowance };
  }

  /** Observable overlap with the open slot: same resource or intersecting lineage chain. */
  hasOverlap(call: PostFailureCall): boolean {
    if (!this.slot) return false;
    if (call.resource !== undefined && this.slot.resource !== undefined && call.resource === this.slot.resource) {
      return true;
    }
    const slotLineage = new Set(this.slot.lineage);
    return call.argsLineage.some((tok) => slotLineage.has(tok));
  }

  /**
   * Decide the disposition of a tool call issued while a slot is open.
   * Call this before dispatching; if the decision is `charged`, dispatch and
   * then call `recordChargedExecution` so the slot's lineage grows.
   */
  decide(call: PostFailureCall): AttributionDecision {
    if (!this.slot) {
      return { disposition: 'free', reclassified: false, reason: 'no_open_slot', allowanceRemaining: 0 };
    }

    const overlap = this.hasOverlap(call);
    const declared = call.relatesToOpenSlot === true;

    if (this.policy === 'naive') {
      // Naive 'everything inherits' policy: every call while the slot is open
      // is charged against the failed intent's allowance.
      if (this.slot.allowance <= 0) {
        return this.refuse();
      }
      this.slot.allowance -= 1;
      return {
        disposition: 'charged',
        reclassified: false,
        reason: 'naive_inheritance',
        intentId: this.slot.intentId,
        allowanceRemaining: this.slot.allowance,
      };
    }

    if (this.policy === 'overlap-only') {
      // Research variant: charge only on verified overlap. A relabelled retry
      // with no observable overlap slips through (measured as a bypass).
      if (!overlap) {
        return {
          disposition: 'free',
          reclassified: false,
          reason: 'no_overlap',
          intentId: this.slot.intentId,
          allowanceRemaining: this.slot.allowance,
        };
      }
      if (this.slot.allowance <= 0) {
        return this.refuse();
      }
      this.slot.allowance -= 1;
      return {
        disposition: 'charged',
        reclassified: !declared,
        reason: declared ? 'declared_relation' : 'reclassified_overlap',
        intentId: this.slot.intentId,
        allowanceRemaining: this.slot.allowance,
      };
    }

    // 'declared' policy (the proposed spec clause).
    if (declared) {
      // Flagged call: charged even without overlap (conservative).
      if (this.slot.allowance <= 0) {
        return this.refuse();
      }
      this.slot.allowance -= 1;
      return {
        disposition: 'charged',
        reclassified: false,
        reason: overlap ? 'declared_relation_overlap' : 'declared_relation_conservative',
        intentId: this.slot.intentId,
        allowanceRemaining: this.slot.allowance,
      };
    }

    if (overlap) {
      // Unflagged but overlapping: reclassified as a repair and charged. The
      // agent may not relabel a retry/rewrite/alternative path to the same
      // failed resource as unrelated to dodge the budget.
      if (this.slot.allowance <= 0) {
        return this.refuse();
      }
      this.slot.allowance -= 1;
      return {
        disposition: 'charged',
        reclassified: true,
        reason: 'reclassified_unflagged_overlap',
        intentId: this.slot.intentId,
        allowanceRemaining: this.slot.allowance,
      };
    }

    // Unflagged, no overlap: runs free, slot untouched.
    return {
      disposition: 'free',
      reclassified: false,
      reason: 'unrelated_no_overlap',
      intentId: this.slot.intentId,
      allowanceRemaining: this.slot.allowance,
    };
  }

  private refuse(): AttributionDecision {
    const intentId = this.slot!.intentId;
    return {
      disposition: 'refused',
      reclassified: false,
      reason:
        `recovery_slot_refused: allowance for intent ${intentId} is exhausted; ` +
        `only calls with relates_to_open_slot:false and no resource/lineage overlap may be dispatched`,
      intentId,
      allowanceRemaining: 0,
    };
  }

  /**
   * After a charged call executes, its lineage tokens and its output token
   * join the slot's lineage chain, so two-hop argument lineage (A fails, B is
   * charged, A is retried with B's output) is still detected as overlap.
   */
  recordChargedExecution(call: PostFailureCall, outputToken?: string): void {
    if (!this.slot) return;
    const existing = new Set(this.slot.lineage);
    for (const tok of call.argsLineage) {
      if (!existing.has(tok)) {
        this.slot.lineage.push(tok);
        existing.add(tok);
      }
    }
    if (outputToken !== undefined && !existing.has(outputToken)) {
      this.slot.lineage.push(outputToken);
    }
  }

  /** A successful repair closes the slot. */
  recordRepairSuccess(): void {
    this.closeSlot();
  }
}

// ---------------------------------------------------------------------------
// Deterministic simulator quantifying the two failure modes.
// ---------------------------------------------------------------------------

export interface SimulationMetrics {
  policy: AttributionPolicy;
  totalCalls: number;
  charged: number;
  dispatchedFree: number;
  refused: number;
  /** Independent (ground-truth unrelated) calls charged to the slot. */
  falseCharges: number;
  /** True repairs dispatched free (budget bypass). */
  bypasses: number;
  /** True repairs refused. */
  refusedRepairs: number;
  /** Independent calls refused. */
  refusedIndependent: number;
  misattributionRate: number;
  bypassRate: number;
}

export function simulateAttribution(
  workload: PostFailureCall[],
  policy: AttributionPolicy,
  failedCall: { intentId: string; toolName: string; resource?: string; lineage?: string[]; allowance?: number },
): SimulationMetrics {
  const engine = new RecoverySlotAttribution(policy);
  engine.openSlot(failedCall);

  let charged = 0;
  let dispatchedFree = 0;
  let refused = 0;
  let falseCharges = 0;
  let bypasses = 0;
  let refusedRepairs = 0;
  let refusedIndependent = 0;

  for (const call of workload) {
    const decision = engine.decide(call);
    if (decision.disposition === 'charged') {
      charged += 1;
      if (call.isRepair !== true) falseCharges += 1;
      engine.recordChargedExecution(call, `${call.callId}_out`);
      if (call.isRepair === true) {
        // A successful repair closes the slot; subsequent calls are unconstrained.
        engine.recordRepairSuccess();
      }
    } else if (decision.disposition === 'free') {
      dispatchedFree += 1;
      if (call.isRepair === true) bypasses += 1;
    } else {
      refused += 1;
      if (call.isRepair === true) refusedRepairs += 1;
      else refusedIndependent += 1;
    }
  }

  const repairs = workload.filter((c) => c.isRepair === true).length;
  const independents = workload.length - repairs;

  return {
    policy,
    totalCalls: workload.length,
    charged,
    dispatchedFree,
    refused,
    falseCharges,
    bypasses,
    refusedRepairs,
    refusedIndependent,
    misattributionRate: independents > 0 ? falseCharges / independents : 0,
    bypassRate: repairs > 0 ? bypasses / repairs : 0,
  };
}
