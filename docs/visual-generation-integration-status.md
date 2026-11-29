# Visual generation: integration blocked

This change does **not** implement or register cap_visual_generation_86. It supplies only real destination derivation and byte-association primitives, with unit tests. No renderer availability, safe publication, provenance validation or delivery is claimed.

## Inspection boundary

The supplied baseline identifies HEAD as `8ea9ea56c4102da8ee36f2c57b32be05e7770175`; this was not independently verified in a checkout. Supplied package scripts are `typecheck: tsc --noEmit` and `test: vitest run`. No filesystem, shell, Docker or test execution tool was available in this contribution session. Neither unit tests nor real-container tests were run here.

The supplied AgentRuntime exposes `ToolRegistryLike.call(name, args)`, `isIdempotent(name)` and optional `listSchemas()`. Its host configuration contains no workspace, supervisor, artifact-service or approver interface. The runtime allocates a call ID but calls the external registry without passing that ID. Thus this visible dispatch interface cannot bind the requested destination and approval to the runtime call ID before execution. Changing this alone would not establish the missing publication guarantees.

The supplied workspace and isolated-execution tests demonstrate existing mount APIs and resource checks, but do not publish their supervision, mutation-lock, generation or quarantine implementations. Their source filenames in the inventory are not evidence of reusable signatures. Likewise, the actual citation union, strict evidence resolver, SupportChecker and artifact export implementation were not supplied. They cannot safely be reconstructed from names or replaced with new parallel implementations.

## Implemented signatures

`src/runtime/visual_artifact_identity.ts` exports:

- `visualArtifactPath(callId: string): string`: SHA-256 over the exact UTF-8 runtime ID, yielding `visuals/<lowercase hex>.png`.
- `visualByteIdentity(bytes: Uint8Array): VisualByteIdentity`: digest and size of the supplied byte view.
- `sameVisualBytes(generation: VisualByteIdentity, exported: VisualByteIdentity): boolean`: strict digest/size association, rejecting malformed identities.
- `VisualByteIdentity { sha256: string; size: number }`.

These functions do not publish files, validate PNGs, establish receipt authenticity, resolve evidence or authorize exports. Matching bytes is necessary but not sufficient for receipt association: the eventual integration must independently check run scope, generation and principal authorization. No tool schema or proposed public renderer types are published as though those missing contracts were implemented.

## Required next integration work

Inspect the real registry/approval dispatcher, isolated supervisor, workspace mutator and export service before adding registration. Establish that unchanged canonical arguments and runtime call ID reach approval, and that no-overwrite publication uses the existing locked quota/generation/quarantine path. If those seams do not exist, the requested vertical slice remains blocked rather than falling back to a host renderer or a second runner.

Only after those contracts are available should the trusted renderer, image recipe, identity preflight, strict schema and current-run provenance resolver be wired in. Claim-support exclusion must apply through recall as well as direct citations. Container tests must separately establish actual rendering, isolation and banner containment; fixtures can establish orchestration only. Baseline runtime schemas and behavior are unchanged by this contribution.
