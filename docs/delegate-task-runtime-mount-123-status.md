# cap_delegate_task_runtime_mount_123 — Status: BLOCKED

## Status

**Blocked; no runtime mount shipped.** `delegate_task` is not mounted on `AgentRuntime` in this change.

## Inspected on `main` (`1b97324fac5cd865efd9673ff02245625fc38fad`)

- `docs/subagent-delegation-mount-blocker.md`
- `docs/reserved-wrapup-102-status.md`
- `src/runtime/__tests__/delegation_contract.test.ts`
- `src/runtime/__tests__/delegation_contract.host_option.test.ts`
- `src/runtime/__tests__/agent_runtime.test.ts`
- `src/capabilities/cap_subagent_orchestration_5.ts`

## Why it is blocked

The spec requires wiring depth-1 `delegate_task` into `AgentRuntime`'s dispatcher, authoritative admission hold (`AdmissionOwner` / shared counters), `RecoveryLedger` transition API, `ObservationStore`, and `EvidenceValidator` shape-3 hook, while reusing `src/runtime/delegation_contract.ts`.

In this authoring context, the source files `src/runtime/agent_runtime.ts`, `src/runtime/delegation_contract.ts`, `src/runtime/recovery_ledger.ts`, `src/runtime/evidence_validator.ts`, and `src/runtime/observation_store.ts` were not available. Modifying `agent_runtime.ts` or importing unverified internal symbols without inspecting their exact signatures risks breaking the existing suite, and simulating or forking the loop is explicitly forbidden.

## To unblock

1. Inspect `src/runtime/agent_runtime.ts`, `src/runtime/delegation_contract.ts`, `src/runtime/recovery_ledger.ts`, `src/runtime/evidence_validator.ts`, and `src/runtime/observation_store.ts`.
2. Wire `delegation_contract.ts` into `AgentRuntime` (child registry eligibility, synchronous admission hold with parent wrap-up reserve, abort/deadline fences, single-ledger recovery transitions, and shape-3 evidence validation).
3. Add the required `AgentRuntime.run` scripted-adapter tests.
