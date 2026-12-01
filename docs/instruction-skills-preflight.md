# Instruction skill packs: delivery blocked

Requested PR title: **Add host-pinned instruction skill packs**

Capability: `cap_instruction_skills_93`. Status: **not implemented or mounted**. No standalone loader, adapter wrapper, tool-output promotion, or replacement runtime loop is shipped.

## Inspection evidence

The supplied source snapshot identifies main as `b15d6a2edc5c4147aa729a5f768f54a13f27e2f3`. This is the supplied SHA, not an independently fetched HEAD. The complete supplied `src/runtime/agent_runtime.ts`, context modules, package manifest, and mount-status documents were inspected. No command-execution facility was available: Node version, baseline typecheck, baseline tests, and fresh-HEAD verification remain unverified. No successful CI or runtime acceptance result is claimed.

## Verified exported interfaces

The supplied runtime exports these signatures:

```ts
class AgentRuntime {
  run(task: string, adapter: ModelAdapter, hostConfig: HostConfig): Promise<RunReport>;
}
interface ModelAdapter {
  complete(request: unknown): Promise<{
    response: unknown;
    usage?: UsageInfo;
  }>;
}
interface ToolRegistryLike {
  call(name: string, args: Record<string, unknown>): Promise<ToolResultLike>;
  isIdempotent(name: string): boolean;
  listSchemas?: () => ToolSchemaLike[];
}
```

`HostConfig` exposes registry, tool schemas, classifier, contract, budget/deadline limits, and preview limit. It exposes no mount, rendering-section, selection-admission, or settled-selection callback.

The supplied context modules export:

```ts
function assembleContext(input: AssembleContextInput): AssembleContextResult;
function measureRequestBytes(request: unknown, responseHeadroomBytes = 0): number;
type RequestBuilder = (digest: string | null, retained: readonly TurnGroup[]) => unknown;
```

`DigestCompactor.render(groups: readonly TurnGroup[], buildRequest: RequestBuilder): CompactionRender` accepts a request builder, but `AgentRuntime` neither imports nor invokes this compactor. The runtime instead constructs its own `RuntimeContextManager` and calls its `render` method internally. That module's contents were not supplied, so its exported signature is not asserted here. The independent context APIs do not establish a mounting seam in this runtime.

## Missing behaviors at the actual runtime boundary

| Required seam | Finding from supplied runtime |
| --- | --- |
| Runtime mounting | No `HostConfig` facility installs run-local manifest state or lifecycle callbacks. Registry schemas alone can expose tools, not a host-guidance section. |
| Non-compacted rendering and admission measurement | Rendering receives task, fixed runtime instructions/state, transcript, schemas, and byte limit. There is no injected catalog or selected-page inventory and no external prospective-request admission callback. A separate byte-measurement helper cannot govern this internal request by itself. |
| Settled-dispatch selection commit | The runtime awaits `registry.call`, then stores/classifies the returned result. No runtime-owned staged selection is committed after checking successful settlement and cancellation. Callback-side mutation would not supply the required guarantee. |
| Recovery-neutral registration | Neutral treatment is hard-coded to `action.toolName === 'recall'`; that boolean is passed to `ledger.admit` and `ledger.record`. Every other registered tool follows ordinary classification/accounting. No registration flag exposes neutral accounting for skill tools. |
| Receipt-only evidence | All stored calls enter the observations and tool-output maps passed to finalization. There is no mount hook to mark skill receipts as unavailable procedural or claim-support premises. The precise validator internals were not supplied; their absence is not inferred, but no usable receipt-specific integration is exposed here. |

These missing integration behaviors prevent composition without editing `agent_runtime.ts`. Returning selected text through `ToolResult` would not fix them: it would put guidance through the ordinary untrusted observation channel. Wrapping `ModelAdapter.complete` would bypass runtime-owned admission and disclosure semantics. Neither workaround is acceptable.

## Independent dependency blocker

The supplied `package.json` does not declare `yaml`. The requested parser requires maintained YAML v2 pinned in the package manifest and lockfile, while this contribution is forbidden to edit package manifests. No handwritten parser or undeclared transitive dependency is substituted.

## Required follow-up

First provide the runtime-owned mounting, prospective rendering/measurement, settled commit, recovery-neutral registration, and receipt-only evidence seams. Publish their actual exported signatures and demonstrate their use through the existing runtime before implementing the loader or delegating test work. Separately authorize the pinned YAML dependency change.

Then verify the current SHA and Node version and retain baseline typecheck/test exit codes. Inspect actual IFC, discovery, approval, hook, and configuration APIs before defining supported co-mounts or rejection reasons; filenames alone do not establish these interfaces. Only after those gates pass should `src/runtime/instruction_skills/index.ts` publish the requested types, ingestion API, and mount API and run the specified real-runtime acceptance tests.

No instruction-skills exports or tests were introduced because the specification explicitly requires stopping when these runtime seams are missing. Existing runtime behavior and capability reporting remain unchanged.
