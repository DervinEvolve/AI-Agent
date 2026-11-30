# cap_a2a_server_91 — blocked, no listener

Pinned specification: https://a2a-protocol.org/v1.0.0/specification/ (v1.0.0).
Discovery path that would be served if unblocked: `GET /.well-known/agent-card.json`.
JSON-RPC methods confirmed for a later slice: `SendMessage`, `GetTask`.
`ListTasks` and `CancelTask` are not implemented. 0.3 slash methods are not aliased.
Header literal and card `protocolVersion` are independently `1.0`. An omitted
`A2A-Version` is 0.3 and would be `VersionNotSupportedError` -32009. This process
never emits that error because it does not listen.

## Why startup is blocked

`AgentRuntime` exports `run(task, adapter, hostConfig)` only. It does not export
principal binding, a shared step/token/cost admission controller, an untrusted-data
rendering seam, IFC source ingestion, or a host abort seam. The delivery rule is
to fail closed rather than simulate those seams or bypass runtime accounting.

`startA2AServer({ enabled: true })` validates caller bindings, budgets, and
co-mounts, then returns `blocked: true` with `listening: false` and `runsStarted: 0`.
No socket is opened. Disabled config starts nothing and does not alter runtime behavior.

`src/runtime/a2a` is a policy core with no client (see `docs/a2a-client-88-status.md`).
Client/server interoperability is not claimed. Fixture results in unit tests cover
validation and the seam probe only.

`canonicalCardDigest` is the existing RFC 8785 digest from `src/runtime/a2a/canonical.ts`.
It is host metadata, not a card field.
