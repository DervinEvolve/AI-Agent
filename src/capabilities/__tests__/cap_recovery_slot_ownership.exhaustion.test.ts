import { describe, it, expect } from 'vitest';
import {
  applyEvent,
  initRecoverySlotState,
  type RecoveryEvent,
  type RecoverySlotState,
} from '../cap_recovery_slot_ownership';

function run(events: RecoveryEvent[], allowance = 3): RecoverySlotState {
  let s = initRecoverySlotState('intent_1', allowance);
  for (const e of events) s = applyEvent(s, e);
  return s;
}

const primaryTimeout: RecoveryEvent = {
  type: 'tool_result',
  callId: 'call_1',
  toolName: 'write_db',
  idempotent: false,
  outcome: 'timeout',
};

function failure(callId: string, toolName: string): RecoveryEvent {
  return {
    type: 'tool_result',
    callId,
    toolName,
    idempotent: false,
    outcome: 'known_error',
  };
}

describe('cap_recovery_slot_ownership: allowance exhaustion floor', () => {
  it('never lets allowance go negative, no matter how many failures arrive', () => {
    // 1 primary failure + 6 secondary failures against allowance of 3.
    const events: RecoveryEvent[] = [
      primaryTimeout,
      failure('call_2', 'send_email'),
      failure('call_3', 'http_post'),
      failure('call_4', 'http_post'),
      failure('call_5', 'queue_push'),
      failure('call_6', 'send_email'),
      failure('call_7', 'write_file'),
    ];
    const s = run(events);
    expect(s.allowance).toBe(0);
    expect(s.allowance).toBeGreaterThanOrEqual(0);
  });

  it('keeps absorbing failures after exhaustion but stops charging allowance', () => {
    // Allowance 3: primary failure consumes 1, call_2 consumes 1, call_3
    // consumes 1 -> exhausted. call_4 arrives after exhaustion.
    const s = run([
      primaryTimeout,
      failure('call_2', 'send_email'),
      failure('call_3', 'http_post'),
      failure('call_4', 'queue_push'),
    ]);
    expect(s.allowance).toBe(0);
    expect(s.slot).not.toBeNull();
    // All four failures are recorded against the single slot.
    expect(s.slot!.secondaryFailures).toHaveLength(3);
    // Failures that arrived while allowance remained consumed allowance.
    expect(s.slot!.secondaryFailures[0].consumedAllowance).toBe(true);
    expect(s.slot!.secondaryFailures[1].consumedAllowance).toBe(true);
    // The post-exhaustion failure is absorbed but charged nothing.
    const after = s.slot!.secondaryFailures[2];
    expect(after.consumedAllowance).toBe(false);
    expect(after.callId).toBe('call_4');
    expect(after.note).toBe('secondary_failure_after_exhaustion');
  });

  it('records secondary failures in arrival order with their tools', () => {
    const s = run([
      primaryTimeout,
      failure('call_2', 'send_email'),
      failure('call_3', 'http_post'),
    ]);
    expect(s.slot!.secondaryFailures.map((f) => f.callId)).toEqual([
      'call_2',
      'call_3',
    ]);
    expect(s.slot!.secondaryFailures.map((f) => f.toolName)).toEqual([
      'send_email',
      'http_post',
    ]);
    // Only one slot is ever opened for the intent.
    expect(s.slot!.callId).toBe('call_1');
  });

  it('is deterministic: the same event sequence yields the identical state', () => {
    const events: RecoveryEvent[] = [
      primaryTimeout,
      failure('call_2', 'send_email'),
      failure('call_3', 'http_post'),
      failure('call_4', 'queue_push'),
      failure('call_5', 'send_email'),
    ];
    const a = run(events);
    const b = run(events);
    expect(a).toEqual(b);
    expect(a.allowance).toBe(0);
    expect(a.slot!.secondaryFailures).toHaveLength(4);
  });

  it('charges exactly one allowance per failure until the floor is hit', () => {
    // Walk the sequence one event at a time and check the arithmetic.
    let s = initRecoverySlotState('intent_1', 3);
    s = applyEvent(s, primaryTimeout);
    expect(s.allowance).toBe(2);
    s = applyEvent(s, failure('call_2', 'send_email'));
    expect(s.allowance).toBe(1);
    s = applyEvent(s, failure('call_3', 'http_post'));
    expect(s.allowance).toBe(0);
    // Everything from here on is free but still absorbed.
    s = applyEvent(s, failure('call_4', 'queue_push'));
    expect(s.allowance).toBe(0);
    expect(s.slot!.secondaryFailures).toHaveLength(3);
  });
});
