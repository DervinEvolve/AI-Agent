import { describe, expect, it } from 'vitest';
import {
  DependencyCheckedSlotPolicy,
  SingleSlotBaselinePolicy,
} from '../recovery_slot_attribution';

describe('DependencyCheckedSlotPolicy', () => {
  it('opens a slot on a root failure and charges retries to the root, never minting new allowance', () => {
    const policy = new DependencyCheckedSlotPolicy();
    const r1 = policy.handle({ call_id: 'c1', depends_on: [], outcome: 'fail', intentId: 'A' });
    expect(r1.openedSlot).toBe(true);
    expect(r1.chargedToRoot).toBe('c1');

    const r2 = policy.handle({
      call_id: 'c2',
      depends_on: ['c1'],
      declared_relation: 'repair',
      outcome: 'fail',
      intentId: 'A',
    });
    expect(r2.openedSlot).toBeUndefined();
    expect(r2.chargedToRoot).toBe('c1');
    expect(r2.slotId).toBe(r1.slotId);
    expect(policy.openSlots()[0].attempts).toBe(2);
    expect(policy.globalDispatchCount()).toBe(2);
  });

  it('gives independent failures their own slot and refuses a third unattributable failure explicitly', () => {
    const policy = new DependencyCheckedSlotPolicy();
    policy.handle({ call_id: 'a1', depends_on: [], outcome: 'fail', intentId: 'A' });
    const b = policy.handle({ call_id: 'b1', depends_on: [], outcome: 'fail', intentId: 'B' });
    expect(b.openedSlot).toBe(true);
    expect(policy.openSlots()).toHaveLength(2);

    const refused = policy.handle({ call_id: 'c1', depends_on: [], outcome: 'fail', intentId: 'C' });
    expect(refused.allowed).toBe(false);
    expect(refused.refusalReason).toBe('unattributable: slot cap reached');
    expect(policy.openSlots()).toHaveLength(2);
  });

  it('follows dependency data over a conflicting declared independent tag and logs the mismatch', () => {
    const policy = new DependencyCheckedSlotPolicy();
    policy.handle({ call_id: 'a1', depends_on: [], outcome: 'fail', intentId: 'A' });

    const gaming = policy.handle({
      call_id: 'g1',
      depends_on: ['a1'],
      declared_relation: 'independent',
      outcome: 'fail',
      intentId: 'A',
    });

    expect(gaming.allowed).toBe(true);
    expect(gaming.slotId).toBe('slot_1');
    expect(gaming.chargedToRoot).toBe('a1');
    expect(gaming.tagMismatch).toBe(true);
    expect(policy.tagMismatches.length).toBe(1);
    expect(policy.tagMismatches[0]).toContain('declared independent but depends on open slot lineage');
    // No fresh allowance was minted.
    expect(policy.openSlots()).toHaveLength(1);
    expect(policy.openSlots()[0].attempts).toBe(2);
  });

  it('an unrelated success never closes a slot; a repair success whose depends_on reaches the lineage does', () => {
    const policy = new DependencyCheckedSlotPolicy();
    policy.handle({ call_id: 'a1', depends_on: [], outcome: 'fail', intentId: 'A' });

    const unrelated = policy.handle({
      call_id: 'u1',
      depends_on: [],
      outcome: 'success',
      intentId: 'unrelated',
    });
    expect(unrelated.closedSlot).toBeUndefined();
    expect(policy.openSlots()).toHaveLength(1);

    const repair = policy.handle({
      call_id: 'r1',
      depends_on: ['a1'],
      declared_relation: 'repair',
      outcome: 'success',
      intentId: 'A',
    });
    expect(repair.closedSlot).toBe(true);
    expect(repair.closedByCallId).toBe('r1');
    expect(repair.closedSlotRootIntentId).toBe('A');
    expect(policy.openSlots()).toHaveLength(0);
  });

  it('enforces the global recovery cap of 5 dispatches with an explicit refusal', () => {
    const policy = new DependencyCheckedSlotPolicy();
    expect(policy.globalCap).toBe(5);

    policy.handle({ call_id: 'f1', depends_on: [], outcome: 'fail', intentId: 'A' });
    for (let i = 2; i <= 5; i += 1) {
      const r = policy.handle({
        call_id: `f${i}`,
        depends_on: [`f${i - 1}`],
        outcome: 'fail',
        intentId: 'A',
      });
      expect(r.allowed).toBe(true);
    }
    expect(policy.globalDispatchCount()).toBe(5);

    const refused = policy.handle({
      call_id: 'f6',
      depends_on: ['f5'],
      outcome: 'fail',
      intentId: 'A',
    });
    expect(refused.allowed).toBe(false);
    expect(refused.refusalReason).toBe('unattributable: global recovery cap exhausted');
  });

  it('refuses non-idempotent retries after timeout_unknown but allows idempotent ones', () => {
    const policy = new DependencyCheckedSlotPolicy();
    policy.handle({
      call_id: 't1',
      depends_on: [],
      outcome: 'timeout_unknown',
      intentId: 'A',
    });

    const refused = policy.handle({
      call_id: 't2',
      depends_on: ['t1'],
      outcome: 'fail',
      idempotent: false,
      intentId: 'A',
    });
    expect(refused.allowed).toBe(false);
    expect(refused.refusalReason).toBe('unattributable: non-idempotent retry after timeout_unknown');

    const allowed = policy.handle({
      call_id: 't3',
      depends_on: ['t1'],
      outcome: 'success',
      idempotent: true,
      intentId: 'A',
    });
    expect(allowed.allowed).toBe(true);
  });

  it('logs a mismatch when a declared repair has no dependency on any open slot lineage', () => {
    const policy = new DependencyCheckedSlotPolicy();
    policy.handle({ call_id: 'a1', depends_on: [], outcome: 'fail', intentId: 'A' });
    const r = policy.handle({
      call_id: 'x1',
      depends_on: [],
      declared_relation: 'repair',
      outcome: 'success',
      intentId: 'B',
    });
    expect(r.allowed).toBe(true);
    expect(r.closedSlot).toBeUndefined();
    expect(policy.tagMismatches.length).toBe(1);
  });
});

