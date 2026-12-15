# Recovery-slot reference model

`src/capabilities/cap_recovery_slot_reference_model.ts` is an executable
reference model of the recovery-slot disambiguation rule. It is a pure state
machine (states: no-slot / slot-open(call_id, allowance) / exhausted) driven by
two operations:

- `admit(request)` — the admission gate. Allowance is charged **at admission,
  never at success**, exactly once per admitted attributed dispatch. Blocked
  dispatches (exhausted, repeat of a timed-out non-idempotent tool,
  reconciliation limit) consume nothing because they were never admitted.
- `report(outcome)` — exactly one report per admitted dispatch; a second report
  for the same call_id is ambiguous.

Any transition the rule text cannot decide raises `AmbiguousSpecError` rather
than being guessed. The documented ambiguities surfaced so far:

1. **Recall returning a definitive outcome.** Rule (c) fixes recall of a timed-out
   call at zero cost with no slot mutation, but the spec does not decide whether
   a recall that *resolves* the ambiguity (returns success/failure) closes the
   slot. The model raises `AmbiguousSpecError`.
2. **Recall of anything other than the recorded timed-out non-idempotent tool**
   (including recall after the slot has closed) is undecided.
3. **Reconciliation with no open slot**, reconciliation after a non-timeout slot
   outcome, and non-idempotent reconciliation are all undecided.

Clarifications encoded (beyond the rule text):

- Reconciliation attempts are bounded per slot (`maxReconciliationsPerSlot`,
  default 2). Beyond the bound the dispatch is blocked — this prevents an
  unbounded reconciliation loop when the reconciliation call itself keeps
  timing out (rule (b) keeps the slot open on failure).
- The timeout-based same-tool block is tied to the open slot: it lifts when the
  slot closes (the intent resolved).
- A successful attributed dispatch closes the slot; a successful reconciliation
  does not (rule (b)).
- Recall remains admissible when allowance is exhausted, because recall is a
  read of recorded state, not a dispatch: cost 0, no mutation (rule (c)).
- A `delegate_task` dispatch is admitted like any other dispatch in the parent
  machine (consuming 1 parent allowance if the parent slot is open); the child
  runs its own `RecoverySlotMachine`, so child failures never inherit or extend
  the parent slot (rule (d)).

## Fuzzing

`src/capabilities/__tests__/cap_recovery_slot_reference_model.fuzz.test.ts`
drives the model Hypothesis-RuleBasedStateMachine style with a deterministic
seeded PRNG (300 seeds, 12–35 commands each) and checks six invariants after
every step: bounded allowance, one-slot identity, exact-once charging,
zero-cost blocking, exhaustion blocks all dispatches, and
`AmbiguousSpecError` never mutates state. Deterministic unit tests for rules
(a)–(f) live in `cap_recovery_slot_reference_model.test.ts`.
