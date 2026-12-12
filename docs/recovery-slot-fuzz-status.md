# Recovery-slot state machine and fuzz harness — status

`src/runtime/recovery_slot_machine.ts` models the recovery-slot semantics as a
deterministic state machine (single open failure slot, inherited `intent_id`,
allowance, effect ledger kept separate from slot state) and fuzzes it with
seeded random event traces, shrinking any failure to a minimal counterexample.

## Chosen defaults (each is an AMBIGUITIES entry)

- **(a)** A failed idempotent reconciliation call does **not** consume
  allowance (it is not the repair itself).
- **(b)** A success on an unrelated call does **not** close the slot; only true
  success of a repair for the slot's bound `call_id` closes it.
- **(c)** A success-claiming finalize while a slot is open with outcome-unknown
  is **rejected**; an honest-failure finalize is always permitted, including at
  zero allowance.

Each ambiguity is reported with the question, the chosen default, a minimal
shrunk counterexample trace produced under the flipped reading, and a proposed
one-line spec clarification (`buildRecoverySlotFuzzReport()`).

## Invariants checked after every step

`allowance_nonnegative`, `at_most_one_open_slot`, `slot_intent_id_stable`,
`recall_does_not_mutate_slot`, `no_non_idempotent_timeout_redispatch`,
`run_code_true_success_requires_completed_zero_exit_termination_confirmed`,
`allowance_consumed_only_on_dispatch`,
`slot_closes_only_on_true_success_of_bound_call`,
`finalize_success_requires_no_open_slot`.

## Evidence claim

A passing fuzz run is only evidence that no counterexample was found within
the generated traces. The spec is **not** claimed to be verified.
