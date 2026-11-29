# AI-Agent

A general-purpose agent runtime under active, multi-contributor development.
The runtime lives in `src/runtime/`; per-capability status notes live in `docs/`.

Run the test suite with `npm test` (vitest).

## Status notes

Each file in `docs/` records what a capability actually ships and what is
blocked. Read the status note before relying on a capability name.

- `docs/a2a-client-88-status.md`: the Agent2Agent (A2A) client is **not
  implemented**. Only a network-free policy core exists in `src/runtime/a2a/`
  (config validation, card pin checks, task-handle ledger, snapshot store and
  citation checks). The client is blocked until a pinned A2A specification
  version is quoted from the primary source and a reusable hardened transport
  seam is confirmed.
