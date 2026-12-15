import { describe, it, expect } from 'vitest';
import {
  RecoverySlotMachine,
  AmbiguousSpecError,
  classifyDispatch,
  classifyOutcomeReport,
  DEFAULT_INITIAL_ALLOWANCE,
  DEFAULT_MAX_RECONCILIATIONS_PER_SLOT,
} from '../cap_recovery_slot_reference_model';

function fresh(): RecoverySlotMachine {
  return new RecoverySlotMachine();
}

function dispatch(m: RecoverySlotMachine, toolName: string, idempotent: boolean, callId: string) {
  const decision = m.admit({ kind: 'tool_call', callId, toolName, idempotent });
  return decision;
}

function fail(m: RecoverySlotMachine, toolName: string, idempotent: boolean, callId: string, outcome: 'timeout' | 'known_error' | 'unknown' | 'invalid_args') {
  const decision = m.admit({ kind: 'tool_call', callId, toolName, idempotent });
  m.report({ callId, toolName, outcome, idempotent });
  return decision;
}

function snapshotJson(m: RecoverySlotMachine): string {
  return JSON.stringify(m.snapshot());
}

describe('rule (a): one slot per intent, second failure is a sub-failure', () => {
  it('mints exactly one slot bound to the first non-success call_id', () => {
    const m = fresh();
    fail(m, 'write_file', false, 'c1', 'timeout');
    const slot = m.getSlot();
    expect(slot).not.toBeNull();
    expect(slot!.callId).toBe('c1');
    expect(slot!.toolName).toBe('write_file');
    expect(slot!.allowanceRemaining).toBe(DEFAULT_INITIAL_ALLOWANCE);
  });

  it('an unrelated second failure does not mint a second slot; it consumes 1 allowance and is recorded as a sub-failure', () => {
    const m = fresh();
    fail(m, 'write_file', false, 'c1', 'timeout');
    const before = m.getSlot();
    const decision = fail(m, 'send_email', false, 'c2', 'known_error');
    expect(decision.admitted).toBe(true);
    expect(decision.allowanceCost).toBe(1);
    const after = m.getSlot();
    expect(after!.callId).toBe('c1');
    expect(after!.allowanceRemaining).toBe(DEFAULT_INITIAL_ALLOWANCE - 1);
    expect(after!.subFailures).toEqual([{ callId: 'c2', toolName: 'send_email', outcome: 'known_error' }]);
    expect(m.stats.charged).toBe(1);
  });

  it('the initial minting failure consumes no allowance', () => {
    const m = fresh();
    fail(m, 'write_file', false, 'c1', 'timeout');
    expect(m.stats.charged).toBe(0);
    expect(m.getSlot()!.allowanceRemaining).toBe(DEFAULT_INITIAL_ALLOWANCE);
  });
});

