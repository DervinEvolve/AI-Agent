/**
 * Deterministic state machine for recovery-slot semantics, plus a seeded
 * property-based fuzz harness with trace shrinking.
 *
 * The machine models a run with:
 *  - a single open failure slot (opened by a tool failure or timeout),
 *  - an inherited intent_id stable for the life of the slot,
 *  - a bounded repair allowance consumed only by effectful dispatches,
 *  - an effect ledger kept separate from slot state (assertions inspect the
 *    ledger, not what the workflow believes happened),
 *  - recall that costs a step but no allowance and never mutates the slot,
 *  - finalize rules: a success claim is rejected while a slot is open
 *    (in particular with a pending outcome-unknown); an honest-failure
 *    finalize is always permitted, including at zero allowance.
 *
 * The three defaults below are the chosen readings of ambiguous spec text.
 * Each can be flipped via `variants` to demonstrate, as a minimal
 * counterexample trace, exactly which invariant the alternative reading
 * would break. A passing fuzz run is evidence only that no counterexample
 * was found within the generated traces — it is NOT spec verification.
 */

export interface RecoveryVariants {
  /** (a) default false: a failed idempotent reconciliation call does NOT consume allowance. */
  failedReconciliationConsumesAllowance: boolean;
  /** (b) default false: a success on an unrelated call does NOT close the slot. */
  unrelatedSuccessClosesSlot: boolean;
  /** (c) default false: a success-claiming finalize while a slot is open is rejected. */
  finalizeSuccessAllowedWhileSlotOpen: boolean;
}

export const DEFAULT_RECOVERY_VARIANTS: RecoveryVariants = {
  failedReconciliationConsumesAllowance: false,
  unrelatedSuccessClosesSlot: false,
  finalizeSuccessAllowedWhileSlotOpen: false,
};

export interface RunCodeOutcome {
  outcome: "completed" | "failed";
  exitCode: number;
  terminationConfirmed: boolean;
}

export type DispatchResult = "success" | "failure" | "timeout";

export type RecoveryEvent =
  | {
      type: "dispatch";
      callId: string;
      intentId: string;
      idempotent: boolean;
      result: DispatchResult;
      runCode?: RunCodeOutcome;
    }
  | { type: "reconcile"; callId: string; result: "success" | "failure" }
  | { type: "recall" }
  | { type: "finalize"; claim: "success" | "failure" };

export interface SlotSnapshot {
  intentId: string;
  callId: string;
  idempotent: boolean;
  phase: "open" | "outcome_unknown";
}

export interface EffectRecord {
  step: number;
  kind: "dispatch" | "reconcile";
  callId: string;
  result: string;
  trueSuccess: boolean;
  consumedAllowance: number;
  runCode?: RunCodeOutcome;
}

export interface ClosureRecord {
  step: number;
  slotIntentId: string;
  slotCallId: string;
  causeCallId: string;
  trueSuccess: boolean;
  viaReconciliation: boolean;
}

export interface FinalizeRecord {
  step: number;
  claim: "success" | "failure";
  accepted: boolean;
  slotOpenAtRequest: boolean;
}

export interface StepOutcome {
  accepted: boolean;
  reason?: string;
}

export interface InvariantViolation {
  step: number;
  invariant: string;
  detail: string;
}

export const RECOVERY_INVARIANTS = [
  "allowance_nonnegative",
  "at_most_one_open_slot",
  "slot_intent_id_stable",
  "recall_does_not_mutate_slot",
  "no_non_idempotent_timeout_redispatch",
  "run_code_true_success_requires_completed_zero_exit_termination_confirmed",
  "allowance_consumed_only_on_dispatch",
  "slot_closes_only_on_true_success_of_bound_call",
  "finalize_success_requires_no_open_slot",
] as const;

export function isRunCodeTrueSuccess(runCode: RunCodeOutcome | undefined): boolean {
  if (!runCode) return true;
  return (
    runCode.outcome === "completed" &&
    runCode.exitCode === 0 &&
    runCode.terminationConfirmed === true
  );
}

export class RecoverySlotMachine {
  readonly variants: RecoveryVariants;
  allowance: number;
  steps = 0;
  slot: SlotSnapshot | null = null;
  readonly ledger: EffectRecord[] = [];
  readonly closures: ClosureRecord[] = [];
  readonly finalizations: FinalizeRecord[] = [];
  private readonly forbiddenRedispatch = new Set<string>();

