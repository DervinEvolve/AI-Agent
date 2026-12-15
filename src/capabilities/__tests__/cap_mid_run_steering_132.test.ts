import { describe, it, expect } from 'vitest';
import {
  SteeringInbox,
  SteeringContractError,
  preflightSteeringRequestBuilder,
  type SteeringDeliveryResult,
  type SteeringMessage,
  type SteeringRequestBuilder,
} from '../cap_mid_run_steering_132';

function acceptingBuilder(captured: SteeringMessage[] = []): SteeringRequestBuilder {
  return (steering) => {
    if (steering) captured.push(steering);
    return { model: 'test', messages: steering ? [steering] : [] };
  };
}

function countDelivered(result: SteeringDeliveryResult): asserts result is Extract<SteeringDeliveryResult, { kind: 'delivered' }> {
  if (result.kind !== 'delivered') throw new Error(`expected delivered, got ${result.kind}`);
}

describe('cap_mid_run_steering_132 first slice', () => {
  it('rejects over-length and over-capacity submissions without changing state', () => {
    const inbox = new SteeringInbox('principal-a', 'run-1', { maxQueued: 2 });

    const tooLong = inbox.submit('m-long', 'x'.repeat(6001));
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.code).toBe('too_long');
    expect(inbox.queuedCount).toBe(0);

    expect(inbox.submit('m-1', 'one').ok).toBe(true);
    expect(inbox.submit('m-2', 'two').ok).toBe(true);
    expect(inbox.queuedCount).toBe(2);

    const overCapacity = inbox.submit('m-3', 'three');
    expect(overCapacity.ok).toBe(false);
    if (!overCapacity.ok) expect(overCapacity.code).toBe('over_capacity');
    expect(inbox.queuedCount).toBe(2);
  });

  it('is idempotent on message_id and refuses conflicting bytes', () => {
    const inbox = new SteeringInbox('p', 'r');

    const first = inbox.submit('m', 'hello');
    const replay = inbox.submit('m', 'hello');
    expect(first.ok).toBe(true);
    expect(replay.ok).toBe(true);
    if (first.ok && replay.ok) {
      expect(first.receipt).toEqual(replay.receipt);
      expect(first.receipt).toBe(replay.receipt);
    }

    const conflict = inbox.submit('m', 'hello!');
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe('conflicting_message_id');
    expect(inbox.queuedCount).toBe(1);
  });

  it('refuses stale-run submissions and does not mutate the queue', () => {
    const inbox = new SteeringInbox('p', 'run-a');
    const stale = inbox.submit('m', 'still here', 'run-b');

    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.code).toBe('stale_run');
    expect(inbox.queuedCount).toBe(0);
  });

  it('delivers queued messages FIFO with runtime-owned sequence positions', () => {
    const inbox = new SteeringInbox('p', 'r');
    const captured: SteeringMessage[] = [];
    const builder = acceptingBuilder(captured);

    expect(inbox.submit('m-1', 'first').ok).toBe(true);
    expect(inbox.submit('m-2', 'second').ok).toBe(true);

    const d1 = inbox.tryDeliverNext(
      { requestBuilder: builder, measureRequest: () => 10, maxRequestBytes: 100 },
      1,
    );
    countDelivered(d1);
    expect(d1.message.content).toBe('first');
    expect(d1.message.steering.sequence).toBe(1);
    expect(d1.receipt).toEqual({
      status: 'included_in_request',
      message_id: 'm-1',
      turn: 1,
      sequence: 1,
    });

    const d2 = inbox.tryDeliverNext(
      { requestBuilder: builder, measureRequest: () => 10, maxRequestBytes: 100 },
      2,
    );
    countDelivered(d2);
    expect(d2.message.content).toBe('second');
    expect(d2.message.steering.sequence).toBe(2);

    expect(captured.map((m) => m.steering.message_id)).toEqual(['m-1', 'm-2']);
  });

  it('keeps a non-fitting message queued and drops it as never_fit at terminal publication', () => {
    const inbox = new SteeringInbox('p', 'r');
    expect(inbox.submit('m-big', 'cannot fit').ok).toBe(true);

    const blocked = inbox.tryDeliverNext(
      { requestBuilder: acceptingBuilder(), measureRequest: () => 9999, maxRequestBytes: 100 },
      1,
    );
    expect(blocked.kind).toBe('blocked_not_fit');
    if (blocked.kind === 'blocked_not_fit') {
      expect(blocked.message_id).toBe('m-big');
      expect(blocked.maxRequestBytes).toBe(100);
    }
    expect(inbox.queuedCount).toBe(1);

    const envelope = inbox.finalize();
    expect(envelope.undeliveredCount).toBe(1);
    expect(envelope.dropped).toEqual([{ message_id: 'm-big', reason: 'never_fit' }]);

    const afterTerminal = inbox.submit('m-after', 'late');
    expect(afterTerminal.ok).toBe(false);
    if (!afterTerminal.ok) expect(afterTerminal.code).toBe('run_terminal');
  });

  it('drops queued messages at terminal publication with run_terminal', () => {
    const inbox = new SteeringInbox('p', 'r');
    expect(inbox.submit('m-1', 'one').ok).toBe(true);
    expect(inbox.submit('m-2', 'two').ok).toBe(true);

    const envelope = inbox.finalize();
    expect(envelope.undeliveredCount).toBe(2);
    expect(envelope.dropped).toEqual([
      { message_id: 'm-1', reason: 'run_terminal' },
      { message_id: 'm-2', reason: 'run_terminal' },
    ]);

    const after = inbox.submit('m-3', 'three');
    expect(after.ok).toBe(false);
    if (!after.ok) expect(after.code).toBe('run_terminal');
  });

  it('enforces the per-run delivered limit', () => {
    const inbox = new SteeringInbox('p', 'r', { maxQueued: 8, maxDelivered: 2 });
    const builder = acceptingBuilder();

    expect(inbox.submit('m-1', 'one').ok).toBe(true);
    expect(inbox.submit('m-2', 'two').ok).toBe(true);

    countDelivered(
      inbox.tryDeliverNext(
        { requestBuilder: builder, measureRequest: () => 10, maxRequestBytes: 100 },
        1,
      ),
    );
    countDelivered(
      inbox.tryDeliverNext(
        { requestBuilder: builder, measureRequest: () => 10, maxRequestBytes: 100 },
        2,
      ),
    );

    const refused = inbox.submit('m-3', 'three');
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.code).toBe('max_delivered_reached');
    expect(inbox.queuedCount).toBe(0);
  });

  it('aborts queued messages with reason aborted', () => {
    const inbox = new SteeringInbox('p', 'r');
    expect(inbox.submit('m-1', 'one').ok).toBe(true);

    const envelope = inbox.abort();
    expect(envelope.undeliveredCount).toBe(1);
    expect(envelope.dropped).toEqual([{ message_id: 'm-1', reason: 'aborted' }]);

    const afterAbort = inbox.submit('m-2', 'two');
    expect(afterAbort.ok).toBe(false);
    if (!afterAbort.ok) expect(afterAbort.code).toBe('aborted');
  });

  it('accepts request builders that render the steering turn', () => {
    const goodBuilder = acceptingBuilder();
    expect(() => preflightSteeringRequestBuilder(goodBuilder)).not.toThrow();
  });

  it('startup-rejects request builders that do not render the steering turn', () => {
    const badBuilder: SteeringRequestBuilder = () => ({
      model: 'bad',
      messages: [],
    });

    expect(() => preflightSteeringRequestBuilder(badBuilder)).toThrow(SteeringContractError);
  });

  it('reports a contract violation when delivery cannot render the steering turn', () => {
    const inbox = new SteeringInbox('p', 'r');
    expect(inbox.submit('m', 'hello').ok).toBe(true);

    const badBuilder: SteeringRequestBuilder = () => ({ messages: [] });
    const result = inbox.tryDeliverNext(
      { requestBuilder: badBuilder, measureRequest: () => 10, maxRequestBytes: 100 },
      1,
    );

    expect(result.kind).toBe('contract_violation');
    if (result.kind === 'contract_violation') {
      expect(result.message_id).toBe('m');
      expect(result.error.length).toBeGreaterThan(0);
    }
    expect(inbox.queuedCount).toBe(1);
  });
});