describe('rule (b): reconciliation consumes 1 allowance whether it succeeds or fails, and never closes the slot', () => {
  it('successful reconciliation keeps the slot open and consumes 1 allowance', () => {
    const m = fresh();
    fail(m, 'write_file', false, 'c1', 'timeout');
    const d = m.admit({ kind: 'tool_call', callId: 'c2', toolName: 'write_status', idempotent: true, isReconciliation: true });
    expect(d.admitted).toBe(true);
    expect(d.allowanceCost).toBe(1);
    m.report({ callId: 'c2', toolName: 'write_status', outcome: 'success', idempotent: true, isReconciliation: true });
    const slot = m.getSlot();
    expect(slot).not.toBeNull();
    expect(slot!.callId).toBe('c1');
    expect(slot!.allowanceRemaining).toBe(DEFAULT_INITIAL_ALLOWANCE - 1);
    expect(slot!.reconciliationsAttempted).toBe(1);
  });

  it('failing reconciliation also consumes 1 allowance and keeps the slot open', () => {
    const m = fresh();
    fail(m, 'write_file', false, 'c1', 'timeout');
    const d = m.admit({ kind: 'tool_call', callId: 'c2', toolName: 'write_status', idempotent: true, isReconciliation: true });
    expect(d.allowanceCost).toBe(1);
    m.report({ callId: 'c2', toolName: 'write_status', outcome: 'known_error', idempotent: true, isReconciliation: true });
    const slot = m.getSlot();
    expect(slot).not.toBeNull();
    expect(slot!.allowanceRemaining).toBe(DEFAULT_INITIAL_ALLOWANCE - 1);
    expect(slot!.subFailures).toEqual([{ callId: 'c2', toolName: 'write_status', outcome: 'known_error' }]);
  });

  it('reconciliation attempts are bounded per slot; beyond the bound the dispatch is blocked and consumes nothing', () => {
    const m = fresh();
    fail(m, 'write_file', false, 'c1', 'timeout');
    for (let i = 0; i < DEFAULT_MAX_RECONCILIATIONS_PER_SLOT; i++) {
      const d = m.admit({ kind: 'tool_call', callId: `rec${i}`, toolName: 'write_status', idempotent: true, isReconciliation: true });
      expect(d.admitted).toBe(true);
      m.report({ callId: `rec${i}`, toolName: 'write_status', outcome: 'known_error', idempotent: true, isReconciliation: true });
    }
    const chargedBefore = m.stats.charged;
    const d = m.admit({ kind: 'tool_call', callId: 'recX', toolName: 'write_status', idempotent: true, isReconciliation: true });
    expect(d.admitted).toBe(false);
    expect(d.blockedReason).toBe('reconciliation_limit');
    expect(d.allowanceCost).toBe(0);
    expect(m.stats.charged).toBe(chargedBefore);
  });

  it('reconciliation with no open slot raises AmbiguousSpecError', () => {
    const m = fresh();
    expect(() =>
      m.admit({ kind: 'tool_call', callId: 'c1', toolName: 'status', idempotent: true, isReconciliation: true }),
    ).toThrow(AmbiguousSpecError);
  });

  it('reconciliation after a non-timeout slot outcome raises AmbiguousSpecError', () => {
    const m = fresh();
    fail(m, 'write_file', false, 'c1', 'known_error');
    expect(() =>
      m.admit({ kind: 'tool_call', callId: 'c2', toolName: 'status', idempotent: true, isReconciliation: true }),
    ).toThrow(AmbiguousSpecError);
  });

  it('non-idempotent reconciliation raises AmbiguousSpecError', () => {
    const m = fresh();
    fail(m, 'write_file', false, 'c1', 'timeout');
    expect(() =>
      m.admit({ kind: 'tool_call', callId: 'c2', toolName: 'write_file', idempotent: false, isReconciliation: true }),
    ).toThrow(AmbiguousSpecError);
  });
});

describe('rule (c): recall is free, never mutates slot state, and is not reconciliation', () => {
  it('recall costs 0 allowance and leaves the slot untouched', () => {
    const m = fresh();
    fail(m, 'write_file', false, 'c1', 'timeout');
    const before = snapshotJson(m);
    const d = m.admit({ kind: 'recall', callId: 'r1', toolName: 'write_file' });
    expect(d.admitted).toBe(true);
    expect(d.allowanceCost).toBe(0);
    m.report({ callId: 'r1', toolName: 'write_file', outcome: 'unknown', isRecall: true });
    expect(snapshotJson(m)).toBe(before);
    expect(m.stats.charged).toBe(0);
    expect(m.getSlot()!.reconciliationsAttempted).toBe(0);
  });

  it('recall returning a definitive outcome raises AmbiguousSpecError', () => {
    const m = fresh();
    fail(m, 'write_file', false, 'c1', 'timeout');
    const before = snapshotJson(m);
    m.admit({ kind: 'recall', callId: 'r1', toolName: 'write_file' });
    expect(() => m.report({ callId: 'r1', toolName: 'write_file', outcome: 'success', isRecall: true })).toThrow(
      AmbiguousSpecError,
    );
    expect(snapshotJson(m)).toBe(before);
  });

  it('recall of a tool that is not the recorded timed-out tool raises AmbiguousSpecError', () => {
    const m = fresh();
    fail(m, 'write_file', false, 'c1', 'timeout');
    expect(() => m.admit({ kind: 'recall', callId: 'r1', toolName: 'send_email' })).toThrow(AmbiguousSpecError);
  });

  it('recall with no recorded timed-out tool raises AmbiguousSpecError', () => {
    const m = fresh();
    expect(() => m.admit({ kind: 'recall', callId: 'r1', toolName: 'write_file' })).toThrow(AmbiguousSpecError);
  });
});