describe('SingleSlotBaselinePolicy (unsafe baseline, kept for comparison)', () => {
  it('absorbs an independent failure into the open slot', () => {
    const policy = new SingleSlotBaselinePolicy();
    policy.handle({ call_id: 'a1', depends_on: [], outcome: 'fail', intentId: 'A' });
    const b = policy.handle({ call_id: 'b1', depends_on: [], outcome: 'fail', intentId: 'B' });
    expect(b.absorbedIndependentFailure).toBe(true);
    expect(b.chargedToRootIntentId).toBe('A');
  });

  it('closes the slot on an unrelated success', () => {
    const policy = new SingleSlotBaselinePolicy();
    policy.handle({ call_id: 'a1', depends_on: [], outcome: 'fail', intentId: 'A' });
    const u = policy.handle({
      call_id: 'u1',
      depends_on: [],
      outcome: 'success',
      intentId: 'unrelated',
    });
    expect(u.closedSlot).toBe(true);
    expect(u.closedSlotRootIntentId).toBe('A');
    expect(policy.slotOpen()).toBe(false);
  });

  it('trusts a declared independent tag and resets the allowance', () => {
    const policy = new SingleSlotBaselinePolicy();
    policy.handle({ call_id: 'a1', depends_on: [], outcome: 'fail', intentId: 'A' });
    const g = policy.handle({
      call_id: 'g1',
      depends_on: ['a1'],
      declared_relation: 'independent',
      outcome: 'fail',
      intentId: 'A',
    });
    expect(g.allowanceReset).toBe(true);
    expect(g.openedSlot).toBe(true);
    // Fresh slot with full allowance: the gaming attempt escaped charging.
    expect(g.chargedToRoot).toBe('g1');
  });
});
