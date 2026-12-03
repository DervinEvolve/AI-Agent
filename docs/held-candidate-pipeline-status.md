# Held-candidate pipeline (`cap_held_candidate_pipeline_101`) - status

Status: **coordinator kernel implemented; AgentRuntime mount blocked.**
No startup exclusion (conflict_79_165, conflict_98_213) is lifted by this change.

Base: main `4982d7f0fd0e294d89a4155f24b47903f3e4e507`. The hard-gate clean-clone
inventory (Node version, baseline `tsc`, test counts) was **not** run: the
authoring environment had no command execution. Statements below come from the
file contents that were supplied (`agent_runtime.ts`, the two structured-output
test files, three preflight-blocker docs) and the repo file list.

## Why the runtime mount is blocked

| Required by spec | On main |
| --- | --- |
| cap 98 diff review | absent (`docs/diff-review-preflight-blocker.md`) |
| cap 33 self-review | absent (`docs/answer-self-review-preflight-blocker.md`) |
| claim support | absent (`docs/claim-support-preflight-blocker.md`) |
| caps 78 / 79 | no source visible |
| pre-finalize seam in `AgentRuntime.run` | absent: `final_answer` goes straight to `ledger.closeOnFinalize()` and `finalizer.finalize(...)` |
| multi-call admission hold | absent: `RecoveryLedger.admit` admits one tool call; token/cost caps are read-only counter comparisons |
| workspace generation / lock, non-store IFC ingest | not on `HostConfig` |

The spec says to report blocked when 80 and 98 are not both on main, and not to
add a loop, ledger or Finalizer. So `agent_runtime.ts` is unchanged and the
pipeline is not invoked by any run.

## What is implemented (`src/runtime/held_candidate/index.ts`)

Exports: `HeldCandidatePipelineConfig`, `HeldCandidateStage`, `StageInput`,
`StageOutcome`, `CandidateBinding`, `PipelineRecord`,
`mountHeldCandidatePipeline(config, ports)`, plus `MAIN_STAGE_MANIFEST`,
`STAGE_ORDER`, `STAGE_CLASS`, `REJECTED_CO_MOUNTS`, `strictJsonStage`.

- Fixed stage order; new candidate bytes re-enter at stage 2; self-review sees the first candidate only.
- Uses cap 80's real `HeldCandidateSeam` and `digestText` for the held candidate and its sha256 binding.
- Mandatory gates re-run on every new binding; `skip` / `fail_open` from one ends incomplete.
- Optional reviews run once; later candidates record `review_not_rerun`.
- Each (digest, generation, snapshot, stage, mode) runs at most once; identical re-submitted bytes end `candidate_unchanged` rather than reusing a verdict.
- A continuation needs a hold from the `acquireHold` port (continuation + remaining mandatory inference + finalization). A refused hold means zero calls and no feedback handoff.
- Feedback is redacted (if a redactor is supplied) and passed to the IFC ingest port before continuation inference.
- Blockers are checked in strict precedence at entry, before and after every await, and at publication.
- Binding is revalidated after every stage and under the lock at publication; at most 2 stale restarts, then `stale_binding`.
- Startup rejects: unknown stage, stage not in manifest, stage without mount, missing `evidence_validator` / `lifecycle`, manifest mechanism mounted outside, listed co-mounts, IFC without ingest seam, `maxTotalContinuations` outside 0..5.
- `{enabled:false}` returns `pipeline: null` and touches no port.

All runtime-facing dependencies (admission hold, binding reader, blockers,
continuation runner, workspace lock, publish) are host-supplied ports. They are
interfaces, not implementations of the missing seams.

## Tests

`src/runtime/held_candidate/__tests__/held_candidate_pipeline.test.ts` drives the
coordinator with scripted stages and ports. The ordinary_revise tests pass an
explicit test manifest that marks `diff_review` available; that is a kernel
test, not the real cap 98 mount. The spec's "real AgentRuntime with real
structured-output and diff-review mounts" acceptance tests are **not** covered.

## Deviations from the spec

- Invocation key includes workspace generation and snapshot digest, so mandatory gates can re-run on the same bytes after a stale restart.
- `candidate_bytes` is a UTF-8 string (matches `HeldCandidateSeam`).
- `verifier_repair` is not modelled; 78 is only a rejected co-mount.
- `strictJsonStage` checks strict-JSON well-formedness only; it does not call cap 80's schema validator, whose signature was not inspected.

## To unblock

1. Land cap 98 (and its workspace generation / lock seam).
2. Add a pre-finalize seam and a multi-call admission hold to `AgentRuntime`.
3. Adapt the real `EvidenceValidator`, cap 80 validator and `Finalizer` as mounts, set `diff_review.available` in `MAIN_STAGE_MANIFEST`, and add the real-runtime acceptance tests.