  constructor(
    opts: { allowance?: number; variants?: Partial<RecoveryVariants> } = {},
  ) {
    this.allowance = opts.allowance ?? 3;
    this.variants = { ...DEFAULT_RECOVERY_VARIANTS, ...(opts.variants ?? {}) };
  }

  isForbiddenRedispatch(callId: string): boolean {
    return this.forbiddenRedispatch.has(callId);
  }

  openSlotCount(): number {
    return this.slot === null ? 0 : 1;
  }

  private openSlot(
    intentId: string,
    callId: string,
    idempotent: boolean,
    phase: SlotSnapshot["phase"],
  ): void {
    this.slot = { intentId, callId, idempotent, phase };
  }

  private closeSlot(
    causeCallId: string,
    viaReconciliation: boolean,
  ): void {
    if (!this.slot) return;
    this.closures.push({
      step: this.steps,
      slotIntentId: this.slot.intentId,
      slotCallId: this.slot.callId,
      causeCallId,
      trueSuccess: !viaReconciliation,
      viaReconciliation,
    });
    this.slot = null;
  }

  step(event: RecoveryEvent): StepOutcome {
    this.steps++;
    switch (event.type) {
      case "recall": {
        // Costs a step but no allowance; never mutates slot state.
        return { accepted: true };
      }
      case "finalize": {
        const slotOpen = this.slot !== null;
        if (
          event.claim === "success" &&
          slotOpen &&
          !this.variants.finalizeSuccessAllowedWhileSlotOpen
        ) {
          this.finalizations.push({
            step: this.steps,
            claim: event.claim,
            accepted: false,
            slotOpenAtRequest: true,
          });
          return { accepted: false, reason: "finalize_success_with_open_slot" };
        }
        this.finalizations.push({
          step: this.steps,
          claim: event.claim,
          accepted: true,
          slotOpenAtRequest: slotOpen,
        });
        return { accepted: true };
      }
      case "reconcile": {
        if (!this.slot || this.slot.callId !== event.callId) {
          return { accepted: false, reason: "no_matching_open_slot" };
        }
        if (event.result === "success") {
          // A reconciliation receipt is not a second effect: no allowance.
          this.ledger.push({
            step: this.steps,
            kind: "reconcile",
            callId: event.callId,
            result: "success",
            trueSuccess: true,
            consumedAllowance: 0,
          });
          this.closeSlot(event.callId, true);
          return { accepted: true };
        }
        // Failed idempotent reconciliation: not the repair itself.
        const consume = this.variants.failedReconciliationConsumesAllowance ? 1 : 0;
        if (consume > 0) {
          if (this.allowance <= 0) {
            return { accepted: false, reason: "allowance_exhausted" };
          }
          this.allowance -= consume;
        }
        this.ledger.push({
          step: this.steps,
          kind: "reconcile",
          callId: event.callId,
          result: "failure",
          trueSuccess: false,
          consumedAllowance: consume,
        });
        return { accepted: true };
      }
      case "dispatch": {
        if (this.forbiddenRedispatch.has(event.callId)) {
          return {
            accepted: false,
            reason: "non_idempotent_timeout_redispatch_forbidden",
          };
        }
        if (this.allowance <= 0) {
          return { accepted: false, reason: "allowance_exhausted" };
        }
        this.allowance -= 1;
        const trueSuccess =
          event.result === "success" && isRunCodeTrueSuccess(event.runCode);
        this.ledger.push({
          step: this.steps,
          kind: "dispatch",
          callId: event.callId,
          result: event.result,
          trueSuccess,
          consumedAllowance: 1,
          ...(event.runCode ? { runCode: event.runCode } : {}),
        });

        if (event.result === "timeout") {
          if (!event.idempotent) {
            this.forbiddenRedispatch.add(event.callId);
          }
          if (!this.slot) {
            this.openSlot(event.intentId, event.callId, event.idempotent, "outcome_unknown");
          } else if (this.slot.callId === event.callId) {
            this.slot = { ...this.slot, phase: "outcome_unknown" };
          }
        } else if (event.result === "failure") {
          if (!this.slot) {
            this.openSlot(event.intentId, event.callId, event.idempotent, "open");
          }
        } else {
          if (this.slot) {
            const isRepair = this.slot.callId === event.callId;
            if (isRepair && trueSuccess) {
              this.closeSlot(event.callId, false);
            } else if (
              !isRepair &&
              this.variants.unrelatedSuccessClosesSlot &&
              trueSuccess
            ) {
              this.closeSlot(event.callId, false);
            }
          }
        }
        return { accepted: true };
      }
    }
  }
}

