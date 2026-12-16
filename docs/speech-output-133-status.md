# Speech output (`cap_speech_output_133`): integration blocked

This change does **not** implement or register `cap_speech_output_133`. No speech synthesizer, `speak` tool or provider client is added, and nothing is simulated.

## Why blocked

The spec requires three seams that were not found in the files supplied for inspection:

1. A host authorizer that approves the exact UTF-8 bytes for `purpose='speech_synthesis'`.
2. A binary-safe trusted container mutator that writes under `/workspace/speech/` with no-symlink and no-overwrite semantics.
3. An `export_artifact` service that issues receipts carrying `artifact_id`.

The supplied `AgentRuntime` registry interface (`call(name, args)`, `isIdempotent(name)`, `listSchemas()`) has no authorizer or mutator hook. The existing workspace mount (`run_workspace_mount`) exposes only read-only `run_code` mounts and a quarantine ledger. The UTF-8 file tools are not shown in a form that permits a prefix refusal.

A host-side file write or an in-memory fake would violate the spec, so none is provided.

## Design notes for the eventual implementation

- Build the request JSON once and hash the same UTF-8 bytes that are authorized and sent. Reject lone surrogates before authorization. Count code points with `Array.from`, not `.length`.
- Derive the file name as `<sha256>.<ext>` from the audio bytes, never from model input.
- Read the response as a stream with a running counter and abort at cap+1 bytes. Do not trust Content-Length. An over-cap body writes nothing and returns `speech_oversized` with `started=true`.
- Reject non-2xx responses, a wrong Content-Type and JSON bodies.
- Pin a single response format. WAV duration comes from the RIFF byte rate and data size checked against the body length. For MP3 `duration_ms` is `null`.
- Startup must explicitly reject each of the five co-mounts: durable, session, composed, router and parallel-batch. Each needs its own test.
- CI uses a localhost `http.createServer` fixture with no key. A live smoke test is separate and opt-in.
