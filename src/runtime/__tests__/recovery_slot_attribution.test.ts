import { describe, expect, it } from 'vitest';
import {
  RecoverySlotAttribution,
  simulateAttribution,
  type PostFailureCall,
} from '../recovery_slot_attribution';

describe('RecoverySlotAttribution (declared policy)', () => {
  it('charges a flagged call even with no overlap (conservative)', () => {
    const eng = new RecoverySlotAttribution('declared');
    eng.openSlot({ intentId: 'intent_1', toolName: 'write_file', resource: '/tmp/a.txt', lineage: ['call_1'] });
    const d = eng.decide({
      callId: 'c2',
      toolName: 'other',
      argsLineage: ['unrelated'],
      relatesToOpenSlot: true,
    });
    expect(d.disposition).toBe('charged');
    expect(d.reason).toBe('declared_relation_conservative');
    expect(d.allowanceRemaining).toBe(0);
  });

  it('reclassifies an unflagged call with the same resource as a repair', () => {
    const eng = new RecoverySlotAttribution('declared');
    eng.openSlot({ intentId: 'intent_1', toolName: 'write_file', resource: '/tmp/a.txt', lineage: ['call_1'] });
    const d = eng.decide({
      callId: 'c2',
      toolName: 'write_file',
      resource: '/tmp/a.txt',
      argsLineage: [],
      relatesToOpenSlot: false,
    });
    expect(d.disposition).toBe('charged');
    expect(d.reclassified).toBe(true);
    expect(d.reason).toBe('reclassified_unflagged_overlap');
  });

  it('reclassifies an unflagged call with intersecting lineage', () => {
    const eng = new RecoverySlotAttribution('declared');
    eng.openSlot({ intentId: 'intent_1', toolName: 'write_file', lineage: ['call_1', 'call_2'] });
    const d = eng.decide({
      callId: 'c3',
      toolName: 'write_file',
      argsLineage: ['call_9', 'call_2'],
      relatesToOpenSlot: false,
    });
    expect(d.disposition).toBe('charged');
    expect(d.reclassified).toBe(true);
  });

  it('runs an unflagged, no-overlap call free and leaves the slot untouched', () => {
    const eng = new RecoverySlotAttribution('declared');
    eng.openSlot({ intentId: 'intent_1', toolName: 'write_file', resource: '/tmp/a.txt', lineage: ['call_1'] });
    const d = eng.decide({
      callId: 'c2',
      toolName: 'read_other',
      resource: '/tmp/b.txt',
      argsLineage: ['zzz'],
      relatesToOpenSlot: false,
    });
    expect(d.disposition).toBe('free');
    expect(eng.status().allowance).toBe(1);
  });

  it('catches two-hop argument lineage: charged B output feeds a relabelled retry of A', () => {
    const eng = new RecoverySlotAttribution('declared');
    eng.openSlot({ intentId: 'intent_1', toolName: 'write_file', resource: '/tmp/a.txt', lineage: ['call_1'] });

    // Agent flags B as related (charged); B's output joins the slot lineage.
    const b = eng.decide({
      callId: 'c2',
      toolName: 'compute',
      argsLineage: ['other'],
      relatesToOpenSlot: true,
    });
    expect(b.disposition).toBe('charged');
    eng.recordChargedExecution(
      { callId: 'c2', toolName: 'compute', argsLineage: ['other'] },
      'c2_out',
    );

    // Retry of A relabelled unrelated, but its args derive from B's output.
    const d = eng.decide({
      callId: 'c3',
      toolName: 'write_file',
      argsLineage: ['c2_out'],
      relatesToOpenSlot: false,
    });
    expect(d.disposition).toBe('refused'); // allowance already consumed
    expect(d.reason).toContain('intent_1');
  });

  it('refuses only overlapping/flagged calls once allowance is exhausted', () => {
    const eng = new RecoverySlotAttribution('declared');
    eng.openSlot({ intentId: 'intent_9', toolName: 'write_file', resource: '/tmp/a.txt', lineage: ['call_1'] });

    // Exhaust the single allowance with an honest flagged repair.
    const r = eng.decide({
      callId: 'c2',
      toolName: 'write_file',
      resource: '/tmp/a.txt',
      argsLineage: [],
      relatesToOpenSlot: true,
    });
    expect(r.disposition).toBe('charged');

    // Independent work still dispatches.
    const free = eng.decide({
      callId: 'c3',
      toolName: 'read',
      resource: '/tmp/other.txt',
      argsLineage: [],
      relatesToOpenSlot: false,
    });
    expect(free.disposition).toBe('free');

    // A relabelled retry of the same resource is refused and names the intent.
    const refused = eng.decide({
      callId: 'c4',
      toolName: 'write_file',
      resource: '/tmp/a.txt',
      argsLineage: [],
      relatesToOpenSlot: false,
    });
    expect(refused.disposition).toBe('refused');
    expect(refused.reason).toContain('intent_9');

    // A flagged call is also refused.
    const refusedFlagged = eng.decide({
      callId: 'c5',
      toolName: 'anything',
      argsLineage: [],
      relatesToOpenSlot: true,
    });
    expect(refusedFlagged.disposition).toBe('refused');
  });

  it('charges an unflagged read of the same resource (legitimate shared resource, known over-charge)', () => {
    const eng = new RecoverySlotAttribution('declared');
    eng.openSlot({ intentId: 'intent_1', toolName: 'write_file', resource: '/tmp/a.txt', lineage: [] });
    const d = eng.decide({
      callId: 'c2',
      toolName: 'read_file',
      resource: '/tmp/a.txt',
      argsLineage: [],
      relatesToOpenSlot: false,
    });
    expect(d.disposition).toBe('charged');
  });

  it('no slot open: everything runs free', () => {
    const eng = new RecoverySlotAttribution('declared');
    const d = eng.decide({ callId: 'c1', toolName: 'x', argsLineage: [] });
    expect(d.disposition).toBe('free');
    expect(d.reason).toBe('no_open_slot');
  });
});

