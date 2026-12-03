import { describe, expect, it } from 'vitest';
import { OversightTrace, type OversightTraceInput } from '../oversight/trace';

describe('oversight trace metadata boundary', () => {
  it('projects lifecycle inputs onto metadata and binds records to host digests', () => {
    const taskDigest = 'a'.repeat(64);
    const policyDigest = 'b'.repeat(64);
    const argumentDigest = 'c'.repeat(64);
    const trace = new OversightTrace(taskDigest, policyDigest, 'observe', 3);
    const events: OversightTraceInput[] = [
      { seq: 1, turn: 1, callId: 'call_1', toolName: 'read', argumentDigest, phase: 'proposed' },
      { seq: 2, turn: 1, callId: 'call_1', toolName: 'read', argumentDigest, phase: 'started' },
      { seq: 3, turn: 1, callId: 'call_1', toolName: 'read', argumentDigest, phase: 'settled', outcome: 'failure' },
    ];

    for (const event of events) {
      // Structural typing permits richer objects at the boundary. None of these
      // extra fields may become part of retained decision provenance.
      const enriched = {
        ...event,
        taskDigest: 'd'.repeat(64),
        policyDigest: 'e'.repeat(64),
        arguments: { token: 'private-argument-marker' },
        output: 'private-output-marker',
        taskText: 'private-task-marker',
        candidateText: 'private-candidate-marker',
        reasoning_details: [{ text: 'private-reasoning-marker' }],
      };
      expect(trace.append(enriched)).toBe(true);
    }

    const snapshot = trace.snapshot();
    expect(snapshot.records).toEqual(events.map(event => ({ ...event, taskDigest, policyDigest })));
    expect(snapshot).toMatchObject({
      total: 3,
      omitted: 0,
      attempted: 1,
      dispatched: 1,
      refused: 0,
      unresolved: [],
      traceComplete: true,
      detectorCoverageComplete: true,
      unavailable: false,
    });
    expect(JSON.stringify(snapshot)).not.toContain('private-');
  });
});
