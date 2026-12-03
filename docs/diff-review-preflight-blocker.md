# Bounded In-Run Diff Review (`cap_diff_review_98`) — Preflight Blocker

Status: **blocked at mandatory preflight gate; not implemented**.

## Baseline & Environment
- Main HEAD SHA: `c7af3b1f26886292fa486a22443e17106e88fe01`
- Baseline `tsc --noEmit` and `vitest run`: not executed (no command-execution tool in this environment).

## Verified Existing Signatures
- `src/runtime/agent_runtime.ts`:
  - `ModelAdapter`: `complete(request: unknown): Promise<{ response: unknown; usage?: UsageInfo }>`
  - `AgentRuntime.run(task: string, adapter: ModelAdapter, hostConfig: HostConfig): Promise<RunReport>`
- `src/capabilities/secret_redactor.ts`:
  - `redactString(text: string): RedactResult`
  - `redactOutboundString(text: string): string`
  - `containsSecret(text: string): boolean`
  - `redactObject<T>(obj: T): T`

## Missing Required Seams (Halted per Gate)
Per the pre-implementation gate, `src/runtime/agent_runtime.ts` was not edited to invent missing seams, and no standalone reviewer was created under `src/runtime/diff_review/`.

1. **Workspace snapshot/diff & lock seam**: `HostConfig` has no mounted workspace port, generation/snapshot-digest reader, unified diff builder, or workspace lock / writer-quiescence seam (`UNAVAILABLE_SERVICES.workspace === 'unavailable'`).
2. **Held-candidate / pre-finalize seam**: On `action.kind === 'final_answer'`, `AgentRuntime.run` immediately calls `ledger.closeOnFinalize()` and `finalizer.finalize(...)` and returns; there is no pre-finalize hook to hold the candidate, run `purpose='diff_review'`, inject `DiffReviewFeedback`, or grant an ordinary revise round.
3. **Non-store IFC `TaintIndex` ingest seam**: Not exposed on `AgentRuntime` / `HostConfig`.
4. **Disclosure authorizer & abort/cancellation seam**: `HostConfig` has no disclosure authorizer or abort signal for `purpose='diff_review'`.

## Next Step
Implement the required workspace generation/lock, held-candidate/pre-finalize, disclosure-authorizer, and non-store `TaintIndex` seams in `AgentRuntime` first, then implement `src/runtime/diff_review/` (`DiffReviewConfig`, `DiffReviewFinding`, `DiffReviewRecord`, `DiffReviewVerdict`, `mountDiffReview`).
