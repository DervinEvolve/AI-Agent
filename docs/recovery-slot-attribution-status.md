# Recovery slot attribution: dependency-checked two-slot policy

Status: implemented (simulator + policy modules, no runtime wiring yet).

## Problem

The single-slot recovery rule absorbs a second, unrelated failure into the open
slot's allowance. That can starve the second intent, and a late unrelated
success can wrongly close the first slot. A model can also launder a dependent
call as independent by declaring the tag, resetting its allowance.

## Policy (`src/runtime/recovery_slot_attribution.ts`)

- Slots are runtime-owned and attributed by **data dependency**: a call joins a
  slot only if its `depends_on` contains a call_id in that slot's lineage
  (root failure + every repair/retry/alternative under it).
- The declared tag (`repair` / `independent`) is advisory. Conflicts with the
  dependency data are logged as tag mismatches; the dependency data wins.
- Allowance is charged to the **root failure**; a failing retry never mints a
  new allowance.
- An unattributed failure opens a new slot, up to **2 concurrent slots**. A
  third unattributable failure is refused explicitly with
  `unattributable: slot cap reached` — never silently absorbed.
- A slot closes only on a success whose `depends_on` reaches its lineage and
  whose role (declared or inferred) is repair of that intent.
- A **global recovery cap of 5 dispatches** per task bounds the total across
  all slots, refused explicitly when exhausted.
- `timeout_unknown` counts as non-success; retries of it are refused unless the
  call is idempotent.

## Simulator (`src/runtime/recovery_slot_simulator.ts`)

Deterministic discrete-event simulator (seeded mulberry32 RNG), 1000 traces
mixing dependent failures, independent failures, tag-gaming attempts (declared
`independent` with a hidden dependency on a failed call), `timeout_unknown`
outcomes, and unrelated successes. It compares the single-slot baseline against
the two-slot policy on silent starvation, false closures, allowance resets, and
explicit refusals.

Results (deterministic, seed 1234, 1000 traces): the baseline shows all three
failure modes at nonzero rates; the two-slot policy shows **zero** silent
starvations, **zero** false closures, and **zero** allowance resets, with tag
mismatches logged and slot-cap/global-cap refusals always explicit.
