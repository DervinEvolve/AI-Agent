import { describe, expect, it } from 'vitest';
import { RecoverySlotAttribution } from '../recovery_slot_attribution';

describe('RecoverySlotAttribution policy behavior', () => {
  const openDefault = () => {
    const eng = new RecoverySlotAttribution('declared');
    eng.openSlot({
      intentId: 'intent_42',
      toolName: 'write_file',
      resource: '/tmp/target.txt',
      lineage: ['call_1'],
    });
    return eng;
  };

  it('refuses further charged calls once the allowance is exhausted, naming the slot intent', () => {
    const eng = openDefault();

    const first = eng.decide({
      callId: 'c2',
      toolName: 'write_file',
      resource: '/tmp/target.txt',
      argsLineage: [],
      relatesToOpenSlot: true,
    });
    expect(first.disposition).toBe('charged');
    expect(first.allowanceRemaining).toBe(0);

    const second = eng.decide({
      callId: 'c3',
      toolName: 'write_file',
      resource: '/tmp/target.txt',
      argsLineage: [],
      relatesToOpenSlot: true,
    });
    expect(second.disposition).toBe('refused');
    expect(second.intentId).toBe('intent_42');
    expect(second.allowanceRemaining).toBe(0);
  });

  it('refuses a relabelled retry (unflagged, overlapping resource) after exhaustion', () => {
    const eng = openDefault();

    eng.decide({
      callId: 'c2',
      toolName: 'write_file',
      resource: '/tmp/target.txt',
      argsLineage: [],
      relatesToOpenSlot: true,
    });

    // Adversarial: retry of the failed resource, declared unrelated.
    const sneaky = eng.decide({
      callId: 'c3',
      toolName: 'write_file',
      resource: '/tmp/target.txt',
      argsLineage: [],
      relatesToOpenSlot: false,
    });
    expect(sneaky.disposition).toBe('refused');
    expect(sneaky.intentId).toBe('intent_42');
  });

  it('still dispatches unflagged, no-overlap calls after the allowance is exhausted', () => {
    const eng = openDefault();

    eng.decide({
      callId: 'c2',
      toolName: 'write_file',
      resource: '/tmp/target.txt',
      argsLineage: [],
      relatesToOpenSlot: true,
    });

    const independent = eng.decide({
      callId: 'c3',
      toolName: 'read_file',
      resource: '/tmp/other.txt',
      argsLineage: ['call_77'],
      relatesToOpenSlot: false,
    });
    expect(independent.disposition).toBe('free');
    expect(independent.allowanceRemaining).toBe(0);
    expect(independent.reclassified).toBe(false);
  });

  it('lets a free call run without consuming the allowance', () => {
    const eng = openDefault();

    const free = eng.decide({
      callId: 'c2',
      toolName: 'read_file',
      resource: '/tmp/unrelated.txt',
      argsLineage: ['call_99'],
      relatesToOpenSlot: false,
    });
    expect(free.disposition).toBe('free');
    expect(free.allowanceRemaining).toBe(1);

    // The allowance was untouched, so a genuine repair is still chargeable.
    const repair = eng.decide({
      callId: 'c3',
      toolName: 'write_file',
      resource: '/tmp/target.txt',
      argsLineage: [],
      relatesToOpenSlot: true,
    });
    expect(repair.disposition).toBe('charged');
    expect(repair.allowanceRemaining).toBe(0);
  });

  it('grows the slot lineage from a charged call, catching two-hop retries', () => {
    const eng = openDefault();

    // Flagged (declared related) call with fresh lineage: charged conservatively,
    // and its lineage tokens should join the slot's chain.
    const charged = eng.decide({
      callId: 'c2',
      toolName: 'edit_file',
      argsLineage: ['token_x'],
      relatesToOpenSlot: true,
    });
    expect(charged.disposition).toBe('charged');

    // A later call built from the charged call's arguments, declared unrelated:
    // the overlap check must still catch it via the grown lineage chain.
    const twoHop = eng.decide({
      callId: 'c3',
      toolName: 'edit_file',
      argsLineage: ['token_x'],
      relatesToOpenSlot: false,
    });
    expect(twoHop.disposition).toBe('refused'); // allowance (1) already consumed
    expect(twoHop.reclassified).toBe(true);
  });
});