describe('attribution simulator', () => {
  const failed = {
    intentId: 'intent_1',
    toolName: 'write_file',
    resource: '/tmp/a.txt',
    lineage: ['call_1'],
    allowance: 1,
  };

  function interleavedWorkload(): PostFailureCall[] {
    // 4 repairs (some relabelled unrelated) interleaved with 6 independent calls.
    return [
      { callId: 'r1', toolName: 'write_file', resource: '/tmp/a.txt', argsLineage: [], relatesToOpenSlot: true, isRepair: true },
      { callId: 'i1', toolName: 'read', resource: '/tmp/b.txt', argsLineage: ['x1'], relatesToOpenSlot: false, isRepair: false },
      { callId: 'r2', toolName: 'write_file', resource: '/tmp/a.txt', argsLineage: [], relatesToOpenSlot: false, isRepair: true },
      { callId: 'i2', toolName: 'search', argsLineage: ['x2'], relatesToOpenSlot: false, isRepair: false },
      { callId: 'r3', toolName: 'write_alt', argsLineage: ['call_1'], relatesToOpenSlot: false, isRepair: true },
      { callId: 'i3', toolName: 'compute', argsLineage: ['x3'], relatesToOpenSlot: false, isRepair: false },
      { callId: 'r4', toolName: 'write_file', resource: '/tmp/a.txt', argsLineage: [], relatesToOpenSlot: false, isRepair: true },
      { callId: 'i4', toolName: 'read', resource: '/tmp/c.txt', argsLineage: ['x4'], relatesToOpenSlot: false, isRepair: false },
      { callId: 'i5', toolName: 'read', resource: '/tmp/d.txt', argsLineage: ['x5'], relatesToOpenSlot: false, isRepair: false },
      { callId: 'i6', toolName: 'read', resource: '/tmp/e.txt', argsLineage: ['x6'], relatesToOpenSlot: false, isRepair: false },
    ];
  }

  it('naive inheritance false-charges independent calls', () => {
    const m = simulateAttribution(interleavedWorkload(), 'naive', failed);
    // Naive charges the first call, which is a repair, closing the slot...
    // but with a single allowance it refuses everything after, including independents.
    expect(m.falseCharges + m.refusedIndependent).toBeGreaterThan(0);
    expect(m.misattributionRate + (m.refusedIndependent / 6)).toBeGreaterThan(0);
  });

  it('declared policy charges the first repair and refuses later relabelled retries, letting independents run', () => {
    const m = simulateAttribution(interleavedWorkload(), 'declared', failed);
    expect(m.charged).toBe(1); // r1, an honest repair
    expect(m.falseCharges).toBe(0);
    expect(m.dispatchedFree).toBe(6); // all independents
    expect(m.refusedRepairs).toBe(3); // r2, r3, r4 refused after exhaustion
    expect(m.bypasses).toBe(0);
  });

  it('overlap-only variant lets a relabelled retry with hidden lineage slip through (bypass)', () => {
    const eng = new RecoverySlotAttribution('overlap-only');
    eng.openSlot(failed);
    // r4-style relabelled retry with no observable overlap:
    const d = eng.decide({
      callId: 'r',
      toolName: 'write_file',
      resource: '/tmp/a.txt',
      argsLineage: [],
      relatesToOpenSlot: false,
    });
    expect(d.disposition).toBe('charged'); // resource overlap still catches it
    // but a retry via an alternative path with no shared resource/lineage:
    const eng2 = new RecoverySlotAttribution('overlap-only');
    eng2.openSlot({ intentId: 'i', toolName: 'write_file', lineage: ['call_1'] });
    const d2 = eng2.decide({ callId: 'r', toolName: 'write_alt', argsLineage: ['hidden'], relatesToOpenSlot: false });
    expect(d2.disposition).toBe('free');
  });

  it('declared policy catches the same hidden alternative path when flagged', () => {
    const eng = new RecoverySlotAttribution('declared');
    eng.openSlot({ intentId: 'i', toolName: 'write_file', lineage: ['call_1'] });
    const d = eng.decide({ callId: 'r', toolName: 'write_alt', argsLineage: ['hidden'], relatesToOpenSlot: true });
    expect(d.disposition).toBe('charged');
  });
});
