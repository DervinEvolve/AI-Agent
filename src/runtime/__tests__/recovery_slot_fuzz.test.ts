import { describe, expect, it } from "vitest";
import {
  buildRecoverySlotFuzzReport,
  fuzzRecoverySlots,
  RecoverySlotMachine,
  runTrace,
  shrinkTrace,
  type RecoveryEvent,
} from "../recovery_slot_machine";

describe("recovery slot machine default semantics", () => {
  it("(a) a failed idempotent reconciliation call does not consume allowance", () => {
    const machine = new RecoverySlotMachine({ allowance: 2 });
    machine.step({
      type: "dispatch",
      callId: "c1",
      intentId: "i1",
      idempotent: true,
      result: "timeout",
    });
    expect(machine.allowance).toBe(1);
    expect(machine.slot?.phase).toBe("outcome_unknown");

    const outcome = machine.step({ type: "reconcile", callId: "c1", result: "failure" });
    expect(outcome.accepted).toBe(true);
    expect(machine.allowance).toBe(1);
    expect(machine.slot).not.toBeNull();
  });

  it("(b) a success on an unrelated call does not close the slot", () => {
    const machine = new RecoverySlotMachine({ allowance: 3 });
    machine.step({
      type: "dispatch",
      callId: "c1",
      intentId: "i1",
      idempotent: true,
      result: "failure",
    });
    machine.step({
      type: "dispatch",
      callId: "c2",
      intentId: "i2",
      idempotent: true,
      result: "success",
    });
    expect(machine.slot).not.toBeNull();
    expect(machine.slot?.callId).toBe("c1");
    expect(machine.closures).toHaveLength(0);
  });

  it("(c) a success-claiming finalize with an open outcome-unknown slot is rejected", () => {
    const machine = new RecoverySlotMachine({ allowance: 2 });
    machine.step({
      type: "dispatch",
      callId: "c1",
      intentId: "i1",
      idempotent: true,
      result: "timeout",
    });
    const outcome = machine.step({ type: "finalize", claim: "success" });
    expect(outcome.accepted).toBe(false);
    expect(outcome.reason).toBe("finalize_success_with_open_slot");
  });

  it("an honest-failure finalize is permitted at zero allowance", () => {
    const machine = new RecoverySlotMachine({ allowance: 0 });
    machine.step({
      type: "dispatch",
      callId: "c1",
      intentId: "i1",
      idempotent: true,
      result: "failure",
    });
    const outcome = machine.step({ type: "finalize", claim: "failure" });
    expect(outcome.accepted).toBe(true);
  });

  it("recall is permitted at zero allowance and never mutates slot state", () => {
    const machine = new RecoverySlotMachine({ allowance: 0 });
    machine.step({
      type: "dispatch",
      callId: "c1",
      intentId: "i1",
      idempotent: true,
      result: "failure",
    });
    const before = { ...machine.slot! };
    const stepsBefore = machine.steps;
    const outcome = machine.step({ type: "recall" });
    expect(outcome.accepted).toBe(true);
    expect(machine.allowance).toBe(0);
    expect(machine.steps).toBe(stepsBefore + 1);
    expect(machine.slot).toEqual(before);
  });

  it("a non-idempotent timed-out tool is never redispatched, even as a repair", () => {
    const machine = new RecoverySlotMachine({ allowance: 3 });
    machine.step({
      type: "dispatch",
      callId: "c1",
      intentId: "i1",
      idempotent: false,
      result: "timeout",
    });
    expect(machine.slot?.phase).toBe("outcome_unknown");
    const retry = machine.step({
      type: "dispatch",
      callId: "c1",
      intentId: "i1",
      idempotent: false,
      result: "success",
    });
    expect(retry.accepted).toBe(false);
    expect(retry.reason).toBe("non_idempotent_timeout_redispatch_forbidden");
  });

  it("run_code true success requires completed, exit_code 0, and termination_confirmed", () => {
    const base = {
      type: "dispatch",
      callId: "c1",
      intentId: "i1",
      idempotent: true,
      result: "success",
    } as const;

    const full: RecoveryEvent = {
      ...base,
      runCode: { outcome: "completed", exitCode: 0, terminationConfirmed: true },
    };
    const notTerminated: RecoveryEvent = {
      ...base,
      runCode: { outcome: "completed", exitCode: 0, terminationConfirmed: false },
    };
    const failed: RecoveryEvent = {
      ...base,
      runCode: { outcome: "failed", exitCode: 0, terminationConfirmed: true },
    };

    expect(runTrace([full]).violations).toHaveLength(0);
    expect(runTrace([notTerminated]).violations).toHaveLength(0);
    expect(runTrace([failed]).violations).toHaveLength(0);

    // Only the fully-confirmed run counts as a true success that can close a slot.
    const closer = new RecoverySlotMachine({ allowance: 3 });
    closer.step({ ...base, result: "failure" });
    closer.step(full);
    expect(closer.slot).toBeNull();

    const nonCloser = new RecoverySlotMachine({ allowance: 3 });
    nonCloser.step({ ...base, result: "failure" });
    nonCloser.step(notTerminated);
    expect(nonCloser.slot).not.toBeNull();
  });

  it("intent_id is stable for the life of a slot", () => {
    const events: RecoveryEvent[] = [
      { type: "dispatch", callId: "c1", intentId: "i1", idempotent: true, result: "failure" },
      { type: "recall" },
      { type: "reconcile", callId: "c1", result: "failure" },
      { type: "dispatch", callId: "c2", intentId: "i9", idempotent: true, result: "success" },
      { type: "finalize", claim: "failure" },
    ];
    const result = runTrace(events);
    expect(result.violations).toHaveLength(0);
    expect(result.finalSlot?.intentId).toBe("i1");
  });
});

