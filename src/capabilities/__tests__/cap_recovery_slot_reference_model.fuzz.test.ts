/**
 * Stateful property-based fuzzing of the recovery-slot reference model,
 * Hypothesis RuleBasedStateMachine style, using a deterministic seeded PRNG
 * (fast-check is not a dependency, so the command generator is hand-rolled and
 * fully reproducible per seed).
 *
 * Invariants checked after every step:
 *  I1 allowance stays within [0, initialAllowance]; reconciliations bounded.
 *  I2 at most one slot exists; while a slot stays open its call_id never changes.
 *  I3 charged == number of admitted attributed dispatches (exactly 1 per
 *     admission, never fractional, never double-charged).
 *  I4 blocked dispatches consume no allowance and mutate no state.
 *  I5 exhausted allowance blocks every tool_call / delegate_task dispatch.
 *  I6 AmbiguousSpecError leaves state unchanged (the model never guesses).
 */
import { describe, it, expect } from 'vitest';
import {
  RecoverySlotMachine,
  AmbiguousSpecError,
  DispatchRequest,
  DispatchOutcomeReport,
  ReportedOutcome,
  DEFAULT_INITIAL_ALLOWANCE,
  DEFAULT_MAX_RECONCILIATIONS_PER_SLOT,
} from '../cap_recovery_slot_reference_model';

function mulberry32(seed: number): () => number {
  let a = seed;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TOOLS = ['alpha', 'beta', 'gamma'] as const;
const OUTCOMES: readonly ReportedOutcome[] = [
  'success',
  'known_error',
  'timeout',
  'invalid_args',
  'unknown',
];

function snapshotJson(m: RecoverySlotMachine): string {
  return JSON.stringify(m.snapshot());
}

describe('recovery slot reference model — stateful fuzz', () => {
  const SEEDS = 300;
  for (let seed = 1; seed <= SEEDS; seed++) {
    it(`seed ${seed}`, () => {
      const rng = mulberry32(seed);
      const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)];
      const m = new RecoverySlotMachine();
      let expectedCharged = 0;
      let callSeq = 0;
      const steps = 12 + Math.floor(rng() * 24);

      for (let step = 0; step < steps; step++) {
        const before = snapshotJson(m);
        const slotBefore = m.getSlot();
        const callId = `c${callSeq++}`;
        const roll = rng();

        let req: DispatchRequest;
        let report: DispatchOutcomeReport | null = null;

        if (roll < 0.08) {
          req = { kind: 'final_answer', callId };
        } else if (roll < 0.18) {
          const tool = m.getTimedOutNonIdempotentTool() ?? pick(TOOLS);
          req = { kind: 'recall', callId, toolName: tool };
          report = {
            callId,
            toolName: tool,
            outcome: rng() < 0.8 ? 'unknown' : pick(OUTCOMES),
            isRecall: true,
          };
        } else if (roll < 0.32) {
          const tool = pick(TOOLS);
          req = { kind: 'tool_call', callId, toolName: tool, idempotent: true, isReconciliation: true };
          report = { callId, toolName: tool, outcome: pick(OUTCOMES), idempotent: true, isReconciliation: true };
        } else if (roll < 0.42) {
          const tool = pick(TOOLS);
          req = { kind: 'delegate_task', callId, toolName: tool, isChildDelegate: true };
          report = { callId, toolName: tool, outcome: pick(OUTCOMES), isChildDelegate: true };
        } else {
          const tool = pick(TOOLS);
          const idempotent = rng() < 0.5;
          req = { kind: 'tool_call', callId, toolName: tool, idempotent };
          report = { callId, toolName: tool, outcome: pick(OUTCOMES), idempotent };
        }

        let decision;
        try {
          decision = m.admit(req);
        } catch (e) {
          // I6: ambiguous transitions never mutate state.
          expect(e).toBeInstanceOf(AmbiguousSpecError);
          expect(snapshotJson(m)).toBe(before);
          continue;
        }

        if (!decision.admitted) {
          // I4: blocked dispatches consume nothing and mutate nothing.
          expect(decision.allowanceCost).toBe(0);
          expect(m.stats.charged).toBe(expectedCharged);
          expect(snapshotJson(m)).toBe(before);
          continue;
        }

        if (decision.allowanceCost === 1) {
          expectedCharged += 1;
        }
        // I3: charged exactly once per admitted attributed dispatch.
        expect(m.stats.charged).toBe(expectedCharged);

        if (report !== null) {
          try {
            m.report(report);
          } catch (e) {
            // I6: only the recall-definitive-outcome ambiguity can fire here,
            // and it costs 0 and mutates nothing.
            expect(e).toBeInstanceOf(AmbiguousSpecError);
            expect(snapshotJson(m)).toBe(before);
            continue;
          }
        }

        // I1: bounded allowance and reconciliation count.
        const slot = m.getSlot();
        if (slot !== null) {
          expect(slot.allowanceRemaining).toBeGreaterThanOrEqual(0);
          expect(slot.allowanceRemaining).toBeLessThanOrEqual(DEFAULT_INITIAL_ALLOWANCE);
          expect(slot.reconciliationsAttempted).toBeLessThanOrEqual(DEFAULT_MAX_RECONCILIATIONS_PER_SLOT);
        }

        // I2: while a slot remains open its identity never changes.
        if (slotBefore !== null && slot !== null) {
          expect(slot.callId).toBe(slotBefore.callId);
        }

        // I5: exhausted allowance blocks every dispatch (final answer and
        // recall excepted — recall is a read, not a dispatch).
        if (m.isExhausted()) {
          const probe = m.admit({
            kind: 'tool_call',
            callId: `probe_${step}`,
            toolName: 'alpha',
            idempotent: true,
          });
          expect(probe.admitted).toBe(false);
          expect(probe.blockedReason).toBe('exhausted');
          expect(m.stats.charged).toBe(expectedCharged);
        }
      }

      // Final cross-check of the accounting invariant.
      expect(m.stats.charged).toBe(expectedCharged);
      expect(m.stats.admitted + m.stats.blocked).toBeGreaterThan(0);
    });
  }
});
