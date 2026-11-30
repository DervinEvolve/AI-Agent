# cap_a2a_client_88 - status: PARTIAL, client BLOCKED on the spec gate

**No A2A client exists on this branch.** Nothing here opens a socket, speaks
JSON-RPC, fetches an agent card, registers a tool, or is wired into
`AgentRuntime`. What ships is a dependency-free, version-neutral policy core
under `src/runtime/a2a/`, with unit tests. The label "fixture self-consistency
against A2A <version>" is **not** claimed: there is no fixture and no pinned
version. The mandated PR title ("Add host-pinned A2A client ...") was not used
because it would be untrue.

## Why the client is blocked

The capability has two hard gates, and neither was met.

1. **Spec gate.** Before any client code, the delivery rule requires quotes
   from the published specification of one pinned version: the JSON-RPC method
   names, the card path, and the Task/Message/Part/Artifact discriminators.
   The exploration notes handed to this change conflict. One pass reports
   v0.3.0 names (`message/send`, `tasks/get`, `tasks/cancel`, a `kind`
   discriminator) and v1.0 names (`SendMessage`, `GetTask`, `CancelTask`, no
   `kind`). The other pass states the gate was not met, because the v1.0 wire
   details came from secondary sources only. The author of this change could
   not fetch the specification and has no primary quote. The two versions are
   reported to be wire-incompatible, so guessing would produce fixtures that
   agree only with themselves. Per the rule, no client and no wire fixture was
   written. The names in this paragraph are unverified and must not be used as
   a source.
2. **Transport gate.** The rule is to reuse an exported SSRF-hardened HTTPS
   transport and never write a second HTTP client. `docs/mcp-runtime-mount-status.md`
   says the MCP transport is itself not mounted. The source of
   `live_model_transport.ts` and of `src/runtime/mcp/address_policy.ts` was not
   available to the author, so whether either exposes DNS-pinned connects and a
   "no request byte written yet" signal is unknown. Without that signal,
   `a2a_not_sent` cannot be told apart from an unknown outcome.

Also not done and not verified: the fresh-clone baseline (SHA, node version,
test counts) and reading the real `ToolRegistry`, classifier,
`EvidenceValidator`, Approver, hooks and IFC signatures. None of those modules
were modified.

## What is shipped (pure, unit-tested, no network)

| File | Contents |
| --- | --- |
| `canonical.ts` | RFC 8785 canonical JSON, `sha256Hex`, `canonicalCardDigest` |
| `config.ts` | `A2AClientConfig` (`{enabled:false}` typechecks), `A2AAgentBinding`, defaults and hard maxima, `validateA2AConfig` (authorizer required, HTTPS origin, `http://127.0.0.1` only via the explicit seam, co-mount rejection, codes and field names only), frozen output |
| `card.ts` | `validateAgentCard`: digest check first, then pinned binding, same scheme/host/port, and auth scheme. Returns `a2a_card_drift` or `a2a_auth_unsupported` with a fixed detail code and never returns card text |
| `task_ledger.ts` | `A2ATaskLedger`: runtime-minted `rt_<n>` handles and message ids, exact canonical authorization bytes, every `started=false` refusal, not-sent counting, unknown-send block, ask-tier flag, duplicate-after-failure, terminal envelope with no remote ids |
| `snapshot_store.ts` | `A2ASnapshotStore`: immutable per-poll snapshots, file parts omitted, explicit incomplete markers, paginated read, `A2AArtifactCitation` validation limited to exposed spans, `superseded_by_later_poll`, `support_shape_unavailable` |

### Choices a reviewer should check

- `validateAgentCard` takes a third argument `{ reader, pinnedBinding }`. The
  reader is the per-version codec that turns a wire card into a neutral view.
  No reader ships. The tests use a made-up card shape that is labelled as
  such and is not an A2A shape.
- `card_path` has **no default** and is required when enabled. The spec asks
  for a default "confirmed from the pinned spec version"; it is unconfirmed.
- Task states are local names (`input_required`, `auth_required`, ...). No
  wire literal appears in the code.
- `canonical.ts` is a second RFC 8785 implementation. The MCP core is
  documented as having one in `src/runtime/mcp/canonical_json.ts`, but its
  export names could not be read, and importing a guessed name would break CI.
  A follow-up should merge the two.
- A send to an agent blocked by an unknown outcome, or to an unconfigured
  agent id, is refused as `a2a_agent_disabled` with a detail code. The spec
  lists no dedicated reason for either case.
- The artifact byte cap applies per snapshot, not cumulatively per task, so
  repeated polls do not starve later ones. The spec name is
  `maxArtifactBytesPerTask`; change this if cumulative was intended.
- A message-only response mints no handle, uses one start slot, and its text
  is not citable. Context-only (hybrid) conversations cannot be continued.
- Poll attempts are counted at admission, so a poll that times out still
  counts against `maxPollsPerTask`.
- `a2a_cancel` is not modelled at all. The reply path exists only as ledger
  admission logic; no tool is registered for it or anything else.

## Re-pin procedure (for when the client exists)

Fetch the card out of band, parse it, compute `canonicalCardDigest(card)` and
place the hex value in `card_sha256` for that agent. A changed card disables
the agent at startup with `a2a_card_drift` until the host re-pins.

## Remaining delta

1. Fetch the normative specification for one version. Quote its URL, method
   names, card path, state literals and part/artifact shapes in the PR. Then
   write one codec file mapping wire to the neutral types used here, plus the
   card reader and the `card_path` default.
2. Read the existing transport. Confirm or extract a seam with pinned
   connects, no redirects and a request-written signal. If that is not small,
   stay blocked.
3. Startup card fetch, `a2a_send` / `a2a_get` / `a2a_read_artifact` through the
   real `ToolRegistry`, classifier registration, the `a2a_artifact` shape on
   the shared `EvidenceValidator`, Approver and IFC wiring, envelope output.
4. The 127.0.0.1 fixture and the end-to-end acceptance tests with a real
   `AgentRuntime`. Only then consider the reply tool and `a2a_cancel`.
