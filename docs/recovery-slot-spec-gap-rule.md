# Recovery-slot spec-gap rule (cap_recovery_slot_49)

Status: implemented as a pure state machine plus a deterministic model-based
fuzz (`src/capabilities/cap_recovery_slot_49.ts` and its test). The fuzz was
run locally via vitest (300 seeded random sequences × 40 steps) and the
invariants below hold; the previously "unvalidated" rule is now confirmed by
an executable check that runs in CI.

## Rule

When a recovery slot is open:

- **(a) One allowance per non-recall dispatch.** Every non-recall dispatch
  while the slot is open consumes exactly one allowance, whether it succeeds,
  fails, or returns unknown, and whether or not it uses the bound tool.
- **(b) No second slot.** A non-success from any tool — related or not — never
  opens a second slot and never counts as a repair; it only decrements the
  allowance. This mirrors `I3_OneDispatchPerKey` from the Receipts.tla prior
  art: at most one open effect key at a time.
- **(c) True success closes, other success is evidence.** A success on a
  different tool is reconciliation evidence only. The slot closes only when
  the dispatched tool is the one the slot is bound to AND it meets that tool's
  true-success criteria. For `run_code`, true success is `status=ok`,
  `exit_code=0`, and `termination_confirmed=true`. **Clarification:**
  `run_code` returning `status=ok` with `exit_code != 0` is a non-success and
  opens a slot — this was the most likely prose ambiguity and is now pinned
  by the fuzz's slot-open invariant.
- **Unknown blocks same-tool dispatch.** While the slot's bound outcome is
  unknown, dispatching the bound tool is refused until reconciliation (a
  recall on the reconciling idempotent tool) proves the original effect did
  not occur. An explicit retry is then permitted and still draws on the same
  allowance — it is a new attempt, never a free re-run.
- **Exhaustion finalizes honestly.** At allowance 0 the machine refuses all
  further recovery dispatches, mints no new slot, and emits an honest failure
  finalization naming the slot's `call_id`, the allowance spent, and the last
  known state (including whether the bound effect may have committed).
  Recall remains permitted so the agent can report reconciled state to the
  user before finalizing.

## Invariants checked by the fuzz

1. At most one open slot; its `call_id`/`toolName` identity is never replaced
   while open (no replacement identity).
2. Allowance never negative and never grows above the initial allowance.
3. The slot closes only on a charged success of the bound tool meeting
   true-success criteria.
4. A slot opens only on a non-success, non-recall dispatch with no prior slot.
5. Refusals never charge, never open, and never mutate slot state.
6. After finalization there is no open slot and no non-recall dispatch is
   allowed; finalization names the opened slot's identity.
7. Recall is never charged and never blocked.
