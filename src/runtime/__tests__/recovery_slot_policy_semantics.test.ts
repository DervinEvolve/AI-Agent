import { describe, expect, it } from 'vitest';
import { DependencyCheckedSlotPolicy } from '../recovery_slot_attribution';

const rootFail = (call_id: string, intentId: string) => ({
  call_id,
  depends_on: [] as string[],
  outcome: 'fail' as const,
  intentId,
});

describe('DependencyCheckedSlotPolicy closure semantics', () => {
  it('closes a slot on a success that depends on its lineage, and keeps it closed for later calls', () => {
    const policy = new DependencyCheckedSlotPolicy();
    policy.handle(rootFail('c1', 'A'));
    expect(policy.openSlots()).toHaveLength(1);

    const repair = policy.handle({
      call_id: 'c2',
      depends_on: ['c1'],
      declared_relation: 'repair',
      outcome: 'success',
      intentId: 'A',
    });
    expect(repair.allowed).toBe(true);
    expect(policy.openSlots()).toHaveLength(0);

    // After closure, a later dependent call no longer joins the closed slot.
    const after = policy.handle({
      call_id: 'c3',
      depends_on: ['c2'],
      outcome: 'fail',
      intentId: 'A',
    });
    expect(after.slotId).toBeUndefined();
  });

  it('never closes a slot on a success from an unrelated intent', () => {
    const policy = new DependencyCheckedSlotPolicy();
    policy.handle(rootFail('a1', 'A'));

    const unrelated = policy.handle({
      call_id: 's1',
      depends_on: [],
      outcome: 'success',
      intentId: 'B',
    });
    expect(unrelated.allowed).toBe(true);
    // The slot for intent A must still be open.
    expect(policy.openSlots()).toHaveLength(1);
    expect(policy.openSlots()[0].attempts).toBe(1);
  });

  it('a success on a different open slot does not close the other slot', () => {
    const policy = new DependencyCheckedSlotPolicy();
    policy.handle(rootFail('a1', 'A'));
    policy.handle(rootFail('b1', 'B'));
    expect(policy.openSlots()).toHaveLength(2);

    policy.handle({
      call_id: 'b2',
      depends_on: ['b1'],
      declared_relation: 'repair',
      outcome: 'success',
      intentId: 'B',
    });
    const open = policy.openSlots();
    expect(open).toHaveLength(1);
    // The surviving slot is intent A's, charged to its root failure.
    expect(open[0].attempts).toBe(1);
  });
});

describe('DependencyCheckedSlotPolicy global recovery cap', () => {
  it('refuses the sixth dispatch with an explicit global-cap refusal', () => {
    const policy = new DependencyCheckedSlotPolicy();
    // Root failure + four dependent retries = 5 dispatches (the global cap).
    policy.handle(rootFail('c1', 'A'));
    for (let i = 2; i <= 5; i += 1) {
      const r = policy.handle({
        call_id: `c${i}`,
        depends_on: [`c${i - 1}`],
        declared_relation: 'repair',
        outcome: 'fail',
        intentId: 'A',
      });
      expect(r.allowed).toBe(true);
    }
    expect(policy.globalDispatchCount()).toBe(5);

    const refused = policy.handle({
      call_id: 'c6',
      depends_on: ['c5'],
      declared_relation: 'repair',
      outcome: 'fail',
      intentId: 'A',
    });
    expect(refused.allowed).toBe(false);
    expect(refused.refusalReason).toBe('unattributable: global recovery cap exhausted');
    expect(policy.globalDispatchCount()).toBe(5);
    expect(policy.openSlots()).toHaveLength(1);
  });
});

describe('DependencyCheckedSlotPolicy timeout_unknown handling', () => {
  it('counts timeout_unknown as non-success and refuses a non-idempotent retry of it', () => {
    const policy = new DependencyCheckedSlotPolicy();
    policy.handle(rootFail('c1', 'A'));

    const timedOut = policy.handle({
      call_id: 'c2',
      depends_on: ['c1'],
      declared_relation: 'repair',
      outcome: 'timeout_unknown',
      idempotent: false,
      intentId: 'A',
    });
    expect(timedOut.allowed).toBe(true);
    // Non-success: the slot stays open.
    expect(policy.openSlots()).toHaveLength(1);

    const retry = policy.handle({
      call_id: 'c3',
      depends_on: ['c2'],
      declared_relation: 'repair',
      outcome: 'fail',
      idempotent: false,
      intentId: 'A',
    });
    expect(retry.allowed).toBe(false);
    expect(retry.refusalReason).toBe(
      'unattributable: non-idempotent retry after timeout_unknown',
    );
  });

  it('allows an idempotent retry after timeout_unknown', () => {
    const policy = new DependencyCheckedSlotPolicy();
    policy.handle(rootFail('c1', 'A'));

    policy.handle({
      call_id: 'c2',
      depends_on: ['c1'],
      declared_relation: 'repair',
      outcome: 'timeout_unknown',
      idempotent: true,
      intentId: 'A',
    });

    const retry = policy.handle({
      call_id: 'c3',
      depends_on: ['c2'],
      declared_relation: 'repair',
      outcome: 'fail',
      idempotent: true,
      intentId: 'A',
    });
    expect(retry.allowed).toBe(true);
    expect(retry.chargedToRoot).toBe('c1');
    expect(policy.openSlots()[0].attempts).toBe(3);
  });
});

describe('DependencyCheckedSlotPolicy lineage attribution', () => {
  it('joins a slot via any ancestor in the lineage, not just the root', () => {
    const policy = new DependencyCheckedSlotPolicy();
    const r1 = policy.handle(rootFail('c1', 'A'));
    policy.handle({
      call_id: 'c2',
      depends_on: ['c1'],
      outcome: 'fail',
      intentId: 'A',
    });
    // c3 depends on c2 (a descendant), not the root c1.
    const r3 = policy.handle({
      call_id: 'c3',
      depends_on: ['c2'],
      outcome: 'fail',
      intentId: 'A',
    });
    expect(r3.slotId).toBe(r1.slotId);
    expect(r3.chargedToRoot).toBe('c1');
    expect(policy.openSlots()[0].attempts).toBe(3);
  });

  it('charges a tag-gaming call (declared independent, secretly dependent) to the slot it depends on', () => {
    const policy = new DependencyCheckedSlotPolicy();
    policy.handle(rootFail('a1', 'A'));

    const gaming = policy.handle({
      call_id: 'g1',
      depends_on: ['a1'],
      declared_relation: 'independent',
      outcome: 'fail',
      hiddenDependency: true,
      intentId: 'A',
    });
    // Dependency data wins: charged to A's root, no new slot opened.
    expect(gaming.openedSlot).toBeUndefined();
    expect(gaming.chargedToRoot).toBe('a1');
    expect(policy.openSlots()).toHaveLength(1);
    expect(policy.openSlots()[0].attempts).toBe(2);
  });
});