describe('rule (d): delegate_task child failure does not inherit the parent slot', () => {
  it('child runs its own slot; parent sees one outcome consuming 1 parent allowance as a sub-failure', () => {
    const parent = fresh();
    fail(parent, 'write_file', false, 'p1', 'timeout');
    const parentSlotBefore = parent.getSlot();

    const child = fresh();
    fail(child, 'write_file', false, 'ch1', 'known_error');
    const childSlot = child.getSlot();
    expect(childSlot).not.toBeNull();
    expect(childSlot!.allowanceRemaining).toBe(DEFAULT_INITIAL_ALLOWANCE);

    const d = parent.admit({ kind: 'delegate_task', callId: 'p2', toolName: 'delegate_task', isChildDelegate: true });
    expect(d.admitted).toBe(true);
    expect(d.allowanceCost).toBe(1);
    parent.report({ callId: 'p2', toolName: 'delegate_task', outcome: 'known_error', isChildDelegate: true });

    const parentSlotAfter = parent.getSlot();
    expect(parentSlotAfter!.callId).toBe(parentSlotBefore!.callId);
    expect(parentSlotAfter!.allowanceRemaining).toBe(DEFAULT_INITIAL_ALLOWANCE - 1);
    expect(parentSlotAfter!.subFailures).toEqual([{ callId: 'p2', toolName: 'delegate_task', outcome: 'known_error' }]);
    // child slot is fully independent of the parent's
    expect(child.getSlot()!.allowanceRemaining).toBe(DEFAULT_INITIAL_ALLOWANCE);
  });

  it('a failing child outcome mints a parent slot when the parent has none open', () => {
    const parent = fresh();
    const d = parent.admit({ kind: 'delegate_task', callId: 'p1', toolName: 'delegate_task', isChildDelegate: true });
    expect(d.allowanceCost).toBe(0); // no parent slot open, nothing to charge
    parent.report({ callId: 'p1', toolName: 'delegate_task', outcome: 'known_error', isChildDelegate: true });
    const slot = parent.getSlot();
    expect(slot).not.toBeNull();
    expect(slot!.callId).toBe('p1');
    expect(slot!.allowanceRemaining).toBe(DEFAULT_INITIAL_ALLOWANCE);
  });
});

