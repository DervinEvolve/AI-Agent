# cap_live_core_trial_105: Delivery Gate 109 & Decode Boundary Verification

## Context

In accordance with `capabilities.capabilities[id=cap_live_core_trial_105].delivery_gate_109`:

- **step_0 SHA**: `9bb7a3d3d67710d9a0830e1db667d132cb97e408`
- **Branch selection**: Branch B was executed to isolate and rigorously verify the decode boundary of `cap_provider_transcript_106` before opening live model access.

## Shipped Deliverables

1. **Continuation Probe Test Suite** (`src/runtime/__tests__/continuation_probe.test.ts`):
   - **Probe (a)**: Bare assistant message with single native tool call and JSON string arguments decodes cleanly to `tool_call` action with and without `reasoning_details`. Rejects non-JSON string arguments.
   - **Probe (b)**: Messages where `tool_calls` is `undefined`, `null`, or `[]` fall back to legacy action decoding while preserving opaque `reasoning_details`.
   - **Probe (c)**: Non-array `tool_calls` values (`false`, `0`, `""`, `{}` etc.) fail closed with `kind: 'rejected'` and produce zero tool dispatches.
   - **Probe (d)**: Two-turn localhost HTTP roundtrip verifies that `tool_calls` and `reasoning_details` are echoed exactly and unchanged in the next request.
   - **Bare choices[0].message HTTP test**: Verifies that `choices[0].message` delivered over real HTTP arrives unmutated and decodes directly via `decodeNativeEnvelope`.

2. **Exported Fixture Builder** (`src/runtime/continuation_fixture.ts`):
   - Exports `buildChatCompletionFixture` and `buildContinuationFixture` to construct standard OpenAI-compatible completions carrying bare assistant messages, tool calls, and opaque continuation fields.
