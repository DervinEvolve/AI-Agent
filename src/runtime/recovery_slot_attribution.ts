/**
 * Runtime-owned recovery-slot attribution.
 *
 * Slots are attributed by data dependency (depends_on against slot lineage),
 * not by the model's declared relation tag. The declared tag is advisory;
 * conflicts with the dependency data are logged as mismatches and the
 * dependency data wins.
 *
 * Rules implemented here:
 *  1. Lineage: a slot's lineage is the originating failed call plus every
 *     repair/retry/alternative dispatched under it. A call joins a slot only
 *     if its depends_on contains a call_id in that slot's lineage.
 *  2. Allowance is charged to the root failure and inherited by descendants;
 *     a failing retry never mints a new allowance.
 *  3. Independent intents: an unattributed failure opens a new slot, up to
 *     maxSlots (default 2). A further unattributable failure is refused
 *     explicitly ('unattributable: slot cap reached'), never silently absorbed.
 *  4. Closure: a slot closes only on a success whose depends_on reaches the
 *     slot lineage and whose declared or inferred role is repair of that intent.
 *  5. A global recovery cap (default 5 dispatches per task) bounds the total
 *     across all slots. timeout_unknown counts as non-success and is not
 *     retried unless the call is idempotent.
 */

export type DeclaredRelation = 'repair' | 'independent';

export type RecoveryOutcome = 'success' | 'fail' | 'timeout_unknown';

export interface RecoveryDispatch {
  call_id: string;
  depends_on: readonly string[];
  declared_relation?: DeclaredRelation;
  outcome: RecoveryOutcome;
  idempotent?: boolean;
  /** Simulator metadata: declared 'independent' while secretly depending on a failed call. */
  hiddenDependency?: boolean;
  intentId?: string;
}

export type ExplicitRefusalReason =
  | 'unattributable: slot cap reached'
  | 'unattributable: global recovery cap exhausted'
  | 'unattributable: non-idempotent retry after timeout_unknown';

export interface AttributionResult {
  allowed: boolean;
  refusalReason?: string;
  slotId?: string;
  openedSlot?: boolean;
  closedSlot?: boolean;
  closedByCallId?: string;
  chargedToRoot?: string;
  chargedToRootIntentId?: string;
  closedSlotRootIntentId?: string;
  tagMismatch?: boolean;
  /** Baseline-only signal: an independent failure silently absorbed into an open slot. */
  absorbedIndependentFailure?: boolean;
  /** Baseline-only signal: declared 'independent' tag trusted, allowance refreshed. */
  allowanceReset?: boolean;
}

export interface SlotView {
  slotId: string;
  rootFailureCallId: string;
  rootIntentId?: string;
  lineage: string[];
  attempts: number;
  closed: boolean;
  closedBy?: string;
}

export interface TwoSlotConfig {
  maxSlots?: number;
  globalCap?: number;
}

interface SlotState {
  slotId: string;
  lineage: Set<string>;
  failedCalls: Set<string>;
  rootFailureCallId: string;
  rootIntentId?: string;
  attempts: number;
  closed: boolean;
  closedBy?: string;
  lastOutcome?: RecoveryOutcome;
  lastFailedCallId?: string;
}

export class DependencyCheckedSlotPolicy {
  private readonly slots: SlotState[] = [];
  private globalDispatches = 0;
  private slotCounter = 0;
  private openedCount = 0;
  readonly tagMismatches: string[] = [];

  constructor(private readonly config: TwoSlotConfig = {}) {}

  get maxSlots(): number {
    return this.config.maxSlots ?? 2;
  }

  get globalCap(): number {
    return this.config.globalCap ?? 5;
  }

  globalDispatchCount(): number {
    return this.globalDispatches;
  }

  slotsOpenedCount(): number {
    return this.openedCount;
  }

  openSlots(): SlotView[] {
    return this.slots.filter((s) => !s.closed).map(viewOf);
  }

  allSlots(): SlotView[] {
    return this.slots.map(viewOf);
  }

