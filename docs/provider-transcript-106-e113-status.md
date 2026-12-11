# cap_provider_transcript_106 — delivery_e113 status

Base: main `bf1cbaa2ba96c43cb02d9e76fe9ebcde619f3b79`.

Requirements and executed evidence are kept apart below. Nothing in the
"declared" section is a claim that it passed; the only executed evidence is the
CI / sandbox `vitest run` output attached to the PR.

## Facts read from main (printed file contents, not executed)

The matrix test `src/runtime/__tests__/cap_provider_transcript_106_matrix.test.ts`
exists on main. Its two import lines are:

```ts
import { ActionDecoder, type DecodedAction } from '../action_decoder';
import { serializeChatCompletionRequest, serializeRequest } from '../request_serializer';
```

`src/runtime/__tests__/request_serializer.test.ts` and
`src/runtime/__tests__/native_envelope.test.ts` also exist on main and import
`serializeRequest`, `serializeChatCompletionRequest`, `ChatCompletionPayload`,
`decodeNativeEnvelope` and `makeNativeAssistantMessage`.

## Declared by this PR (tests added, results come from CI only)

`src/runtime/__tests__/cap_provider_transcript_106_e113_cases.test.ts`, one test
per named case, each with its own kind/reason diagnostic:

- native: a well-formed single native call decodes `native`.
- legacy: an envelope without `tool_calls` decodes `legacy`.
- malformed: three malformed envelopes each decode `rejected`.
- continuation: the assistant message is serialized with `tool_calls` unchanged,
  `reasoning_details` deep-equal when present and the key absent when it was not
  supplied, followed by `{role:'tool', tool_call_id, content}` where
  `tool_call_id` is the provider call id, in a fixture whose runtime call id
  differs and must not appear on the wire.
- "batch dispatcher not mounted": two calls in one turn are rejected, as slice
  policy only (conflict_108_226), not as part of `decoder_kind_contract`.

Assertions use `'rejected' | 'legacy' | 'native'`, never `'tool_call'`.

## Not done, and why

- **step_0 probe was not executed by the author.** No test was run at the e110
  CI SHA or on main before writing this PR, so which branch (pass / fail /
  could-not-run) main is on was not established beforehand. If CI shows the
  existing matrix green, the seam was already green and this PR only adds the
  named cases.
- **Adapter identity assertion (branch_fail item 1) is not included.** The
  OpenAI-compatible adapter's source and its request-building call site were
  not visible to the author, so the call site is not quoted and no `toBe`
  identity test against the adapter's binding was written. No export was added
  or renamed; `request_serializer` is untouched.
- **Rejection reason wording is reported, not asserted.** The decoder source
  was not visible, so the tests print the `reason` field in diagnostics when
  it exists but do not pin its text.
- **Decoder predicate (item 5) untouched.** No decoder code was changed.
- **Zero-test-count rule.** A run that exits 0 with zero matrix tests collected
  is could-not-run, not pass. That has to be read from the reporter's test
  count; this PR does not change vitest configuration to enforce it.
- The martybytes field guide cited by the spec was not located; the
  requirements-versus-evidence rule here rests on the spec's own wording.

Compaction co-mount, batching and any live arm stay deferred.
