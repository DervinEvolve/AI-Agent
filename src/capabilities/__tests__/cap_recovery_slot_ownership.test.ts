import { describe, it, expect } from 'vitest';
import {
  applyEvent,
  canDispatchTool,
  initRecoverySlotState,
  fuzzRecoverySlot,
  generateEventSequence,
  mulberry32,
  type RecoveryEvent,
  type RecoverySlotState,
} from '../cap_recovery_slot_ownership';

function run(events: RecoveryEvent[], allowance = 3): RecoverySlotState {
  let s = initRecoverySlotState('intent_1', allowance);
  for (const e of events) s = applyEvent(s, e);
  return s;
}

const nonIdemTimeout = {
  type: 'tool_result' as const,
  callId: 'call_1',
  toolName: 'write_db',
  idempotent: false,
  outcome: 'timeout' as const,
};

describe('cap_recovery_slot_ownership: opening and absorbing', () => {
  it('opens the slot only on the first non-success result and consumes one allowance', () => {
    const s = run([nonIdemTimeout]);
    expect(s.slot).not.toBeNull();
    expect(s.slot!.callId).toBe('call_1');
    expect(s.slot!.status).toBe('open');
    expect(s.allowance).toBe(2);
  });

  it('absorbs a second unrelated failure into the same slot as a secondary_failure', () => {
    const s = run([
      nonIdemTimeout,
      {
        type: 'tool_result',
        callId: 'call_2',
        toolName: 'send_email',
        idempotent: false,
        outcome: 'known_error',
      },
    ]);
    expect(s.slot!.secondaryFailures).toHaveLength(1);
    expect(s.slot!.secondaryFailures[0].toolName).toBe('send_email');
    expect(s.slot!.secondaryFailures[0].note).toBe('secondary_failure');
    expect(s.allowance).toBe(1);
    expect(s.slot!.status).toBe('open');
  });

  it('absorbs a secondary non-idempotent unknown-outcome timeout (edge case 1) without a second slot', () => {
    const s = run([
      nonIdemTimeout,
      {
        type: 'tool_result',
        callId: 'call_2',
        toolName: 'http_post',
        idempotent: false,
        outcome: 'unknown',
      },
    ]);
    expect(s.slot!.secondaryFailures).toHaveLength(1);
    expect(s.slot!.secondaryFailures[0].outcome).toBe('unknown');
    // dispatch refusal is keyed on the slot's PRIMARY tool only
    expect(canDispatchTool(s, 'write_db').allowed).toBe(false);
    expect(canDispatchTool(s, 'http_post').allowed).toBe(true);
  });

  it('logs a secondary failure after exhaustion without going negative', () => {
    const s = run(
      [
        nonIdemTimeout,
        {
          type: 'tool_result',
          callId: 'call_2',
          toolName: 'send_email',
          idempotent: false,
          outcome: 'known_error',
        },
        {
          type: 'tool_result',
          callId: 'call_3',
          toolName: 'send_email',
          idempotent: false,
          outcome: 'known_error',
        },
      ],
      3,
    );
    expect(s.allowance).toBe(0);
    expect(s.slot!.status).toBe('exhausted');
    const after = applyEvent(s, {
      type: 'tool_result',
      callId: 'call_4',
      toolName: 'send_email',
      idempotent: false,
      outcome: 'known_error',
    });
    expect(after.allowance).toBe(0);
    expect(after.slot!.secondaryFailures).toHaveLength(3);
    expect(after.slot!.secondaryFailures[2].note).toBe(
      'secondary_failure_after_exhaustion',
    );
    expect(after.slot!.status).toBe('exhausted');
  });
});

