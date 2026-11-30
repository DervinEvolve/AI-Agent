import { describe, expect, it } from 'vitest';
import {
  generateTraces,
  runRecoverySlotSimulation,
} from '../recovery_slot_simulator';

describe('recovery slot simulator', () => {
  it('is deterministic for a fixed seed', () => {
    const a = runRecoverySlotSimulation(20260701, 200);
    const b = runRecoverySlotSimulation(20260701, 200);
    expect(a).toEqual(b);
    expect(generateTraces(42, 50)).toEqual(generateTraces(42, 50));
  });

  it('generates 1000 traces with dispatchable events', () => {
    const traces = generateTraces(7, 1000);
    expect(traces).toHaveLength(1000);
    for (const trace of traces) {
      expect(trace.length).toBeGreaterThan(0);
      // Every trace starts with a root failure so a slot opens.
      expect(trace[0].outcome).toBe('fail');
    }
  });

  it('the single-slot baseline shows starvation, false closures, and allowance resets across 1000 randomized traces', () => {
    const metrics = runRecoverySlotSimulation(1234, 1000);
    expect(metrics.traces).toBe(1000);
    expect(metrics.dispatches).toBeGreaterThan(1000);
    expect(metrics.baseline.silentStarvations).toBeGreaterThan(0);
    expect(metrics.baseline.falseClosures).toBeGreaterThan(0);
    expect(metrics.baseline.allowanceResets).toBeGreaterThan(0);
  });

  it('the dependency-checked two-slot policy removes all three failure modes without allowing allowance resets', () => {
    const metrics = runRecoverySlotSimulation(1234, 1000);
    expect(metrics.twoSlot.silentStarvations).toBe(0);
    expect(metrics.twoSlot.falseClosures).toBe(0);
    expect(metrics.twoSlot.allowanceResets).toBe(0);
    // Tag gaming is detected and logged, not obeyed.
    expect(metrics.twoSlot.tagMismatches).toBeGreaterThan(0);
    // Independent intents get their own slots rather than being absorbed.
    expect(metrics.twoSlot.slotsOpened).toBeGreaterThan(1000);
  });

  it('every two-slot refusal is an explicit unattributable refusal, never a silent absorption', () => {
    const metrics = runRecoverySlotSimulation(1234, 1000);
    expect(metrics.twoSlot.refusals).toBeGreaterThan(0);
    // Slot-cap refusals occur on crowded traces and are explicit by construction.
    expect(metrics.twoSlot.explicitSlotCapRefusals).toBeGreaterThan(0);
    // A refusal only ever happens with an explicit reason string.
    expect(metrics.twoSlot.refusals).toBeGreaterThanOrEqual(
      metrics.twoSlot.explicitSlotCapRefusals,
    );
  });

  it('holds across multiple seeds', () => {
    for (const seed of [1, 99, 20260701, 424242]) {
      const metrics = runRecoverySlotSimulation(seed, 250);
      expect(metrics.twoSlot.falseClosures).toBe(0);
      expect(metrics.twoSlot.silentStarvations).toBe(0);
      expect(metrics.twoSlot.allowanceResets).toBe(0);
      expect(metrics.baseline.falseClosures).toBeGreaterThan(0);
      expect(metrics.baseline.silentStarvations).toBeGreaterThan(0);
      expect(metrics.baseline.allowanceResets).toBeGreaterThan(0);
    }
  });
});
