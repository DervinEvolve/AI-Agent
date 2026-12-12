# cap_provider_transcript_106 — delivery_gate_118

Gate id: `capabilities_continuation_delivery_118`. Base: main `e2b2d501d2a1b0dcc0b376cf38e2762b2b836630`.

This note records the gate's decision procedure. It is documentation only: no production code, serializer, runner or test configuration is changed, and `decoder_kind_contract` and the capability description are not touched.

## Existing coverage on main (read, not executed by the author)

- `src/runtime/__tests__/cap_provider_transcript_106_matrix.test.ts` covers the ActionDecoder matrix and serializer byte identity.
- `src/runtime/__tests__/cap_provider_transcript_106_e113_cases.test.ts` covers native, legacy, malformed, continuation and the batch-not-mounted slice policy.
- `request_serializer.test.ts` and `native_envelope.test.ts` cover the production serializer and envelope decoder.

## Decision

- pass: equivalent regression coverage already exists, so no further test PR is needed.
- fail: limit changes to the failing continuation seam and classify it as a type-contract or runtime matrix failure, naming the actual diagnostic.
- could-not-run: record the blocker, exit codes and test counts, and claim no matrix result.
- historical CI repair: reproduce at the exact tested SHA from the CI record, never the moving PR head.

## Validation required before merge

Run `npm run typecheck`, each added test file directly, and the full `vitest run` on the exact contribution commit, keeping exit codes separate. Vitest passing establishes neither typechecking nor matrix coverage. Any later edit invalidates the validation.