describe('cap_recovery_slot_ownership: reads never mutate', () => {
  it('recall and replan leave the slot, allowance, and late successes untouched', () => {
    const s = run([nonIdemTimeout]);
    for (const e of [
      { type: 'recall' as const },
      { type: 'replan' as const },
    ]) {
      const after = applyEvent(s, e);
      expect(after.allowance).toBe(s.allowance);
      expect(after.slot).toEqual(s.slot);
      expect(after.lateSuccesses).toEqual(s.lateSuccesses);
    }
  });

  it('recall arriving while the slot is exhausted observes exhausted, never a mutation', () => {
    const s = run(
      [nonIdemTimeout, nonIdemTimeout, nonIdemTimeout].map((e, i) => ({
        ...e,
        callId: `call_${i + 1}`,
        toolName: i === 0 ? 'write_db' : 'send_email',
      })),
    );
    expect(s.slot!.status).toBe('exhausted');
    const after = applyEvent(s, { type: 'recall' });
    expect(after.slot).toEqual(s.slot);
    expect(after.allowance).toBe(0);
  });

  it('reconciliation resolves an unknown outcome without consuming allowance', () => {
    const s = run([nonIdemTimeout]);
    const after = applyEvent(s, {
      type: 'reconcile',
      callId: 'call_1',
      resolvedOutcome: 'failure',
    });
    expect(after.allowance).toBe(2);
    expect(after.slot!.reconciled).toBe(true);
    expect(after.slot!.status).toBe('open');
    expect(canDispatchTool(after, 'write_db').allowed).toBe(true);
  });
});

describe('cap_recovery_slot_ownership: dispatch refusal', () => {
  it('refuses same-tool dispatch after a non-idempotent timeout until reconciliation', () => {
    const s = run([nonIdemTimeout]);
    expect(canDispatchTool(s, 'write_db')).toEqual({
      allowed: false,
      reason: 'non_idempotent_timeout_same_tool_requires_reconciliation',
    });
    expect(canDispatchTool(s, 'read_file').allowed).toBe(true);

    const retried = applyEvent(s, {
      type: 'tool_result',
      callId: 'call_9',
      toolName: 'write_db',
      idempotent: false,
      outcome: 'known_error',
    });
    // the reducer drops the refused dispatch entirely
    expect(retried.allowance).toBe(s.allowance);
    expect(retried.slot).toEqual(s.slot);
    expect(retried.log.at(-1)).toBe('dispatch_refused_non_idempotent_timeout:write_db');
  });

  it('allows same-tool dispatch after reconciliation shows the outcome', () => {
    const s = run([
      nonIdemTimeout,
      { type: 'reconcile', callId: 'call_1', resolvedOutcome: 'failure' },
    ]);
    expect(canDispatchTool(s, 'write_db').allowed).toBe(true);
  });
});

describe('cap_recovery_slot_ownership: closing the slot', () => {
  it('closes on true success of the slotted operation (retry consumes one allowance)', () => {
    const s = run([
      nonIdemTimeout,
      { type: 'tool_result', callId: 'call_1', toolName: 'write_db', idempotent: false, outcome: 'success' },
    ]);
    expect(s.slot!.status).toBe('closed');
    expect(s.slot!.closedReason).toBe('true_success');
    expect(s.allowance).toBe(1);
  });

  it('closes on honest non-success finalization', () => {
    const s = run([nonIdemTimeout, { type: 'finalization' }]);
    expect(s.slot!.status).toBe('closed');
    expect(s.slot!.closedReason).toBe('honest_non_success_finalization');
  });

  it('a failure after finalization never opens a second slot (edge: completed intent)', () => {
    const s = run([
      nonIdemTimeout,
      { type: 'finalization' },
      {
        type: 'tool_result',
        callId: 'call_2',
        toolName: 'send_email',
        idempotent: false,
        outcome: 'known_error',
      },
    ]);
    expect(s.slot!.status).toBe('closed');
    expect(s.slot!.closedReason).toBe('honest_non_success_finalization');
    expect(s.slot!.secondaryFailures).toHaveLength(0);
    expect(s.allowance).toBe(2);
  });
});

