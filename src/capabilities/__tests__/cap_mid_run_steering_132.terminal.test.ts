import { describe, it, expect } from 'vitest';
import { SteeringInbox } from '../cap_mid_run_steering_132';

describe('cap_mid_run_steering_132 terminal publication', () => {
  it('drops queued messages on terminal and counts undelivered', () => {
    const inbox = new SteeringInbox('principal', 'run-1', { maxQueued: 4 });
    const r1 = inbox.submit('m1', 'first');
    const r2 = inbox.submit('m2', 'second');
    const r3 = inbox.submit('m3', 'third');
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r3.ok).toBe(true);
    if (!r1.ok || !r2.ok || !r3.ok) throw new Error('submissions should succeed');
    expect(inbox.queuedCount).toBe(3);

    const terminalResult = inbox.terminal();
    expect(terminalResult.undeliveredCount).toBe(3);
    expect(inbox.queuedCount).toBe(0);
    expect(r1.receipt.status).toBe('dropped');
    expect(r1.receipt.reason).toBe('run_terminal');
    expect(r2.receipt.status).toBe('dropped');
    expect(r2.receipt.reason).toBe('run_terminal');
    expect(r3.receipt.status).toBe('dropped');
    expect(r3.receipt.reason).toBe('run_terminal');
  });
});
