# cap_role_arbitration_126 - status

Status: **deterministic kernel implemented; AgentRuntime / ToolRegistry mount blocked.**
No run on main arbitrates. Nothing in `agent_runtime.ts`, `tool_registry.ts`,
the recovery ledger, or the #212 / #213 / 119 / 121 seams was edited.

Base: main `61c46e4a0a364350c574a18419bae4de03a9a5f9`.

Not run by the author: baseline `tsc --noEmit`, the baseline suite, and the new
test file. The authoring context had no command execution, so the first real
results are the CI and sandbox runs on this commit.

## Why the mount is blocked

The spec says to report blocked when raw-envelope retention, the candidate hold
or a real multi-call `AdmissionOwner` hold is absent and cannot be added
minimally.

| Required | Evidence on main |
| --- | --- |
| Multi-call `AdmissionOwner` hold | Absent. `docs/reserved-wrapup-102-status.md` and `docs/held-candidate-pipeline-status.md` both record that token/cost caps are read-only counter comparisons and `RecoveryLedger.admit` admits one tool call. |
| Held, uncommitted candidate in `AgentRuntime.run` | Absent per the same docs (no pre-finalize or pre-dispatch hold seam). |
| Raw assistant wire-message retention bound to a held candidate | Not verified. `native_envelope.ts` decodes a continuation (`providerToolCallId`, `argumentsText`), but its source and the transcript path were not inspected. |
| Pre-invocation gate in `ToolRegistry.call` beside `hook_denied` | Not added. `tool_registry.ts` was not in the supplied files; only its test was. |

Adding an admission owner means migrating every existing admission decision,
which the cap-102 doc already judged wider than one slice. A counter helper is
not an acceptable substitute, so none is shipped as one.

## What is implemented (`src/runtime/role_arbitration/index.ts`)

Pure TypeScript, no inference, no I/O, no `as` casts.

- `mountRoleArbitration(config, env)`: absent/false returns `null` and checks
  nothing. Enabled validates panel (2-3 roles, instruction <= 1200 chars,
  unique ids and digests), the closed trigger list, caps (default 3, hard 8),
  and startup-rejects: no multi-call hold, no envelope retention, non-single
  modes, delegation, IFC without ingest seam, every listed co-mount, and any
  interceptor not in `COMPATIBILITY_MANIFEST` (currently empty).
- `parseBallot`: strict JSON with duplicate-key and trailing-text detection;
  abstains on every case the spec lists. Suggestions are prose only.
- `arbitrate`: rules 1-3 in order with quorum 2.
- `resolveRevision`: rules 3a (withhold / commit revision) and 3b (blocked).
- `RefusalSet`: append-only, keyed by tool name + RFC 8785 argument digest
  (`canonicalizeJcs`, `jcsArgsDigest`).
- `planTurn` / `matchTrigger`: refusal set, then trigger, cap, context, hold.
  Recall and revisions never trigger.
- `settleHold`: which of the `panel_size + 1` units were never started. This is
  record bookkeeping, not an admission owner.
- `buildArbitrationRecord`: bounded, frozen, no ballot text.

## Decisions a reviewer should check

- **Fail-open is kept, but named.** Rule 1, `skipped_context`, `skipped_budget`
  and cap exhaustion commit the original as the spec says. When that original
  is a registered non-idempotent call, the plan and the record carry
  `unreviewed_effectful_commit: true`. Malformed ballots or an over-context
  panel request can therefore disable the veto; the record shows it happened
  but does not prevent it. Withholding instead is a spec change.
- **Role digest** is checked as sha256 of the instruction text. The spec only
  says each role has a digest.
- **Ballots with unknown keys abstain** as `malformed_json`.
- **Known gap, unchanged from the spec:** any argument change evades the
  digest refusal set, and a `final_answer` candidate whose revision emits an
  effectful tool commits through ordinary gates only.

## Not covered

All acceptance tests that need the real `AgentRuntime.run`: adapter-call
counts, byte-identical disabled baseline, envelope contents of the next
request, `arbitration_withheld` from `ToolRegistry.call`, slot exemption,
remaining admission capacity, unknown-usage and abort handling, IFC ingest.

## To unblock

1. Land a single admission owner with an all-or-none multi-call hold.
2. Add a candidate hold and raw wire-message retention to `AgentRuntime.run`.
3. Add the pre-invocation gate to `ToolRegistry.call` next to `hook_denied`,
   backed by `RefusalSet`.
4. Wire `planTurn`, `parseBallot`, `arbitrate`, `resolveRevision` into the run
   loop and add the real-runtime acceptance tests.
