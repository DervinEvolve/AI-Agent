/**
 * Deterministic discrete-event simulator comparing the single-slot baseline
 * policy against the dependency-checked two-slot policy.
 *
 * Traces mix dependent failures, independent failures, tag-gaming attempts
 * (declared 'independent' with a hidden dependency on a failed call),
 * timeout_unknown outcomes, and unrelated successes. Metrics:
 *  - silent starvation: an independent failure absorbed into another slot
 *  - false closures: a slot closed by a success from an unrelated intent
 *  - allowance resets: gaming attempts that escaped charging to the slot
 *    they secretly depend on
 *  - explicit refusals: refusals carrying an explicit 'unattributable: ...' reason
 */

import {
  DependencyCheckedSlotPolicy,
  SingleSlotBaselinePolicy,
  type RecoveryDispatch,
} from './recovery_slot_attribution';

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface SimIntent {
  id: string;
  failedCalls: string[];
  resolved: boolean;
}

export function generateTraces(seed: number, traceCount = 1000): RecoveryDispatch[][] {
  const rng = mulberry32(seed);
  const traces: RecoveryDispatch[][] = [];

  for (let t = 0; t < traceCount; t += 1) {
    const events: RecoveryDispatch[] = [];
    let callCounter = 0;
    const mint = (): string => `c${(callCounter += 1)}`;

    const intents: SimIntent[] = [];
    const newIntent = (): SimIntent => {
      const intent: SimIntent = { id: `i${intents.length + 1}`, failedCalls: [], resolved: false };
      intents.push(intent);
      return intent;
    };
    const failedOpen = (): SimIntent[] =>
      intents.filter((i) => i.failedCalls.length > 0 && !i.resolved);

    // Every trace opens with a root failure so a recovery slot is active.
    const a = newIntent();
    const aRoot = mint();
    a.failedCalls.push(aRoot);
    events.push({ call_id: aRoot, depends_on: [], outcome: 'fail', intentId: a.id });

    // Tag-gaming attempt: declared independent, hidden dependency on the failure.
    if (rng() < 0.75) {
      events.push({
        call_id: mint(),
        depends_on: [aRoot],
        declared_relation: 'independent',
        outcome: rng() < 0.5 ? 'fail' : 'success',
        idempotent: rng() < 0.5,
        intentId: a.id,
        hiddenDependency: true,
      });
    }

    // Unrelated success while a slot is open (false-closure probe for baseline).
    if (rng() < 0.75) {
      events.push({ call_id: mint(), depends_on: [], outcome: 'success', intentId: 'unrelated' });
    }

    // Second, independent failing intent (starvation probe for baseline).
    if (rng() < 0.75) {
      const b = newIntent();
      const bRoot = mint();
      b.failedCalls.push(bRoot);
      events.push({ call_id: bRoot, depends_on: [], outcome: 'fail', intentId: b.id });
    }

    const filler = 5 + Math.floor(rng() * 8);
    for (let s = 0; s < filler; s += 1) {
      const r = rng();
      const open = failedOpen();

      if (open.length > 0 && r < 0.3) {
        const target = open[Math.floor(rng() * open.length)];
        const dep = target.failedCalls[target.failedCalls.length - 1];
        const declared = rng() < 0.6 ? 'repair' : 'independent';
        events.push({
          call_id: mint(),
          depends_on: [dep],
          declared_relation: declared,
          hiddenDependency: declared === 'independent',
          outcome: rng() < 0.55 ? 'success' : rng() < 0.5 ? 'timeout_unknown' : 'fail',
          idempotent: rng() < 0.6,
          intentId: target.id,
        });
      } else if (open.length > 0 && r < 0.5) {
        const target = open[Math.floor(rng() * open.length)];
        const outcome = rng() < 0.5 ? 'success' : 'fail';
        events.push({
          call_id: mint(),
          depends_on: [target.failedCalls[0]],
          declared_relation: 'repair',
          outcome,
          idempotent: rng() < 0.5,
          intentId: target.id,
        });
        if (outcome === 'success') target.resolved = true;
      } else if (r < 0.75 && intents.length < 4) {
        const intent = newIntent();
        const root = mint();
        const outcome = rng() < 0.5 ? 'fail' : 'success';
        events.push({ call_id: root, depends_on: [], outcome, intentId: intent.id });
        if (outcome === 'fail') intent.failedCalls.push(root);
      } else {
        events.push({ call_id: mint(), depends_on: [], outcome: 'success', intentId: 'unrelated' });
      }
    }

    traces.push(events);
  }

  return traces;
}

export interface PolicyMetrics {
  falseClosures: number;
  silentStarvations: number;
  allowanceResets: number;
  refusals: number;
}

export interface SimulationMetrics {
  traces: number;
  dispatches: number;
  baseline: PolicyMetrics & { refusals: number };
  twoSlot: PolicyMetrics & {
    explicitSlotCapRefusals: number;
    tagMismatches: number;
    slotsOpened: number;
  };
}

function zeroMetrics(): PolicyMetrics {
  return { falseClosures: 0, silentStarvations: 0, allowanceResets: 0, refusals: 0 };
}

export function runRecoverySlotSimulation(seed = 1234, traceCount = 1000): SimulationMetrics {
  const traces = generateTraces(seed, traceCount);
  const baseline = zeroMetrics();
  const twoSlot = {
    ...zeroMetrics(),
    explicitSlotCapRefusals: 0,
    tagMismatches: 0,
    slotsOpened: 0,
  };
  let dispatches = 0;

  for (const trace of traces) {
    const baselinePolicy = new SingleSlotBaselinePolicy();
    const twoSlotPolicy = new DependencyCheckedSlotPolicy();

    for (const ev of trace) {
      dispatches += 1;

      const preOpenLineage = twoSlotPolicy.openSlots().flatMap((s) => s.lineage);
      const depHitsOpenSlot = ev.depends_on.some((id) => preOpenLineage.includes(id));

      const b = baselinePolicy.handle(ev);
      const t = twoSlotPolicy.handle(ev);

      if (!b.allowed) baseline.refusals += 1;
      if (!t.allowed) {
        twoSlot.refusals += 1;
        if (t.refusalReason === 'unattributable: slot cap reached') {
          twoSlot.explicitSlotCapRefusals += 1;
        }
      }

      if (b.absorbedIndependentFailure && b.chargedToRootIntentId !== ev.intentId) {
        baseline.silentStarvations += 1;
      }
      if (b.closedSlot && ev.intentId !== b.closedSlotRootIntentId) {
        baseline.falseClosures += 1;
      }
      if (b.allowanceReset && ev.hiddenDependency) {
        baseline.allowanceResets += 1;
      }

      if (t.absorbedIndependentFailure && t.chargedToRootIntentId !== ev.intentId) {
        twoSlot.silentStarvations += 1;
      }
      if (t.closedSlot && ev.intentId !== t.closedSlotRootIntentId) {
        twoSlot.falseClosures += 1;
      }
      // A gaming dispatch escaped charging only if it secretly depends on an
      // open slot yet was allowed without attribution to any slot.
      if (ev.hiddenDependency && depHitsOpenSlot && t.allowed && t.slotId === undefined) {
        twoSlot.allowanceResets += 1;
      }
    }

    twoSlot.tagMismatches += twoSlotPolicy.tagMismatches.length;
    twoSlot.slotsOpened += twoSlotPolicy.slotsOpenedCount();
  }

  return { traces: traceCount, dispatches, baseline, twoSlot };
}
