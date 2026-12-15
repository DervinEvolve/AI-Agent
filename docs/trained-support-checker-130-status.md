# Trained support checker (`cap_trained_support_checker_130`)

Status: **exploratory registry row only. Not qualified. Not an improvement. Not invocable. Not mounted.**

Machine-readable fields live on `capTrainedSupportChecker130` in `src/capabilities/cap_trained_support_checker_130.ts`: `status=exploratory`, `qualified=false`, `deployable=false`, `invocable=false`, `mounted=false`. Identity and routing must not treat a description-only capabilities entry as a live skill.

The row does not store lab pass-band numbers. Exploratory lesson notes stay in that module. Publication and claim-support policy remain the existing blockers:

- `docs/claim-support-preflight-blocker.md`
- `docs/held-candidate-pipeline-status.md`

`cap_checker_qualification_71` is not in this repository. This record cannot mint a `QualificationRecord`. The adapter is not deployed, kept, or cited as qualified.

Expected overlap is the shared 3-way labels (`supported`, `contradicted`, `insufficient`) only. Premises and numbers stay disjoint. Label-vocab overlap is not a leakage waiver.

Lesson pin: `Qwen/Qwen3.5-4B`, `chat_template_kwargs.enable_thinking=false`, `max_answer_tokens=32`, first-line scope, one-word answer. The model thinks by default. The template hardcodes the opening think tag, so only the closing tag is generated; that preamble fails and is never stripped or guessed. Qwen3.5 does not honor `/nothink`.
