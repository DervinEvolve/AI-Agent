# Sealed Reference Oracle (`cap_reference_oracle_92`) — status

**Status: module shipped; AgentRuntime mounting blocked on missing seams.**

Result label: *orchestration, comparison and launch arguments verified against fakes; real container isolation of the bundle not exercised in CI.*

## What is in `src/runtime/reference_oracle/`

| Export | Purpose |
| --- | --- |
| `createProbeReferenceTool(config, seams)` | Returns `null` when `enabled` is false. Throws `OracleStartupError` for a digest mismatch, missing ack, missing port, missing seams, out-of-range limits or a rejected co-mount. Otherwise returns the `probe_reference` tool. |
| `compareOutputs(candidate, expected, mode)` | Byte comparison over complete captures. `first_diff_offset` indexes the **normalized** captures. |
| `createDockerOracleExecPort(docker, options)` | Execution port. Builds the launch arguments and does the cleanup. |
| `classifyProbeReference`, `checkProbeCitation` | The classifier rule and the evidence rule as pure functions, ready to register once the runtime has somewhere to register them. |
| `referenceOracleMountStatus(runtimeModule)` | Reports which runtime seams are missing. |

## Why it is not mounted on AgentRuntime

`agent_runtime.ts` on main (b15d6a2) offers none of the seams the spec requires, and the spec forbids editing that file:

- **Recovery-neutral registration:** `recall` is hard-coded as the only slot-exempt tool (`isRecall`).
- **EvidenceValidator extension:** there is no hook for a `stale_candidate` rule.
- **Workspace lock and generation:** neither is reachable from `HostConfig`.
- **Host abort:** `run()` takes no abort signal.
- **Lifecycle completion gate:** nothing lets a tool block a completion claim.

The tool therefore takes those as explicit host ports (`OracleHostSeams`: workspace `resolveCandidate` / `generation` / `withLock`, and a run gate with `blocked` / `signal` / `deadlineAt`). The acceptance tests that need the real runtime are **not** covered: citation through EvidenceValidator, a byte-identical ledger, approval/hook/IFC denial, and disabled-mode request bytes. Symlink refusal is delegated to the workspace port and only exercised against a fake.

## Isolation design

- **Reference container:** the bundle is written to a fresh host stage directory and bind-mounted read-only at `/oracle`. No workspace is mounted. The stage is removed after the run, and its removal counts toward `cleanup_confirmed`.
- **Candidate container:** the workspace volume is mounted read-only at `/workspace`. No bundle is mounted. `PYTHONDONTWRITEBYTECODE=1` is set so a read-only workspace does not cause spurious failures.
- **Both containers:** `--network none`, `--read-only`, `--cap-drop ALL`, no-new-privileges, and memory, pids and CPU limits.
- **Stage location:** `forbiddenRoots` rejects a stage root inside the workspace, checkpoint, artifact or trial-copy roots.
- **Stderr:** `OracleExecResult` has no stderr field, and port exceptions are dropped rather than forwarded.

This is access separation, not secret detection. A reference that prints its own source discloses it, and with `reveal: 'expected'` an agent can reconstruct the reference's behaviour by probing. `stdoutDisclosureAck` and the default-off scored-evaluation co-mount are the controls for that.

## Open points

- `OracleDockerCli` is a new, narrower interface than the run_code `DockerCli`, because the oracle needs stdin bytes and must not receive stderr. An adapter over the real CLI is still to be written.
- The stage directory is mode `0711` and the bundle file `0444`, so the container user can read it. Other local users on the host who learn the random directory name could read it for the duration of one execution.
