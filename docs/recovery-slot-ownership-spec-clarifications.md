# Recovery-slot ownership: spec clarifications from property-based fuzzing

`src/capabilities/cap_recovery_slot_ownership.ts` implements the recovery-slot
ownership rule as a deterministic reducer plus a seeded fuzzer
(`fuzzRecoverySlot`). The fuzzer runs randomized adversarial interleavings
(recall/replan/reconcile reads interleaved with failures, duplicate and late
deliveries, delegate results, finalizations) and checks the spec's invariants
after every step:

1. allowance never goes negative and never increases (a replan never resets it);
2. recall and replan never mutate the slot, allowance, or late successes;
3. at most one slot per intent;
4. a slot closes only via `true_success` or `honest_non_success_finalization`;
5. a non-idempotent timeout is never auto-retried — any same-tool dispatch
   before reconciliation is a full no-op.

Across 300+ seeds × 80 steps the simulator holds all invariants, and the
coverage flags confirm the adversarial edge cases are actually exercised.
Because the fuzzer only proves the *simulator's* interpretation, each
underspecified boundary below is recorded as a **spec clarification**, not a
code fix.

## Clarifications surfaced

1. **Secondary failure that is itself a non-idempotent unknown-outcome timeout
   (two unknown writes, one slot).** The second unknown-outcome failure is
   absorbed into the open slot as a `secondary_failure` note and consumes one
   allowance; it never opens a second slot. The same-tool dispatch refusal is
   keyed on the slot's *primary* tool only — dispatch of the secondary tool
   remains allowed. The spec was silent on whether the refusal extends to the
   secondary tool; the simulator says no.

2. **Secondary failure arriving after allowance exhaustion.** It is still
   absorbed and logged (`secondary_failure_after_exhaustion`), consumes
   nothing, and allowance floors at 0. The spec was silent on whether
   exhaustion stops absorption; the simulator says absorption continues,
   charging stops.

3. **Failure arriving after honest finalization (completed intent).** A
   completed intent cannot start a fresh physical retry: the failure is
   ignored (logged) and never opens a second slot for that intent.

4. **Late true success after exhaustion.** Reported honestly as a success of
   the original intent with a note; it does not reopen or close the slot and
   grants no new allowance. A late success while the slot is still open with
   allowance remaining *is* true success and closes the slot.

5. **Delegate child failure.** Counts as exactly one failure against the
   parent's slot (opening it if none exists, absorbed otherwise); the child's
   internal retries are never charged to the parent.

6. **Reconciliation is a read.** Resolving an ambiguous outcome consumes no
   allowance; a resolved failure leaves the slot open, a resolved success
closes it as `true_success`.

7. **Successful retry of the slotted operation.** The retry consumed one
   allowance at dispatch, then closes the slot on true success — so a
   `timeout → retry-success` sequence nets two allowance.
