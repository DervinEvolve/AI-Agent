# Agent profiles, compatibility matrix, and run CLI

Inspected source revision `98307623e0742610b78bc7e8423782021e256b26`. Package scripts: `typecheck` (`tsc --noEmit`), `test` (`vitest run`). `AgentRuntime.run(task, adapter, hostConfig)` and `ModelAdapter.complete` are the live signatures. No second agent loop was added.

## Trusted configuration

`agent run --profile <coder|researcher|analyst> --task <text>` loads host policy only from an injected `AgentProfileConfig` or `AGENT_HOST_CONFIG_JSON`. Task text is not parsed as policy, mounts, approval, or destinations. Credential values are never printed: logs may include `credential_present` and `credential_ref` only.

`{ enabled: false }` leaves the baseline `AgentRuntime` path unchanged.

Profile budget defaults cannot raise host `max_steps`, `max_turns`, `max_tokens`, or `max_cost`.

Effectful mounts require a host authorizer. If approval is active and no authorizer is supplied, the default is deny and construction fails closed. If approval is absent, effectful tools require `acknowledgeAbsentApproval: true`. That acknowledgment is never synthesized. IFC is reported `active`, `absent`, or `not_configured` from host configuration only.

## Mount mapping

Required coder mounts include `run_command`, which is not in the inspected tree, so coder construction returns `profile_mount_missing` before inference. `code_navigation_checks`, `lesson_memory`, and `qualified_claim_support` are absent (`not_mounted`). Present code (`workspace`, `run_code`, `web_research` via external search, `artifact_io`, knowledge recall, digest compaction, document understanding, visual artifacts, hooks) is not imported here because those module exports were not inspected; the host must supply the service seam. Unconfigured present optional mounts stay `not_configured` and are not activated by a later merge.

## Compatibility matrix

`AgentRuntime` has no side-effect-free startup rejection function to extract without inventing checks. `sharedStartupValidation` therefore reports `blocked_validator_absent`. `generateCompatibilityMatrix` calls that same seam, performs no startup, network, or inference, and marks pairwise and full-profile records `unchecked` separately. Unchecked is not acceptance. The digest is SHA-256 over RFC 8785 canonical JSON (`src/runtime/a2a/canonical.ts`).

## Live evidence

A live trial is not attempted unless a compatible adapter, required services, and a session endpoint are all present. Otherwise the CLI reports `blocked_adapter_absent`, `blocked_endpoint`, or `blocked_required_service`. Protocol failures are `adapter_mismatch`. Localhost non-streaming `reasoning_details` replay is a separate fixture result, not a live score. One live trial would be descriptive only; this contribution does not claim one was run.
