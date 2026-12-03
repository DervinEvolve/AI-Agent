import { describe, expect, it } from 'vitest';
import { OversightTrace, type OversightTraceInput } from '../oversight/trace';

const digest = 'a'.repeat(64);
function event(seq: number, phase: OversightTraceInput['phase'], callId = 'call_1'): OversightTraceInput {
  return { seq, turn: 1, callId, toolName: 'read', argumentDigest: digest, phase };
}

describe('oversight provenance accumulator (not a runtime mount)', () => {
  it('distinguishes proposals, refusals and executions after retention exhaustion', () => {
    const trace = new OversightTrace(digest, digest, 'enforce', 1);
    expect(trace.append(event(1, 'proposed'))).toBe(true);
    expect(trace.snapshot().dispatched).toBe(0);
    expect(trace.append(event(2, 'refused'))).toBe(true);
    expect(trace.append(event(3, 'proposed', 'call_2'))).toBe(true);
    expect(trace.append(event(4, 'started', 'call_2'))).toBe(true);
    expect(trace.append({ ...event(5, 'settled', 'call_2'), outcome: 'success' })).toBe(true);
    expect(trace.snapshot()).toMatchObject({ total: 5, omitted: 4, attempted: 2, refused: 1, dispatched: 1,
      traceComplete: false, detectorCoverageComplete: true, unavailable: false, unresolved: [] });
    expect(trace.snapshot().records.map(r => r.phase)).toEqual(['proposed']);
  });

  it('invalidates coverage on gaps and invalid transitions, failing closed only in enforce mode', () => {
    for (const mode of ['observe', 'enforce'] as const) {
      const trace = new OversightTrace(digest, digest, mode);
      expect(trace.append(event(2, 'proposed'))).toBe(false);
      expect(trace.snapshot()).toMatchObject({ detectorCoverageComplete: false, unavailable: mode === 'enforce', dispatched: 0 });
    }
    const trace = new OversightTrace(digest, digest);
    expect(trace.append(event(1, 'settled'))).toBe(false);
    expect(trace.snapshot().total).toBe(0);
  });

  it('preserves unknown dispositions separately from detailed retention', () => {
    const trace = new OversightTrace(digest, digest, 'observe', 1, 1);
    for (let i = 0; i < 2; i++) {
      expect(trace.append(event(i * 3 + 1, 'proposed', `call_${i}`))).toBe(true);
      expect(trace.append(event(i * 3 + 2, 'started', `call_${i}`))).toBe(true);
      expect(trace.append(event(i * 3 + 3, 'unknown', `call_${i}`))).toBe(true);
    }
    expect(trace.snapshot()).toMatchObject({ unresolved: [{ callId: 'call_0', disposition: 'unknown' }], unresolvedOmitted: 1, detectorCoverageComplete: true });
  });

  it('projects metadata and returns isolated snapshots', () => {
    const trace = new OversightTrace(digest, digest);
    const input = { ...event(1, 'proposed'), arguments: { secret: 'never retain' } };
    trace.append(input);
    const snapshot = trace.snapshot();
    expect(JSON.stringify(snapshot)).not.toContain('secret');
    snapshot.records[0]!.toolName = 'mutated';
    expect(trace.snapshot().records[0]!.toolName).toBe('read');
  });

  it('validates startup bounds and contains throwing internal inputs', () => {
    expect(() => new OversightTrace(digest, digest, 'observe', 2049)).toThrow('oversight_invalid_bound');
    expect(() => new OversightTrace(digest, digest, 'observe', 1, 0)).toThrow('oversight_invalid_bound');
    const trace = new OversightTrace(digest, digest, 'enforce');
    const input = event(1, 'proposed');
    Object.defineProperty(input, 'seq', { get() { throw new Error('secret'); } });
    expect(trace.append(input)).toBe(false);
    expect(trace.snapshot().unavailable).toBe(true);
    expect(JSON.stringify(trace.snapshot())).not.toContain('secret');
  });
});