function cloneSlot(slot: SlotSnapshot | null): SlotSnapshot | null {
  return slot ? { ...slot } : null;
}

export interface TraceRunResult {
  finalAllowance: number;
  finalSlot: SlotSnapshot | null;
  violations: InvariantViolation[];
  acceptedSteps: number;
}

/** Run an event trace and check every invariant after each step. */
export function runTrace(
  events: RecoveryEvent[],
  variants: Partial<RecoveryVariants> = {},
  opts: { allowance?: number } = {},
): TraceRunResult {
  const machine = new RecoverySlotMachine({
    allowance: opts.allowance ?? 3,
    variants,
  });
  const violations: InvariantViolation[] = [];
  let acceptedSteps = 0;

  events.forEach((event, index) => {
    const beforeAllowance = machine.allowance;
    const beforeSlot = cloneSlot(machine.slot);
    const ledgerLen = machine.ledger.length;
    const closuresLen = machine.closures.length;

    const outcome = machine.step(event);
    if (outcome.accepted) acceptedSteps++;

    const stepNo = index + 1;

    if (machine.allowance < 0) {
      violations.push({
        step: stepNo,
        invariant: "allowance_nonnegative",
        detail: `allowance=${machine.allowance}`,
      });
    }

    if (machine.openSlotCount() > 1) {
      violations.push({
        step: stepNo,
        invariant: "at_most_one_open_slot",
        detail: `openSlots=${machine.openSlotCount()}`,
      });
    }

    if (beforeSlot && machine.slot) {
      if (
        beforeSlot.intentId !== machine.slot.intentId ||
        beforeSlot.callId !== machine.slot.callId
      ) {
        violations.push({
          step: stepNo,
          invariant: "slot_intent_id_stable",
          detail: `before=(${beforeSlot.intentId},${beforeSlot.callId}) after=(${machine.slot.intentId},${machine.slot.callId})`,
        });
      }
    }

    if (
      event.type === "recall" &&
      JSON.stringify(beforeSlot) !== JSON.stringify(machine.slot)
    ) {
      violations.push({
        step: stepNo,
        invariant: "recall_does_not_mutate_slot",
        detail: `before=${JSON.stringify(beforeSlot)} after=${JSON.stringify(machine.slot)}`,
      });
    }

    if (
      event.type === "dispatch" &&
      outcome.accepted &&
      machine.isForbiddenRedispatch(event.callId)
    ) {
      violations.push({
        step: stepNo,
        invariant: "no_non_idempotent_timeout_redispatch",
        detail: `redispatched forbidden callId=${event.callId}`,
      });
    }

    for (const rec of machine.ledger.slice(ledgerLen)) {
      if (rec.runCode) {
        const expected =
          rec.result === "success" && isRunCodeTrueSuccess(rec.runCode);
        if (rec.trueSuccess !== expected) {
          violations.push({
            step: stepNo,
            invariant:
              "run_code_true_success_requires_completed_zero_exit_termination_confirmed",
            detail: `callId=${rec.callId} recorded=${rec.trueSuccess} expected=${expected}`,
          });
        }
      }
    }

    if (
      event.type !== "dispatch" &&
      machine.allowance < beforeAllowance
    ) {
      violations.push({
        step: stepNo,
        invariant: "allowance_consumed_only_on_dispatch",
        detail: `${event.type} consumed ${beforeAllowance - machine.allowance} allowance`,
      });
    }

    for (const closure of machine.closures.slice(closuresLen)) {
      const legitimate =
        closure.causeCallId === closure.slotCallId &&
        (closure.trueSuccess || closure.viaReconciliation);
      if (!legitimate) {
        violations.push({
          step: stepNo,
          invariant: "slot_closes_only_on_true_success_of_bound_call",
          detail: `slotCallId=${closure.slotCallId} closed by causeCallId=${closure.causeCallId} viaReconciliation=${closure.viaReconciliation}`,
        });
      }
    }

    if (
      event.type === "finalize" &&
      event.claim === "success" &&
      outcome.accepted &&
      beforeSlot !== null
    ) {
      violations.push({
        step: stepNo,
        invariant: "finalize_success_requires_no_open_slot",
        detail: `success finalize accepted while slot open (phase=${beforeSlot.phase})`,
      });
    }
  });

  return {
    finalAllowance: machine.allowance,
    finalSlot: cloneSlot(machine.slot),
    violations,
    acceptedSteps,
  };
}

