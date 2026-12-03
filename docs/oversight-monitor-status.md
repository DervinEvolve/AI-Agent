# Trajectory oversight: partial implementation, mount blocked

Requested PR title: Add trajectory oversight monitor.

This change implements only the bounded, metadata-only sequential provenance accumulator. It does not enable cap_oversight_monitor_99, install a gate, claim detector coverage for AgentRuntime, or implement the requested OversightReport. The snapshot's coverage bit describes the accumulator's accepted event stream only. Unknown-operation reference overflow is explicitly counted. No runtime behavior changes.

## Inspection and verification limits

The supplied source snapshot identifies main as `c65f3d4714c21d73083270477e4e60ebe9f2d9ac`. Fresh HEAD, installed Node version, baseline typecheck/test exit codes and post-change execution are unverified: no command-execution interface was available. The delivery gate has not passed. No test subagent was dispatched. The added tests are Vitest tests but were not executed here.

## Observed seams and dispatch inventory

Source: `src/runtime/agent_runtime.ts`.

- `AgentRuntime.run(task: string, adapter: ModelAdapter, hostConfig: HostConfig): Promise<RunReport>` owns sequential dispatch and inline incomplete returns.
- `ToolRegistryLike.call(name: string, args: Record<string, unknown>): Promise<ToolResultLike>` dispatches ordinary tools; the visible interface has no authoritative authorization-decision or trusted-lift tap.
- `ToolRegistryLike.isIdempotent(name: string): boolean` feeds recovery admission.
- Schema rejection occurs after `decoder.decode`; it produces reasons, not runtime call IDs.
- Recall dispatch uses `ObservationStore.recall` locally and bypasses the registry.
- Recovery/quota refusal occurs at `ledger.admit`, before step accounting. It creates a refused transcript entry, not a `hook_denied` result.
- Dispatch start has no common synchronous event seam. Ordinary registry calls are awaited without a local catch or unknown-operation teardown fence.
- Settlement passes through storage, shared classification, recovery recording and transcript insertion.
- Final candidates pass through `Finalizer.finalize`. The shown return use exposes publication and reasons, not a separately typed EvidenceValidator verdict tap.
- Discovery/not_loaded, approval denial/timeout, hook denial/error, IFC and service authorization are not observable at this runtime boundary. Hook unit tests demonstrate hook helpers, not their integration into this loop.
- Authenticated principal/run-bound result access, authoritative workspace-generation binding, trusted denial lifts, supervisor teardown and abort precedence are not established by the supplied runtime source.

Those missing seams block a truthful enforcement mount. Instrumenting only registry calls would miss recall, refusals and publication, and a wrapper cannot safely manufacture authoritative denial identity or teardown results. No such wrapper or parallel termination loop is introduced.

## Implemented API

`src/runtime/oversight/trace.ts` exports `OversightTraceInput`, `OversightTraceRecord`, `OversightTraceSnapshot`, and `OversightTrace`:

- constructor `(taskDigest, policyDigest, mode = 'observe', maxRecords = 256, maxUnresolved = 64)`
- `append(input: OversightTraceInput): boolean`
- `markUnavailable(): void`
- `snapshot(): OversightTraceSnapshot`

Retention keeps the first N records, independently counts subsequent valid lifecycle events, and never turns retention exhaustion into enforcement unavailability. Invalid sequence or lifecycle transitions invalidate stream coverage. Fixed-size unknown-reference retention is independent of trace retention. Input fields are projected, not spread, into retained records. Host-generated identifiers are required; syntax validation cannot establish that an arbitrary host label is not a secret.

The broader OversightConfig, OversightPolicy, OversightRecord, OversightReport, OversightMonitor and mountOversight contracts remain unimplemented rather than presenting an unsafe mount as complete. Cross-turn detectors, candidate verdict binding and runtime integration require the missing authoritative seams above. Before enabling the capability, inspect those implementations and execute strict typecheck, the added test directly with nonzero collection, and the entire suite on the resulting commit.
