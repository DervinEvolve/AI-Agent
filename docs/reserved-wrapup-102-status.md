# cap_reserved_wrapup_102 - status

Status: **blocked; no runtime change shipped.**

The full `RecoveryLedger` and `ObservationStore` sources, the Node version and baseline test results were not available in the authoring context. Only `agent_runtime.ts`, `action_decoder.ts` and the context modules were inspected.

## Findings from `AgentRuntime`

- Token and cost caps are read-only counter comparisons at the top of the loop. There is no reservation object.
- Inference admission is the `adapter.complete` call. Dispatch admission is `ledger.admit`.
- Budget exits: `token_cap_exhausted`, `cost_cap_exhausted`, `unknown_usage_under_cap`, `deadline_exceeded`, `context_overflow`, `max_steps_reached`, `max_turns_reached`.
- `ModelAdapter.complete` takes an untyped request. No complete-request ceiling or completion-usage bound is pinned on `HostConfig`.

## Why it is blocked

Atomic holds need one authoritative admission owner. Today the accounting is scattered across local variables in `run` and `RecoveryLedger`. Extracting it means migrating every existing admission decision, which is wider than this slice. A standalone counter helper is explicitly not an acceptable fallback.

## To unblock

1. Inspect `recovery_ledger.ts` and `observation_store.ts`, and record the Node version and baseline test counts.
2. Extract the usage and admission accounting into a single owner and route all exits through it.
3. Add host-pinned bounds for inference purposes, tool timeout, drain and finalization.
4. Add the phase machine and real-runtime tests.
