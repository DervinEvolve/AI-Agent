# Repo patch delivery (`cap_repo_patch_delivery_119`, `delivery_retry_120`)

Status: **specified, not proven.** The in-container round trip has not executed anywhere.

## What this change contains

- `src/runtime/repo_patch_delivery.ts`
  - Argv builders. Every diff and show argv, and log with a patch, carries `--no-ext-diff --no-textconv`. `status`, `cat-file`, `ls-files` and log without a patch carry neither. `diffFlagsPolicyOk` checks this rule.
  - The export diff is exactly `git diff --binary --full-index --no-ext-diff --no-textconv <base_commit> <tree_sha>`.
  - `exportRepoPatch`: temp index and temp `GIT_OBJECT_DIRECTORY`, `read-tree`, `add -A`, `write-tree`, diff. Binary blobs are written to the helper's own temp object directory before `write-tree`, and each entry reports `new_blob_in_export_object_dir`, so no caller has to inspect a discarded directory.
  - `verifyRepoPatch`: fresh clone, temp index at base, `git apply --binary --cached`, `git cat-file -e <oid>` against the verifier's temp object directory with no alternates, `write-tree`, compare with `tree_sha`.
  - `core.fileMode=true` is pinned on every git call, so the 100644 to 100755 change cannot vanish.
  - Refusals raised before git starts are `started=false`, `slot_exempt=true`.
  - `isErrnoLike` type guard (the TS2339 repair). No `any`, `as`, `!` or ts-suppress comments are used.
- `src/runtime/repo_patch_preflight.ts`: runs the existing `probeIsolatedPython` against the real `docker` binary and returns the recorded reason.
- `src/runtime/__tests__/repo_patch_delivery.test.ts`: argv, refusal and type-guard tests run everywhere. Real-git tests cover an added file, a deleted file, a binary change and a mode change in one fixture, plus a repo-configured textconv driver.

## What it does not contain

- **No in-container arm.** Bundle ingest, `repo_inspect`, the workspace mutator edits and `run_check` from e119 are not on main, and the workspace manager source was not available to the author. The real-git tests run host git. They exercise the export helper and the verifier, not the container path.
- The container test always attempts the rootless preflight, prints its reason, and then reports skipped. If the preflight passes it still reports the round trip as unexecuted. A skip is not a pass.
- **e119 historical diagnosis: blocked.** The closed e119 branch could not be fetched in the authoring environment, so its tested SHA and its TS2339/TS2322/TS2345 diagnostics are not recorded here. This was rebuilt from main `7263b80d947d7e93efca5c25b124eef586fdb6d6`. No e119 call site exists on main, so the TS2345 repair had nothing to apply to; no production parameter type was changed.
- `tsc --noEmit` and the suite were not run by the author before pushing. CI and the Sprite run are the first execution.

## Known limits

- Repository-local `filter.*.clean` config and `.gitignore` are honoured by `git add`. The helper pins config on the command line but does not neutralise repo-local filter drivers.
- The verifier clones a local path and is not a bundle reader.
- `inspect` on the host Docker adapter fails closed if the container still exists, because the existing-container result shape was not visible.

## Per-environment record (fill in from the run output)

| Environment | Host-git round trip | In-container round trip |
| --- | --- | --- |
| Sprite | see `npm test` output | unexecuted (reason printed by the test) |
| CI | see job log | unexecuted (reason printed by the test) |

Open obligation: build the container arm and execute the round trip where the rootless preflight passes.
