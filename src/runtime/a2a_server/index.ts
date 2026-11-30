import { AgentRuntime } from '../agent_runtime';
import { canonicalCardDigest } from '../a2a/canonical';
import { validateA2AServerConfig, type A2AServerConfig, type A2AServerConfigError } from './config';
import { probeRuntimeSeams, type A2AServerRequiredSeam } from './seams';

export { canonicalCardDigest };
export type { A2AServerConfig } from './config';
export type { AgentCardDocument } from './card';

/**
 * Process-local task projection. No table is allocated while the server is
 * blocked: creating one would imply a run path that this slice must not open.
 */
export interface A2ATaskRecord {
  readonly id: string;
  readonly caller_id: string;
  readonly contextId: string;
  readonly status: {
    state:
      | 'TASK_STATE_WORKING'
      | 'TASK_STATE_COMPLETED'
      | 'TASK_STATE_FAILED'
      | 'TASK_STATE_CANCELED';
    message?: {
      messageId: string;
      role: 'ROLE_AGENT';
      parts: [{ text: string }];
    };
  };
}

export type StartA2AServerResult =
  | {
      ok: true;
      listening: false;
      reason: 'disabled';
      runsStarted: 0;
    }
  | {
      ok: false;
      listening: false;
      blocked: true;
      reason: 'seams_absent';
      missing: readonly A2AServerRequiredSeam[];
      runsStarted: 0;
      /** Client/server interoperability is not claimed. No A2A client ships. */
      clientCompatibility: 'not_claimed';
    }
  | {
      ok: false;
      listening: false;
      blocked: false;
      errors: A2AServerConfigError[];
      runsStarted: 0;
    };

/**
 * Opt-in A2A v1.0.0 JSON-RPC server entry.
 *
 * Disabled config starts no listener and does not construct a run.
 * Enabled config is validated, then refused without listen() because
 * AgentRuntime does not export principal binding, shared step/token/cost
 * admission, untrusted-data rendering, IFC ingestion, or an abort seam.
 * Those gaps are not simulated. No HTTP server, no queue, no run.
 *
 * Pinned spec: https://a2a-protocol.org/v1.0.0/specification/
 * Discovery path (not served while blocked): GET /.well-known/agent-card.json
 * Methods that would be spoken if unblocked: SendMessage, GetTask.
 * ListTasks and CancelTask are not delivered in this slice.
 * Empty or omitted A2A-Version is 0.3 and would be VersionNotSupportedError
 * -32009; this process never reaches that response because it does not listen.
 */
export function startA2AServer(config: A2AServerConfig): StartA2AServerResult {
  if (config.enabled !== true) {
    const validated = validateA2AServerConfig({ ...config, enabled: false });
    if (!validated.ok) {
      return { ok: false, listening: false, blocked: false, errors: validated.errors, runsStarted: 0 };
    }
    return { ok: true, listening: false, reason: 'disabled', runsStarted: 0 };
  }

  const validated = validateA2AServerConfig(config);
  if (!validated.ok) {
    return { ok: false, listening: false, blocked: false, errors: validated.errors, runsStarted: 0 };
  }

  const probe = probeRuntimeSeams({
    AgentRuntime,
    run: AgentRuntime.prototype.run,
  });
  if (probe.missing.length > 0) {
    return {
      ok: false,
      listening: false,
      blocked: true,
      reason: 'seams_absent',
      missing: probe.missing,
      runsStarted: 0,
      clientCompatibility: 'not_claimed',
    };
  }

  return {
    ok: false,
    listening: false,
    blocked: true,
    reason: 'seams_absent',
    missing: probe.missing,
    runsStarted: 0,
    clientCompatibility: 'not_claimed',
  };
}
