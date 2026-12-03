# Recovery-slot property fuzz

`src/runtime/recovery_slot_fuzz.ts` is a deterministic, seed-based stateful
model fuzzer for the recovery-slot protocol. It replaces any single
`already_executed`-style boolean with six explicit slot states:
`absent`, `claimed`, `in_progress`, `outcome_unknown`, `completed`,
`reconciled`.

## Model scope (one line)

At most one open failure slot per run; `intent_id` inherited and immutable;
non-recall dispatches consume allowance; closure only on true success;
crash/cancel windows are `outcome_unknown` (never `absent`, so fresh dispatch
is refused); completed digests dedup; child dispatch conflicts with an open
parent slot.

## Invariants (each must be exercised ≥ 1 time per run)

- `refuse_dispatch_while_slot_open`
- `recall_slot_neutral` (recall is free and never closes/consumes the slot)
- `finalize_blocked_while_open`
- `closure_only_on_true_success`
- `allowance_never_negative_monotonic`
- `intent_id_stable`
- `exit_nonzero_not_success` (run_code outer `ok` with `exit_code != 0`)
- `completed_dedup` (no blind retry of a completed digest)
- `child_slot_conflict`
- `crash_window_outcome_unknown`

Exercise counts are returned in `FuzzResult.exerciseCounts`; a vacuous
invariant (count 0) fails the test, so a model of the wrong system (e.g. a
promise store instead of a recovery-slot ledger) cannot pass silently.

## Canary (mutation self-test)

`FuzzOptions.canary` injects one known-bad transition:
`recall_closes_slot`, `finalize_while_open`, `crash_as_absent`,
`exit_nonzero_closes`, `blind_retry`, `child_slot_ignored`,
`dispatch_while_open`. A fuzz result counts as "invariants hold" only if the
clean run has zero violations, every invariant was exercised, and every
canary run produces at least one violation naming the expected invariant.

## Ambiguities

Retry while `outcome_unknown` is underspecified by the spec. The fuzzer
records each occurrence as an `AMBIGUITY` trace with both interpretations
(refuse-all vs. exact-digest reconcile) and can run either policy via
`FuzzOptions.policy`; neither is silently chosen as "the" answer.

## Seeded edge traces

The four named counterexamples (a)–(d) plus dedup, intent-inheritance and
retry-ambiguity traces run before the random traces, so all invariants and
canaries are reachable deterministically. Random traces come from a seeded
mulberry32 PRNG, making every run reproducible and minimal traces shrinkable
by seed.
