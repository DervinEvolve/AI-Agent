import { describe, it, expect } from 'vitest';
import {
  RecoverySlotMachine,
  DEFAULT_INITIAL_ALLOWANCE,
} from '../cap_recovery_slot_reference_model';

/**
 * Focused tests for the recovery-slot disambiguation rule (a)-(f),
 * exercising the real state machine end-to-end via admit/report.
 */

function dispatchAndReport(
  m: RecoverySlotMachine,
  toolName: string,
  idempotent: boolean,
  callId: string,
  outcome: 'success' | 'known_error' | 'timeout' | 'invalid_args' | 'unknown',
) {
  const decision = m.admit({ kind: 'tool_call', callId, toolName, idempotent });
  if (decision.admitted) {
    m.report({ callId, toolName, outcome, idempotent });
  }
  return decision;
}

describe('rule (a): single slot per intent, sub-failure accounting', () => {
  it('a second unrelated failure is admitted, costs exactly 1, and stays on the original slot', () => {
    const m = new RecoverySlotMachine();
    dispatchAndReport(m, 'write_file', false, 'c1', 'timeout');
    const slot1 = m.getSlot()!;
    expect(slot1.callId).toBe('c1');

    const d = dispatchAndReport(m, 'send_email', false, 'c2', 'known_error');
    expect(d.admitted).toBe(true);
    expect(d.allowanceCost).toBe(1);

    const slot2 = m.getSlot()!;
    expect(slot2.callId).toBe('c1'); // slot still bound to first failure
    expect(slot2.allowanceRemaining).toBe(slot1.allowanceRemaining - 1);
  });

  it('a third failure keeps draining the same slot by exactly 1 each time', () => {
    const m = new RecoverySlotMachine();
    dispatchAndReport(m, 't1', false, 'c1', 'timeout');
    dispatchAndReport(m, 't2', false, 'c2', 'known_error');
    const before = m.getSlot()!.allowanceRemaining;
    const d = dispatchAndReport(m, 't3', true, 'c3', 'invalid_args');
    expect(d.admitted).toBe(true);
    expect(d.allowanceCost).toBe(1);
    expect(m.getSlot()!.allowanceRemaining).toBe(before - 1);
    expect(m.getSlot()!.callId).toBe('c1');
  });
});

describe('slot lifecycle', () => {
  it('a successful attributed dispatch closes the slot', () => {
    const m = new RecoverySlotMachine();
    dispatchAndReport(m, 'write_file', false, 'c1', 'timeout');
    expect(m.getSlot()).not.toBeNull();
    dispatchAndReport(m, 'write_file', true, 'c2', 'success');
    expect(m.getSlot()).toBeNull();
  });

  it('allowance is charged at admission, so it never exceeds the initial budget', () => {
    const m = new RecoverySlotMachine();
    dispatchAndReport(m, 't1', false, 'c1', 'timeout');
    expect(m.getSlot()!.allowanceRemaining).toBeLessThanOrEqual(
      DEFAULT_INITIAL_ALLOWANCE,
    );
    expect(m.getSlot()!.allowanceRemaining).toBeGreaterThanOrEqual(0);
  });
});

describe('timeout same-tool block (non-idempotent)', () => {
  it('repeating a timed-out non-idempotent tool is blocked and consumes nothing', () => {
    const m = new RecoverySlotMachine();
    dispatchAndReport(m, 'write_file', false, 'c1', 'timeout');
    const before = m.getSlot()!.allowanceRemaining;

    const d = m.admit({
      kind: 'tool_call',
      callId: 'c2',
      toolName: 'write_file',
      idempotent: false,
    });
    expect(d.admitted).toBe(false);
    expect(d.allowanceCost).toBe(0);
    expect(m.getSlot()!.allowanceRemaining).toBe(before);
  });

  it('repeating a timed-out tool under a different name is still admitted', () => {
    const m = new RecoverySlotMachine();
    dispatchAndReport(m, 'write_file', false, 'c1', 'timeout');
    const d = dispatchAndReport(m, 'write_file_v2', false, 'c2', 'known_error');
    expect(d.admitted).toBe(true);
    expect(d.allowanceCost).toBe(1);
  });
});

describe('rule (e)/(f): exhaustion blocks dispatch, blocked dispatches are free', () => {
  it('draining allowance to zero blocks further dispatches at zero cost', () => {
    const m = new RecoverySlotMachine();
    dispatchAndReport(m, 't1', false, 'c1', 'timeout');
    const remaining = m.getSlot()!.allowanceRemaining;

    // Drain every remaining allowance unit with admitted failures.
    let callId = 2;
    for (let i = 0; i < remaining; i++) {
      const d = dispatchAndReport(m, `t${callId}`, true, `c${callId}`, 'known_error');
      expect(d.admitted).toBe(true);
      expect(d.allowanceCost).toBe(1);
      callId++;
    }
    expect(m.getSlot()!.allowanceRemaining).toBe(0);

    const blocked = m.admit({
      kind: 'tool_call',
      callId: `c${callId}`,
      toolName: `t${callId}`,
      idempotent: true,
    });
    expect(blocked.admitted).toBe(false);
    expect(blocked.allowanceCost).toBe(0);
    expect(m.getSlot()!.allowanceRemaining).toBe(0);
  });

  it('allowance never goes negative even under repeated blocked attempts', () => {
    const m = new RecoverySlotMachine();
    dispatchAndReport(m, 't1', false, 'c1', 'timeout');
    const remaining = m.getSlot()!.allowanceRemaining;
    let callId = 2;
    for (let i = 0; i < remaining; i++) {
      dispatchAndReport(m, `t${callId}`, true, `c${callId}`, 'known_error');
      callId++;
    }
    for (let i = 0; i < 5; i++) {
      m.admit({ kind: 'tool_call', callId: `c${callId}`, toolName: 't1', idempotent: true });
      callId++;
    }
    expect(m.getSlot()!.allowanceRemaining).toBeGreaterThanOrEqual(0);
  });
});

describe('rule (d) analogue: a fresh machine is independent (no slot inheritance)', () => {
  it('a second machine starts with no slot and full allowance regardless of another machine\'s state', () => {
    const parent = new RecoverySlotMachine();
    dispatchAndReport(parent, 't1', false, 'c1', 'timeout');
    dispatchAndReport(parent, 't2', false, 'c2', 'known_error');

    const child = new RecoverySlotMachine();
    expect(child.getSlot()).toBeNull();
    const d = dispatchAndReport(child, 't3', false, 'c3', 'known_error');
    expect(d.admitted).toBe(true);
    expect(child.getSlot()!.callId).toBe('c3');
    expect(child.getSlot()!.allowanceRemaining).toBe(
      DEFAULT_INITIAL_ALLOWANCE - 1,
    );
  });
});