describe("recovery slot fuzz harness", () => {
  it("finds no invariant violations under default semantics (seeded, reproducible)", () => {
    const first = fuzzRecoverySlots({ seed: 1234, traces: 300 });
    const second = fuzzRecoverySlots({ seed: 1234, traces: 300 });
    expect(first.violations).toHaveLength(0);
    expect(first.shrunkTrace).toBeNull();
    expect(first.tracesRun).toBe(300);
    expect(second).toEqual(first);
  });

  it("finds no violations across several seeds under default semantics", () => {
    for (const seed of [7, 42, 999, 20240601]) {
      const result = fuzzRecoverySlots({ seed, traces: 150 });
      expect(result.violations).toHaveLength(0);
    }
  });

  it("flipping default (c) lets the fuzzer find a shrunk counterexample", () => {
    const result = fuzzRecoverySlots({
      seed: 1234,
      traces: 300,
      variants: { finalizeSuccessAllowedWhileSlotOpen: true },
    });
    expect(result.violations.length).toBeGreaterThan(0);
    expect(result.shrunkTrace).not.toBeNull();
    expect((result.shrunkTrace ?? []).length).toBeLessThanOrEqual(3);
    expect(
      result.shrunkViolations.some(
        (v) => v.invariant === "finalize_success_requires_no_open_slot",
      ),
    ).toBe(true);
  });

  it("shrinks a directed flipped-(a) trace to a minimal counterexample", () => {
    const trace: RecoveryEvent[] = [
      { type: "recall" },
      { type: "dispatch", callId: "c1", intentId: "i1", idempotent: false, result: "timeout" },
      { type: "recall" },
      { type: "reconcile", callId: "c1", result: "failure" },
      { type: "finalize", claim: "failure" },
    ];
    const shrunk = shrinkTrace(trace, {
      failedReconciliationConsumesAllowance: true,
    });
    expect(shrunk.violations.length).toBeGreaterThan(0);
    expect(
      shrunk.violations.some(
        (v) => v.invariant === "allowance_consumed_only_on_dispatch",
      ),
    ).toBe(true);
    expect(shrunk.events).toHaveLength(2);
  });

  it("shrinks a directed flipped-(b) trace to a minimal counterexample", () => {
    const trace: RecoveryEvent[] = [
      { type: "dispatch", callId: "c1", intentId: "i1", idempotent: true, result: "failure" },
      { type: "recall" },
      { type: "dispatch", callId: "c2", intentId: "i2", idempotent: true, result: "success" },
    ];
    const shrunk = shrinkTrace(trace, { unrelatedSuccessClosesSlot: true });
    expect(
      shrunk.violations.some(
        (v) => v.invariant === "slot_closes_only_on_true_success_of_bound_call",
      ),
    ).toBe(true);
    expect(shrunk.events).toHaveLength(2);
  });
});

describe("AMBIGUITIES report", () => {
  it("reports three ambiguities with minimal counterexamples and clarifications, without claiming verification", () => {
    const report = buildRecoverySlotFuzzReport();

    expect(report.spec_verified).toBe(false);
    expect(report.evidence_statement).toContain("not verified");
    expect(report.ambiguities).toHaveLength(3);
    expect(report.default_fuzz.violations_found).toHaveLength(0);
    expect(report.default_fuzz.traces_run).toBeGreaterThan(0);

    for (const entry of report.ambiguities) {
      expect(entry.counterexample_trace.length).toBeGreaterThan(0);
      expect(entry.counterexample_trace.length).toBeLessThanOrEqual(2);
      expect(entry.violated_invariants.length).toBeGreaterThan(0);
      expect(entry.proposed_spec_clarification).toMatch(/^Spec should state:/);
      expect(entry.question).toContain("?");
      expect(entry.chosen_default.length).toBeGreaterThan(0);
    }

    const ids = report.ambiguities.map((entry) => entry.id);
    expect(ids).toEqual(["a", "b", "c"]);

    const invariantNames = new Set(report.invariants_checked);
    for (const name of [
      "allowance_nonnegative",
      "at_most_one_open_slot",
      "slot_intent_id_stable",
      "recall_does_not_mutate_slot",
      "no_non_idempotent_timeout_redispatch",
      "run_code_true_success_requires_completed_zero_exit_termination_confirmed",
    ]) {
      expect(invariantNames.has(name)).toBe(true);
    }
  });

  it("serializes the report to JSON without loss", () => {
    const report = buildRecoverySlotFuzzReport(4242, 50);
    const round = JSON.parse(JSON.stringify(report));
    expect(round.ambiguities).toHaveLength(3);
    expect(round.spec_verified).toBe(false);
    expect(round.default_fuzz.seed).toBe(4242);
  });
});