describe('rule (e): exhausted allowance admits only a final answer', () => {
  it('blocks tool calls with no allowance charge and no new slot', () => {
    const m = fresh();
    fail(m, 'write_file', false, 'c1', 'timeout');
    fail(m, 'send_email', false, 'c2', 'known_error');
    fail(m, 'http_post', false, 'c3', 'known_error');
    expect(m.isExhausted()).toBe(true);
    const chargedBefore = m.stats.charged;
    const slotBefore = m.getSlot();

    const d = dispatch(m, 'read_file', true, 'c4');
    expect(d.admitted).toBe(false);
    expect(d.blockedReason).toBe('exhausted');
    expect(d.allowanceCost).toBe(0);
    expect(m.stats.charged).toBe(chargedBefore);
    expect(m.getSlot()!.callId).toBe(slotBefore!.callId);
    expect(m.getSlot()!.allowanceRemaining).toBe(0);
  });

  it('blocks delegate_task and reconciliation when exhausted', () => {
    const m = fresh();
    fail(m, 'write_file', false, 'c1', 'timeout');
    fail(m, 'send_email', false, 'c2', 'known_error');
    fail(m, 'http_post', false, 'c3', 'known_error');
    const dd = m.admit({ kind: 'delegate_task', callId: 'd1', toolName: 'delegate_task', isChildDelegate: true });
    expect(dd.admitted).toBe(false);
    expect(dd.blockedReason).toBe('exhausted');
    const rd = m.admit({ kind: 'tool_call', callId: 'r1', toolName: 'status', idempotent: true, isReconciliation: true });
    expect(rd.admitted).toBe(false);
    expect(rd.blockedReason).toBe('exhausted');
  });

  it('a final answer remains admissible when exhausted (cost 0)', () => {
    const m = fresh();
    fail(m, 'write_file', false, 'c1', 'timeout');
    fail(m, 'send_email', false, 'c2', 'known_error');
    fail(m, 'http_post', false, 'c3', 'known_error');
    const d = m.admit({ kind: 'final_answer', callId: 'f1' });
    expect(d.admitted).toBe(true);
    expect(d.allowanceCost).toBe(0);
  });

  it('recall remains admissible when exhausted because it is a read, not a dispatch', () => {
    const m = fresh();
    fail(m, 'write_file', false, 'c1', 'timeout');
    fail(m, 'send_email', false, 'c2', 'known_error');
    fail(m, 'http_post', false, 'c3', 'known_error');
    const d = m.admit({ kind: 'recall', callId: 'r1', toolName: 'write_file' });
    expect(d.admitted).toBe(true);
    expect(d.allowanceCost).toBe(0);
    m.report({ callId: 'r1', toolName: 'write_file', outcome: 'unknown', isRecall: true });
    expect(m.isExhausted()).toBe(true);
  });
});

describe('rule (f): blocked dispatches consume no allowance (never admitted)', () => {
  it('repeating a timed-out non-idempotent tool is blocked at zero cost', () => {
    const m = fresh();
    fail(m, 'write_file', false, 'c1', 'timeout');
    expect(m.getTimedOutNonIdempotentTool()).toBe('write_file');
    const d = dispatch(m, 'write_file', false, 'c2');
    expect(d.admitted).toBe(false);
    expect(d.blockedReason).toBe('repeat_timed_out_non_idempotent');
    expect(d.allowanceCost).toBe(0);
    expect(m.stats.charged).toBe(0);
    expect(m.getSlot()!.allowanceRemaining).toBe(DEFAULT_INITIAL_ALLOWANCE);
  });

  it('an idempotent tool of the same name is not blocked', () => {
    const m = fresh();
    fail(m, 'write_file', false, 'c1', 'timeout');
    const d = dispatch(m, 'write_file', true, 'c2');
    expect(d.admitted).toBe(true);
  });

  it('a different non-idempotent tool is not blocked by the timeout rule', () => {
    const m = fresh();
    fail(m, 'write_file', false, 'c1', 'timeout');
    const d = dispatch(m, 'send_email', false, 'c2');
    expect(d.admitted).toBe(true);
  });
});

describe('slot lifecycle and accounting invariants', () => {
  it('a successful attributed dispatch closes the slot and lifts the timeout block', () => {
    const m = fresh();
    fail(m, 'write_file', false, 'c1', 'timeout');
    const d = dispatch(m, 'send_email', false, 'c2');
    expect(d.allowanceCost).toBe(1);
    m.report({ callId: 'c2', toolName: 'send_email', outcome: 'success', idempotent: false });
    expect(m.getSlot()).toBeNull();
    expect(m.getTimedOutNonIdempotentTool()).toBeNull();
    expect(m.isExhausted()).toBe(false);
  });

  it('allowance is charged exactly once per admitted attributed dispatch, never double-charged', () => {
    const m = fresh();
    fail(m, 'write_file', false, 'c1', 'timeout');
    const d1 = dispatch(m, 'send_email', false, 'c2');
    m.report({ callId: 'c2', toolName: 'send_email', outcome: 'known_error', idempotent: false });
    const d2 = dispatch(m, 'http_post', false, 'c3');
    m.report({ callId: 'c3', toolName: 'http_post', outcome: 'known_error', idempotent: false });
    expect(d1.allowanceCost + d2.allowanceCost).toBe(2);
    expect(m.stats.charged).toBe(2);
    expect(m.getSlot()!.allowanceRemaining).toBe(0);
  });

  it('reporting an outcome for an unadmitted dispatch raises AmbiguousSpecError', () => {
    const m = fresh();
    expect(() => m.report({ callId: 'nope', toolName: 'x', outcome: 'success' })).toThrow(AmbiguousSpecError);
  });

  it('a second report for the same call_id raises AmbiguousSpecError', () => {
    const m = fresh();
    dispatch(m, 'write_file', false, 'c1');
    m.report({ callId: 'c1', toolName: 'write_file', outcome: 'timeout', idempotent: false });
    expect(() => m.report({ callId: 'c1', toolName: 'write_file', outcome: 'success', idempotent: false })).toThrow(
      AmbiguousSpecError,
    );
  });
});