describe('cap_recovery_slot_ownership: late success after exhaustion (edge case d)', () => {
  it('reports late true success honestly without reopening the slot or granting allowance', () => {
    const s = run(
      [
        nonIdemTimeout,
        { type: 'tool_result', callId: 'call_2', toolName: 'send_email', idempotent: false, outcome: 'known_error' },
        { type: 'tool_result', callId: 'call_3', toolName: 'send_email', idempotent: false, outcome: 'known_error' },
      ],
      3,
    );
    expect(s.allowance).toBe(0);
    expect(s.slot!.status).toBe('exhausted');

    const after = applyEvent(s, {
      type: 'late_success',
      callId: 'call_1',
      toolName: 'write_db',
    });
    expect(after.allowance).toBe(0);
    expect(after.slot!.status).toBe('exhausted');
    expect(after.slot!.closedReason).toBeUndefined();
    expect(after.lateSuccesses).toHaveLength(1);
    expect(after.lateSuccesses[0].callId).toBe('call_1');
    expect(after.lateSuccesses[0].note).toContain('after_exhaustion');
  });

  it('a late success while the slot is open with allowance remaining is true success', () => {
    const s = run([nonIdemTimeout]);
    const after = applyEvent(s, {
      type: 'late_success',
      callId: 'call_1',
      toolName: 'write_db',
    });
    expect(after.slot!.status).toBe('closed');
    expect(after.slot!.closedReason).toBe('true_success');
  });
});

describe('cap_recovery_slot_ownership: delegate children (edge case c)', () => {
  it('a delegate child failure counts as exactly one failure against the parent slot', () => {
    const s = run([
      {
        type: 'delegate_result',
        callId: 'call_1',
        childRetries: 2,
        outcome: 'failure',
      },
    ]);
    expect(s.slot).not.toBeNull();
    expect(s.slot!.toolName).toBe('delegate_task');
    expect(s.allowance).toBe(2);
    expect(s.slot!.notes).toContain('child_retries_not_charged:2');
  });

  it('child failure is absorbed into an already-open parent slot; child retries never charged', () => {
    const s = run([
      nonIdemTimeout,
      { type: 'delegate_result', callId: 'call_2', childRetries: 5, outcome: 'failure' },
    ]);
    expect(s.slot!.secondaryFailures).toHaveLength(1);
    expect(s.slot!.secondaryFailures[0].toolName).toBe('delegate_task');
    expect(s.allowance).toBe(1);
    expect(s.slot!.notes).toContain('child_retries_not_charged:5');
  });

  it('delegate success closes a delegate-opened slot', () => {
    const s = run([
      { type: 'delegate_result', callId: 'call_1', childRetries: 0, outcome: 'failure' },
      { type: 'delegate_result', callId: 'call_1', childRetries: 0, outcome: 'success' },
    ]);
    expect(s.slot!.status).toBe('closed');
    expect(s.slot!.closedReason).toBe('true_success');
  });
});

describe('cap_recovery_slot_ownership: fuzzer', () => {
  it('is deterministic: the same seed yields the same sequence', () => {
    expect(generateEventSequence(42, 20)).toEqual(generateEventSequence(42, 20));
    expect(mulberry32(7)()).toBe(mulberry32(7)());
  });

  it('holds all invariants across randomized adversarial interleavings', () => {
    const result = fuzzRecoverySlot(300, 80);
    expect(result.violations).toEqual([]);
  });

  it('the fuzzer actually exercises the adversarial edge cases', () => {
    const result = fuzzRecoverySlot(400, 100);
    expect(result.coverage.slot_opened).toBe(true);
    expect(result.coverage.secondary_failure_absorbed).toBe(true);
    expect(result.coverage.secondary_failure_after_exhaustion).toBe(true);
    expect(result.coverage.delegate_failure_absorbed).toBe(true);
    expect(result.coverage.late_success_after_exhaustion).toBe(true);
    expect(result.coverage.failure_after_finalization).toBe(true);
    expect(result.coverage.reconcile_resolved).toBe(true);
    expect(result.coverage.dispatch_refused_non_idempotent_timeout).toBe(true);
    expect(result.coverage.exhausted_state_observed).toBe(true);
    expect(result.steps).toBe(40000);
  });
});