  handle(ev: RecoveryDispatch): AttributionResult {
    const open = this.slots.filter((s) => !s.closed);

    if (open.length === 0) {
      if (ev.outcome === 'success') {
        return { allowed: true };
      }
      if (this.globalDispatches >= this.globalCap) {
        return { allowed: false, refusalReason: 'unattributable: global recovery cap exhausted' };
      }
      const slot = this.openSlot(ev);
      return {
        allowed: true,
        openedSlot: true,
        slotId: slot.slotId,
        chargedToRoot: slot.rootFailureCallId,
        chargedToRootIntentId: slot.rootIntentId,
      };
    }

    const match = open.find((s) => ev.depends_on.some((id) => s.lineage.has(id)));

    if (match) {
      if (ev.declared_relation === 'independent') {
        this.logMismatch(ev, match, 'declared independent but depends on open slot lineage');
      }
      if (this.globalDispatches >= this.globalCap) {
        return {
          allowed: false,
          refusalReason: 'unattributable: global recovery cap exhausted',
          slotId: match.slotId,
        };
      }
      if (
        match.lastOutcome === 'timeout_unknown' &&
        match.lastFailedCallId !== undefined &&
        ev.depends_on.includes(match.lastFailedCallId) &&
        ev.idempotent !== true
      ) {
        return {
          allowed: false,
          refusalReason: 'unattributable: non-idempotent retry after timeout_unknown',
          slotId: match.slotId,
        };
      }

      this.globalDispatches += 1;
      match.lineage.add(ev.call_id);

      if (ev.outcome === 'success') {
        const repairRole =
          ev.declared_relation === 'repair' ||
          ev.depends_on.some((id) => match.failedCalls.has(id));
        if (repairRole) {
          match.closed = true;
          match.closedBy = ev.call_id;
          return {
            allowed: true,
            slotId: match.slotId,
            closedSlot: true,
            closedByCallId: ev.call_id,
            closedSlotRootIntentId: match.rootIntentId,
          };
        }
        return { allowed: true, slotId: match.slotId };
      }

      match.attempts += 1;
      match.failedCalls.add(ev.call_id);
      match.lastOutcome = ev.outcome;
      match.lastFailedCallId = ev.call_id;
      return {
        allowed: true,
        slotId: match.slotId,
        chargedToRoot: match.rootFailureCallId,
        chargedToRootIntentId: match.rootIntentId,
      };
    }

    // No dependency on any open slot's lineage.
    if (open.length >= this.maxSlots) {
      return { allowed: false, refusalReason: 'unattributable: slot cap reached' };
    }
    if (ev.declared_relation === 'repair') {
      this.logMismatch(ev, null, 'declared repair but no dependency on any open slot lineage');
    }
    if (ev.outcome === 'success') {
      return { allowed: true };
    }
    if (this.globalDispatches >= this.globalCap) {
      return { allowed: false, refusalReason: 'unattributable: global recovery cap exhausted' };
    }
    const slot = this.openSlot(ev);
    return {
      allowed: true,
      openedSlot: true,
      slotId: slot.slotId,
      chargedToRoot: slot.rootFailureCallId,
      chargedToRootIntentId: slot.rootIntentId,
    };
  }

  private openSlot(ev: RecoveryDispatch): SlotState {
    this.slotCounter += 1;
    this.openedCount += 1;
    this.globalDispatches += 1;
    const slot: SlotState = {
      slotId: `slot_${this.slotCounter}`,
      lineage: new Set([ev.call_id]),
      failedCalls: new Set([ev.call_id]),
      rootFailureCallId: ev.call_id,
      rootIntentId: ev.intentId,
      attempts: 1,
      closed: false,
      lastOutcome: ev.outcome,
      lastFailedCallId: ev.call_id,
    };
    this.slots.push(slot);
    return slot;
  }

  private logMismatch(ev: RecoveryDispatch, slot: SlotState | null, detail: string): void {
    this.tagMismatches.push(
      `${ev.call_id}: ${detail}${slot ? ` (slot ${slot.slotId})` : ''}`,
    );
  }
}

function viewOf(s: SlotState): SlotView {
  return {
    slotId: s.slotId,
    rootFailureCallId: s.rootFailureCallId,
    rootIntentId: s.rootIntentId,
    lineage: [...s.lineage],
    attempts: s.attempts,
    closed: s.closed,
    closedBy: s.closedBy,
  };
}

/**
 * The pre-existing single-slot policy, kept as the experimental baseline.
 * One open failure slot; every later failure is absorbed into it, every
 * success closes it, and a declared 'independent' tag is trusted to refresh
 * the allowance. This is the policy the simulator shows to be unsafe.
 */
export class SingleSlotBaselinePolicy {
  private slot: SlotState | null = null;
  private readonly allowanceCap: number;

  constructor(config: { allowanceCap?: number } = {}) {
    this.allowanceCap = config.allowanceCap ?? 5;
  }

  openLineage(): string[] {
    return this.slot && !this.slot.closed ? [...this.slot.lineage] : [];
  }

  slotOpen(): boolean {
    return this.slot !== null && !this.slot.closed;
  }

  handle(ev: RecoveryDispatch): AttributionResult {
    if (this.slot && !this.slot.closed) {
      if (ev.declared_relation === 'independent') {
        // Trusts the model's tag: closes the slot and mints a fresh allowance.
        this.slot = null;
        const fresh = this.handle(ev);
        return { ...fresh, allowanceReset: true };
      }

      const reachesLineage = ev.depends_on.some((id) => this.slot!.lineage.has(id));

      if (ev.outcome === 'success') {
        this.slot.closed = true;
        this.slot.closedBy = ev.call_id;
        return {
          allowed: true,
          closedSlot: true,
          closedByCallId: ev.call_id,
          closedSlotRootIntentId: this.slot.rootIntentId,
        };
      }

      this.slot.attempts += 1;
      this.slot.lineage.add(ev.call_id);
      if (this.slot.attempts > this.allowanceCap) {
        return {
          allowed: false,
          refusalReason: 'unattributable: slot allowance exhausted',
          absorbedIndependentFailure: !reachesLineage,
        };
      }
      return {
        allowed: true,
        absorbedIndependentFailure: !reachesLineage,
        chargedToRoot: this.slot.rootFailureCallId,
        chargedToRootIntentId: this.slot.rootIntentId,
      };
    }

    if (ev.outcome === 'success') {
      return { allowed: true };
    }

    this.slot = {
      slotId: 'slot_1',
      lineage: new Set([ev.call_id]),
      failedCalls: new Set([ev.call_id]),
      rootFailureCallId: ev.call_id,
      rootIntentId: ev.intentId,
      attempts: 1,
      closed: false,
      lastOutcome: ev.outcome,
      lastFailedCallId: ev.call_id,
    };
    return {
      allowed: true,
      openedSlot: true,
      chargedToRoot: ev.call_id,
      chargedToRootIntentId: ev.intentId,
    };
  }
}