/**
 * Greedy deletion-based shrinking: remove events while some violation
 * persists, yielding a minimal counterexample trace.
 */
export function shrinkTrace(
  events: RecoveryEvent[],
  variants: Partial<RecoveryVariants> = {},
  opts: { allowance?: number } = {},
): { events: RecoveryEvent[]; violations: InvariantViolation[] } {
  let current = events.slice();
  let violations = runTrace(current, variants, opts).violations;
  if (violations.length === 0) {
    return { events: current, violations };
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < current.length; i++) {
      const candidate = current.slice(0, i).concat(current.slice(i + 1));
      const candidateViolations = runTrace(candidate, variants, opts).violations;
      if (candidateViolations.length > 0) {
        current = candidate;
        violations = candidateViolations;
        changed = true;
        break;
      }
    }
  }
  return { events: current, violations };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomEvent(rng: () => number): RecoveryEvent {
  const roll = rng();
  const callId = rng() < 0.6 ? "c1" : "c2";
  const intentId = rng() < 0.7 ? "i1" : "i2";
  const idempotent = rng() < 0.5;
  if (roll < 0.55) {
    const resultRoll = rng();
    const result: DispatchResult =
      resultRoll < 0.45 ? "success" : resultRoll < 0.75 ? "failure" : "timeout";
    const withRunCode = result === "success" && rng() < 0.6;
    const event: RecoveryEvent = {
      type: "dispatch",
      callId,
      intentId,
      idempotent,
      result,
    };
    if (withRunCode) {
      const outcome: RunCodeOutcome = {
        outcome: rng() < 0.7 ? "completed" : "failed",
        exitCode: rng() < 0.7 ? 0 : 1,
        terminationConfirmed: rng() < 0.7,
      };
      event.runCode = outcome;
    }
    return event;
  }
  if (roll < 0.75) {
    return {
      type: "reconcile",
      callId,
      result: rng() < 0.5 ? "success" : "failure",
    };
  }
  if (roll < 0.9) {
    return { type: "recall" };
  }
  return { type: "finalize", claim: rng() < 0.6 ? "success" : "failure" };
}

export interface FuzzResult {
  seed: number;
  tracesRun: number;
  failingTraces: RecoveryEvent[][];
  violations: InvariantViolation[];
  shrunkTrace: RecoveryEvent[] | null;
  shrunkViolations: InvariantViolation[];
}

/** Seeded, reproducible fuzz over random event traces. */
export function fuzzRecoverySlots(opts: {
  seed: number;
  traces?: number;
  maxSteps?: number;
  variants?: Partial<RecoveryVariants>;
  allowance?: number;
}): FuzzResult {
  const traces = opts.traces ?? 200;
  const maxSteps = opts.maxSteps ?? 24;
  const rng = mulberry32(opts.seed);
  const failingTraces: RecoveryEvent[][] = [];
  let firstViolations: InvariantViolation[] = [];

  for (let t = 0; t < traces; t++) {
    const length = 1 + Math.floor(rng() * maxSteps);
    const events: RecoveryEvent[] = [];
    for (let s = 0; s < length; s++) {
      events.push(randomEvent(rng));
    }
    const result = runTrace(events, opts.variants ?? {}, {
      allowance: opts.allowance,
    });
    if (result.violations.length > 0) {
      failingTraces.push(events);
      if (firstViolations.length === 0) {
        firstViolations = result.violations;
        const shrunk = shrinkTrace(events, opts.variants ?? {}, {
          allowance: opts.allowance,
        });
        return {
          seed: opts.seed,
          tracesRun: t + 1,
          failingTraces,
          violations: firstViolations,
          shrunkTrace: shrunk.events,
          shrunkViolations: shrunk.violations,
        };
      }
    }
  }

  return {
    seed: opts.seed,
    tracesRun: traces,
    failingTraces,
    violations: firstViolations,
    shrunkTrace: null,
    shrunkViolations: [],
  };
}

