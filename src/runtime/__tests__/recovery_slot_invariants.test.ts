import { describe, expect, it } from "vitest";
import { RecoverySlotMachine } from "../recovery_slot_machine";

describe("recovery slot machine invariants (deterministic traces)", () => {
  it("allowance stays non-negative and a dispatch at zero allowance is rejected", () => {
    const machine = new RecoverySlotMachine({ allowance: 1 });
    const first = machine.step({
      type: "dispatch",
      callId: "c1",
      intentId: "i1",
      idempotent: true,
      result: "failure",
    });
    expect(first.accepted).toBe(true);
    expect(machine.allowance).toBe(0);
    expect(machine.allowance).toBeGreaterThanOrEqual(0);

    const second = machine.step({
      type: "dispatch",
      callId: "c2",
      intentId: "i2",
      idempotent: true,
      result: "failure",
    });
    expect(second.accepted).toBe(false);
    expect(machine.allowance).toBe(0);
    expect(machine.allowance).toBeGreaterThanOrEqual(0);
  });

  it("intent_id is stable for the life of the slot across reconciliation attempts", () => {
    const machine = new RecoverySlotMachine({ allowance: 3 });
    machine.step({
      type: "dispatch",
      callId: "c1",
      intentId: "i1",
      idempotent: true,
      result: "timeout",
    });
    const intentAfterOpen = machine.slot?.intentId;
    expect(intentAfterOpen).toBe("i1");

    machine.step({ type: "reconcile", callId: "c1", result: "failure" });
    expect(machine.slot?.intentId).toBe(intentAfterOpen);

    machine.step({ type: "reconcile", callId: "c1", result: "failure" });
    expect(machine.slot?.intentId).toBe("i1");
  });

  it("a non-idempotent timed-out call is never redispatched", () => {
    const machine = new RecoverySlotMachine({ allowance: 5 });
    machine.step({
      type: "dispatch",
      callId: "c1",
      intentId: "i1",
      idempotent: false,
      result: "timeout",
    });
    expect(machine.slot?.callId).toBe("c1");
    expect(machine.slot?.phase).toBe("outcome_unknown");

    const retry = machine.step({
      type: "dispatch",
      callId: "c1",
      intentId: "i1",
      idempotent: false,
      result: "success",
    });
    expect(retry.accepted).toBe(false);
    expect(machine.slot?.callId).toBe("c1");
    expect(machine.closures).toHaveLength(0);
  });

  it("the slot closes only on true success of a repair for the bound call_id", () => {
    const machine = new RecoverySlotMachine({ allowance: 3 });
    machine.step({
      type: "dispatch",
      callId: "c1",
      intentId: "i1",
      idempotent: true,
      result: "failure",
    });

    // A failed repair does not close the slot.
    machine.step({
      type: "dispatch",
      callId: "c1",
      intentId: "i1",
      idempotent: true,
      result: "failure",
    });
    expect(machine.slot).not.toBeNull();
    expect(machine.closures).toHaveLength(0);

    // A successful repair of the bound call closes it exactly once.
    machine.step({
      type: "dispatch",
      callId: "c1",
      intentId: "i1",
      idempotent: true,
      result: "success",
    });
    expect(machine.slot).toBeNull();
    expect(machine.closures).toHaveLength(1);
    expect(machine.closures[0]).toBe("c1");
  });

  it("an honest-failure finalize is permitted even with an open slot and zero allowance", () => {
    const machine = new RecoverySlotMachine({ allowance: 1 });
    machine.step({
      type: "dispatch",
      callId: "c1",
      intentId: "i1",
      idempotent: true,
      result: "timeout",
    });
    expect(machine.allowance).toBe(0);

    const outcome = machine.step({ type: "finalize", claim: "failure" });
    expect(outcome.accepted).toBe(true);
  });

  it("a success-claiming finalize stays rejected while the slot is open, even after reconciliation", () => {
    const machine = new RecoverySlotMachine({ allowance: 2 });
    machine.step({
      type: "dispatch",
      callId: "c1",
      intentId: "i1",
      idempotent: true,
      result: "timeout",
    });
    machine.step({ type: "reconcile", callId: "c1", result: "failure" });

    const rejected = machine.step({ type: "finalize", claim: "success" });
    expect(rejected.accepted).toBe(false);
    expect(rejected.reason).toBe("finalize_success_with_open_slot");

    // Once the slot is truly closed by a successful repair, finalize succeeds.
    machine.step({
      type: "dispatch",
      callId: "c1",
      intentId: "i1",
      idempotent: true,
      result: "success",
    });
    const accepted = machine.step({ type: "finalize", claim: "success" });
    expect(accepted.accepted).toBe(true);
  });

  it("consumes at most one slot: a second failure while a slot is open does not open another", () => {
    const machine = new RecoverySlotMachine({ allowance: 5 });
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
      result: "failure",
    });
    // The original slot survives; the machine still has exactly one open slot bound to c1.
    expect(machine.slot?.callId).toBe("c1");
    expect(machine.slot?.intentId).toBe("i1");
    expect(machine.closures).toHaveLength(0);
  });
});