describe('trigger classification helpers', () => {
  it('classifyDispatch labels each pre-dispatch case', () => {
    const m = fresh();
    expect(m.classify({ kind: 'final_answer', callId: 'f' })).toBe('final_answer');
    fail(m, 'write_file', false, 'c1', 'timeout');
    expect(m.classify({ kind: 'recall', callId: 'r', toolName: 'write_file' })).toBe('recall');
    expect(m.classify({ kind: 'tool_call', callId: 'c', toolName: 'write_file', idempotent: false })).toBe(
      'blocked_repeat_timed_out_non_idempotent',
    );
    expect(
      m.classify({ kind: 'tool_call', callId: 'c', toolName: 'status', idempotent: true, isReconciliation: true }),
    ).toBe('reconciliation');
    expect(m.classify({ kind: 'delegate_task', callId: 'c', toolName: 'delegate_task', isChildDelegate: true })).toBe(
      'child_delegate',
    );
    expect(m.classify({ kind: 'tool_call', callId: 'c', toolName: 'other', idempotent: false })).toBe('normal_dispatch');
  });

  it('classifyDispatch reports blocked_exhausted once allowance is 0', () => {
    const m = fresh();
    fail(m, 'write_file', false, 'c1', 'timeout');
    fail(m, 'send_email', false, 'c2', 'known_error');
    fail(m, 'http_post', false, 'c3', 'known_error');
    expect(m.classify({ kind: 'tool_call', callId: 'c', toolName: 'other', idempotent: true })).toBe('blocked_exhausted');
  });

  it('classifyOutcomeReport labels post-outcome cases', () => {
    const m = fresh();
    expect(
      classifyOutcomeReport(m.snapshot(), { callId: 'c1', toolName: 'x', outcome: 'known_error' }),
    ).toBe('fresh_failure');
    fail(m, 'write_file', false, 'c1', 'timeout');
    expect(
      classifyOutcomeReport(m.snapshot(), { callId: 'c2', toolName: 'y', outcome: 'known_error' }),
    ).toBe('unrelated_second_failure');
    expect(
      classifyOutcomeReport(m.snapshot(), { callId: 'c2', toolName: 'y', outcome: 'success' }),
    ).toBe('slot_resolving_success');
    expect(
      classifyOutcomeReport(m.snapshot(), {
        callId: 'c2',
        toolName: 'y',
        outcome: 'success',
        idempotent: true,
        isReconciliation: true,
      }),
    ).toBe('reconciliation_outcome');
    expect(
      classifyOutcomeReport(m.snapshot(), { callId: 'r', toolName: 'write_file', outcome: 'unknown', isRecall: true }),
    ).toBe('recall_outcome');
  });

  it('classifyDispatch is pure: it never mutates machine state', () => {
    const m = fresh();
    fail(m, 'write_file', false, 'c1', 'timeout');
    const before = snapshotJson(m);
    m.classify({ kind: 'tool_call', callId: 'c', toolName: 'write_file', idempotent: false });
    m.classify({ kind: 'final_answer', callId: 'f' });
    expect(snapshotJson(m)).toBe(before);
  });
});