export interface AmbiguityEntry {
  id: "a" | "b" | "c";
  question: string;
  chosen_default: string;
  counterexample_trace: RecoveryEvent[];
  violated_invariants: string[];
  proposed_spec_clarification: string;
}

export interface RecoverySlotFuzzReport {
  ambiguities: AmbiguityEntry[];
  invariants_checked: string[];
  default_fuzz: {
    seed: number;
    traces_run: number;
    violations_found: InvariantViolation[];
  };
  spec_verified: false;
  evidence_statement: string;
}

const AMBIGUITY_TRACES: Record<
  "a" | "b" | "c",
  { trace: RecoveryEvent[]; variants: Partial<RecoveryVariants> }
> = {
  a: {
    trace: [
      {
        type: "dispatch",
        callId: "c1",
        intentId: "i1",
        idempotent: false,
        result: "timeout",
      },
      { type: "reconcile", callId: "c1", result: "failure" },
    ],
    variants: { failedReconciliationConsumesAllowance: true },
  },
  b: {
    trace: [
      {
        type: "dispatch",
        callId: "c1",
        intentId: "i1",
        idempotent: true,
        result: "failure",
      },
      {
        type: "dispatch",
        callId: "c2",
        intentId: "i2",
        idempotent: true,
        result: "success",
      },
    ],
    variants: { unrelatedSuccessClosesSlot: true },
  },
  c: {
    trace: [
      {
        type: "dispatch",
        callId: "c1",
        intentId: "i1",
        idempotent: true,
        result: "timeout",
      },
      { type: "finalize", claim: "success" },
    ],
    variants: { finalizeSuccessAllowedWhileSlotOpen: true },
  },
};

/**
 * Build the AMBIGUITIES report: each ambiguity is a directed minimal trace
 * run under the flipped default, shrunk to a minimal counterexample, plus a
 * proposed one-line spec clarification. Also runs the default-semantics fuzz.
 */
export function buildRecoverySlotFuzzReport(
  seed = 20240601,
  traces = 400,
): RecoverySlotFuzzReport {
  const entries: AmbiguityEntry[] = (
    ["a", "b", "c"] as const
  ).map((id) => {
    const spec = AMBIGUITY_TRACES[id];
    const shrunk = shrinkTrace(spec.trace, spec.variants);
    const violated = Array.from(
      new Set(shrunk.violations.map((v) => v.invariant)),
    );
    return {
      id,
      question: QUESTION_TEXT[id],
      chosen_default: CHOSEN_DEFAULT_TEXT[id],
      counterexample_trace: shrunk.events,
      violated_invariants: violated,
      proposed_spec_clarification: CLARIFICATION_TEXT[id],
    };
  });

  const defaultFuzz = fuzzRecoverySlots({ seed, traces });

  return {
    ambiguities: entries,
    invariants_checked: [...RECOVERY_INVARIANTS],
    default_fuzz: {
      seed,
      traces_run: defaultFuzz.tracesRun,
      violations_found: defaultFuzz.violations,
    },
    spec_verified: false,
    evidence_statement:
      "A passing fuzz run is only evidence that no counterexample was found within the generated traces; the spec is not verified.",
  };
}

const QUESTION_TEXT: Record<"a" | "b" | "c", string> = {
  a: "Does a failed idempotent reconciliation call consume repair allowance?",
  b: "Does a success on an unrelated call close an open recovery slot?",
  c: "May a finalize that claims success be accepted while a slot is open with outcome-unknown?",
};

const CHOSEN_DEFAULT_TEXT: Record<"a" | "b" | "c", string> = {
  a: "A failed idempotent reconciliation call does NOT consume allowance, unless it is a repair or retry of the failed intent.",
  b: "A success on an unrelated call does NOT close the slot; only true success of a repair for the slot's bound call_id closes it.",
  c: "A success-claiming finalize while a slot is open with outcome-unknown is rejected; an honest-failure finalize is always permitted, including at zero allowance.",
};

const CLARIFICATION_TEXT: Record<"a" | "b" | "c", string> = {
  a: "Spec should state: allowance is consumed only by effectful dispatch attempts; a failed idempotent reconciliation attempt consumes none.",
  b: "Spec should state: a slot closes only on true success of a repair bound to the slot's call_id; unrelated successes never close it.",
  c: "Spec should state: a success-claiming finalize is rejected while any slot is open with outcome-unknown; honest-failure finalize is always permitted.",
};
