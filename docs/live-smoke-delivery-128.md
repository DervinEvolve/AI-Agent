# cap_live_smoke_delivery_128

Bounded retry of the continuation-gate typing failure from closed PR 215. This is not a new evaluator, runner, loop, or reporter.

`src/runtime/live_smoke_continuation_gate.ts` was absent on the inspected main tree, and no core-paired runner is mounted there. This change adds only the gate assessor and policy tests. It does not call a host endpoint and does not invent a second loop. Live arm stays unexecuted: `pass_count` is null, `score_available` is false, and all six baseline task ids are retained as not executed. A null pass count is not a zero score.

`testedSha` is an argument equal to `git rev-parse HEAD` of the tree just tested. No commit SHA is baked in as authority.

Fixture builders annotate map callbacks as `GateFileEvidence` and `GateCaseEvidence` so the status literal stays `'passed' | 'failed' | 'skipped' | 'todo'`. Evidence is rebuilt with spreads. The assessor copies its input and does not assign to `files` or `exitCode`. `CommandResult` includes `timedOut`.

A gate pass requires a clean tree, matching rev-parse SHAs, exit code 0, `timedOut` false, finite non-negative `elapsedMs`, and every required reporter title actually emitted as passed. Dirty tree, invalid SHA, missing files, could-not-run, title mismatch, skipped, and todo block the live arm. A reproduced failing invocation is `matrix_failed` and is still not a live score. Scripted tests here are policy only.
