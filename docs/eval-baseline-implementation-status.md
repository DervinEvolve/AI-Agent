# Core-paired-v1 trial arm

Live arm is blocked in this authoring session: `LAB_MODEL_API_KEY` was not available to the contribution check, so no live `AgentRuntime` report was produced. CI stays on the keyless localhost fixture.

`runCorePairedTrial` lives in `src/runtime/eval_baseline_blocked.ts`. Absent live config runs both admission arms as orchestration evidence (`score_available` false). A live score requires a non-loopback host, key, model `google/gemini-3.8-flash`, and a reasoning_details replay seam. Tokens and cost stay `unavailable`.
