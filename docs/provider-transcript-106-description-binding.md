# cap_provider_transcript_106 — description bound to the probe result

Base: main `e2b2d501d2a1b0dcc0b376cf38e2762b2b836630`.

## What was asked

Set `capabilities.capabilities[id=cap_provider_transcript_106].description`,
with the proposed value `{}`.

## What was done instead, and why

`{}` was **not** written. It is an empty object in a slot the task itself
describes as a string, and it carries no probe result. Writing it would either
fail validation or erase the existing description.

`src/runtime/provider_transcript_106_description.ts` adds:

- `runProviderTranscript106Probe()` — runs six cases (native, legacy, three
  malformed, continuation replay) against the real `decodeNativeEnvelope` and
  `serializeRequest`. Outcome is `pass`, `fail`, or `could_not_run` (zero cases
  executed is `could_not_run`, never `pass`).
- `describeProviderTranscript106(probe)` — a deterministic non-empty string
  that states the outcome and names any failing case.
- `applyCapabilityDescription(spec, id, description)` — path-scoped write of
  `.description` only. It throws `description_not_string` for `{}` and any
  other non-string, and `description_empty` for blank strings. Sibling entries
  and other subfields (`decoder_kind_contract` included) keep reference
  identity; the input is not mutated.
- `bindProviderTranscript106Description(spec)` — the two steps combined.

## Not done

- The spec document holding `capabilities.capabilities[...]` is not among the
  repo files visible to the author and is outside the writable paths, so the
  field itself was not edited. Whoever owns the spec can call
  `bindProviderTranscript106Description` on it.
- The probe outcome is not recorded here as a fact. It is computed when the
  code runs; the only executed evidence is the CI / sandbox `vitest run`
  output on this PR, where
  `src/runtime/__tests__/provider_transcript_106_description.test.ts` asserts
  the outcome is `pass` and prints per-case diagnostics otherwise.
- No decoder, serializer, or `decoder_kind_contract` code was changed.
