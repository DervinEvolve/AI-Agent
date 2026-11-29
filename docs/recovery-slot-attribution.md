# Recovery-slot attribution by declared-and-verified relation

## Problem

The spec's recovery-slot rule — "every later repair, retry, or alternative while the slot is open inherits that intent_id and consumes one allowance" — cannot distinguish a genuinely new intent from a repair of the failed one. A naive "everything inherits" policy false-charges independent interleaved work (starving legitimate tasks once the allowance is exhausted); trusting the agent's label alone lets relabelled retries bypass the budget.

## Proposed clause

While a recovery slot is open, every tool call must carry `relates_to_open_slot: true|false`. The runtime does not trust the flag alone:

1. **Flagged call** → charged one allowance unit (conservative, even without overlap).
2. **Unflagged call with overlap** (resource equals the failed call's resource, or `args_lineage` intersects the slot's lineage chain) → reclassified as a repair and charged.
3. **Unflagged call with no overlap** → runs free; the slot is untouched.

A charged call's lineage tokens and output token join the slot's lineage chain, so two-hop lineage (A fails → charged B → retry of A built from B's output) is still detected. A successful repair closes the slot. When the allowance is exhausted, only unflagged no-overlap calls — and the final answer — may be dispatched; anything else is refused with a message naming the open slot's `intent_id`.

## Simulator results

`src/runtime/recovery_slot_attribution.ts` ships a deterministic simulator (`simulateAttribution`) comparing three policies on an interleaved workload (4 repairs, 6 independent calls, allowance 1):

- **naive**: charges the first call (a repair) and then refuses everything, including all 6 independent calls — 100% starvation of legitimate work.
- **declared** (proposed): 0 false charges, 0 bypasses, all 6 independents dispatch free, later relabelled retries refused with the intent_id named.
- **overlap-only** (research variant): lets a relabelled retry through an alternative path with no shared resource/lineage slip free (bypass), confirming the conservative flagged-charge rule is load-bearing.

Known residual cost: an unflagged read of the same resource the failed write targeted is charged (conservative over-charge). The simulator measures both the conservative and overlap-only variants so the trade-off stays quantified rather than assumed.
