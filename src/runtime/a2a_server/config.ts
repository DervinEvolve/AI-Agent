import { deepFreeze } from '../a2a/canonical';

/** Process-local limits. Count limits are not a spending cap. */
export const A2A_SERVER_LIMITS = {
  maxCallers: { default: 4, hard: 8 },
  maxConcurrentTasks: { default: 2, hard: 4 },
  maxConcurrentTasksPerCaller: { default: 1, hard: 2 },
  maxTasksPerProcess: { default: 8, hard: 32 },
  maxConnections: { default: 8, hard: 32 },
  maxMessageBytes: { default: 8192, hard: 32768 },
  maxRequestBytes: { default: 32768, hard: 131072 },
  maxArtifactBytes: { default: 32768, hard: 65536 },
  headerTimeoutMs: { default: 5000, hard: 15000 },
  bodyTimeoutMs: { default: 10000, hard: 30000 },
  requestTimeoutMs: { default: 30000, hard: 120000 },
} as const;

export type A2AServerLimitName = keyof typeof A2A_SERVER_LIMITS;

export interface A2ACallerBinding {
  caller_id: string;
  principal: string;
  /** sha256 hex of the bearer token. Never the token itself. */
  token_sha256: string;
}

export interface A2AServerBudget {
  maxSteps: number;
  maxInferenceAttempts: number;
  maxTokens: number;
  maxCost: number;
}

/**
 * Opt-in host config. Only `enabled` is required so `{ enabled: false }`
 * typechecks. Enabled mode is validated and then refused at the seam gate
 * until principal, admission, untrusted rendering, IFC, and abort exist.
 */
export interface A2AServerConfig extends Partial<Record<A2AServerLimitName, number>> {
  enabled: boolean;
  bindHost?: string;
  port?: number;
  /** Host acknowledgement required before any non-loopback bind. */
  bindAck?: boolean;
  /** Documented trusted HTTPS terminator; raw public HTTP is unsupported. */
  tlsTerminationAck?: boolean;
  authorityMode?: 'data' | 'task';
  /** Required for task mode. */
  taskAuthorityAck?: boolean;
  /** Frozen host task template. Required for data mode. */
  dataModeTemplate?: string;
  callers?: A2ACallerBinding[];
  serverAllowedTools?: string[];
  budget?: A2AServerBudget;
  /** Explicit co-mount names currently active in the process. */
  activeCoMounts?: readonly string[];
  agentName?: string;
  agentDescription?: string;
  skills?: { id: string; name: string; description: string }[];
}

export interface A2AServerConfigError {
  code: string;
  field: string;
}

export type FrozenA2AServerConfig = Readonly<Record<A2AServerLimitName, number>> & {
  readonly enabled: boolean;
  readonly bindHost: string;
  readonly port: number;
  readonly authorityMode: 'data' | 'task';
  readonly callers: readonly Readonly<A2ACallerBinding>[];
  readonly serverAllowedTools: readonly string[];
  readonly budget: Readonly<A2AServerBudget>;
  readonly dataModeTemplate: string;
  readonly agentName: string;
  readonly agentDescription: string;
};

export type A2AServerConfigResult =
  | { ok: true; config: FrozenA2AServerConfig }
  | { ok: false; errors: A2AServerConfigError[] };

const CALLER_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const REJECTED_COMOUNTS = [
  'trigger_inbox',
  'credential_proxy',
  'durable_runs',
  'sessions',
  'composed_runtime',
] as const;

function limitValue(
  name: A2AServerLimitName,
  supplied: number | undefined,
  errors: A2AServerConfigError[],
): number {
  const value = supplied === undefined ? A2A_SERVER_LIMITS[name].default : supplied;
  if (!Number.isInteger(value) || value < 1 || value > A2A_SERVER_LIMITS[name].hard) {
    errors.push({ code: 'a2a_server_limit_out_of_range', field: name });
  }
  return value;
}

/**
 * Static validation. Errors carry codes and field names only — never tokens,
 * authorization headers, or template text.
 */
export function validateA2AServerConfig(config: A2AServerConfig): A2AServerConfigResult {
  const errors: A2AServerConfigError[] = [];
  const limits = {} as Record<A2AServerLimitName, number>;
  for (const name of Object.keys(A2A_SERVER_LIMITS) as A2AServerLimitName[]) {
    limits[name] = limitValue(name, config[name], errors);
  }

  if (config.enabled !== true) {
    if (errors.length > 0) return { ok: false, errors };
    return {
      ok: true,
      config: deepFreeze({
        ...limits,
        enabled: false,
        bindHost: '127.0.0.1',
        port: 0,
        authorityMode: 'data',
        callers: [],
        serverAllowedTools: [],
        budget: { maxSteps: 0, maxInferenceAttempts: 0, maxTokens: 0, maxCost: 0 },
        dataModeTemplate: '',
        agentName: '',
        agentDescription: '',
      }),
    };
  }

  const bindHost = config.bindHost ?? '127.0.0.1';
  if (bindHost !== '127.0.0.1' && bindHost !== '::1') {
    if (config.bindAck !== true || config.tlsTerminationAck !== true) {
      errors.push({ code: 'a2a_server_bind_ack_required', field: 'bindHost' });
    }
    if (bindHost === '0.0.0.0' || bindHost === '::' || bindHost === '*') {
      errors.push({ code: 'a2a_server_wildcard_bind_rejected', field: 'bindHost' });
    }
  }
  const port = config.port ?? 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    errors.push({ code: 'a2a_server_port_invalid', field: 'port' });
  }

  const mode = config.authorityMode ?? 'data';
  if (mode !== 'data' && mode !== 'task') {
    errors.push({ code: 'a2a_server_authority_mode_invalid', field: 'authorityMode' });
  }
  if (mode === 'task' && config.taskAuthorityAck !== true) {
    errors.push({ code: 'a2a_server_task_authority_ack_required', field: 'taskAuthorityAck' });
  }
  const template = config.dataModeTemplate ?? '';
  if (mode === 'data' && template.trim() === '') {
    errors.push({ code: 'a2a_server_data_template_required', field: 'dataModeTemplate' });
  }

  for (const mount of config.activeCoMounts ?? []) {
    if ((REJECTED_COMOUNTS as readonly string[]).includes(mount)) {
      errors.push({ code: 'a2a_server_comount_rejected', field: mount });
    }
  }

  const callers = config.callers ?? [];
  if (callers.length < 1) errors.push({ code: 'a2a_server_callers_required', field: 'callers' });
  if (callers.length > limits.maxCallers) {
    errors.push({ code: 'a2a_server_too_many_callers', field: 'callers' });
  }
  const seenIds = new Set<string>();
  const seenDigests = new Set<string>();
  callers.forEach((caller, index) => {
    const at = (field: string) => `callers[${index}].${field}`;
    if (typeof caller.caller_id !== 'string' || !CALLER_ID.test(caller.caller_id)) {
      errors.push({ code: 'a2a_server_caller_id_invalid', field: at('caller_id') });
    } else if (seenIds.has(caller.caller_id)) {
      errors.push({ code: 'a2a_server_caller_id_duplicate', field: at('caller_id') });
    } else {
      seenIds.add(caller.caller_id);
    }
    if (typeof caller.principal !== 'string' || caller.principal.trim() === '') {
      errors.push({ code: 'a2a_server_principal_required', field: at('principal') });
    }
    if (typeof caller.token_sha256 !== 'string' || !SHA256_HEX.test(caller.token_sha256)) {
      errors.push({ code: 'a2a_server_token_sha256_invalid', field: at('token_sha256') });
    } else if (seenDigests.has(caller.token_sha256)) {
      errors.push({ code: 'a2a_server_token_digest_duplicate', field: at('token_sha256') });
    } else {
      seenDigests.add(caller.token_sha256);
    }
  });

  if (!config.serverAllowedTools || !Array.isArray(config.serverAllowedTools)) {
    errors.push({ code: 'a2a_server_tools_required', field: 'serverAllowedTools' });
  }
  const budget = config.budget;
  if (
    !budget ||
    !Number.isFinite(budget.maxSteps) ||
    !Number.isFinite(budget.maxInferenceAttempts) ||
    !Number.isFinite(budget.maxTokens) ||
    !Number.isFinite(budget.maxCost) ||
    budget.maxSteps < 1 ||
    budget.maxInferenceAttempts < 1 ||
    budget.maxTokens < 1 ||
    budget.maxCost < 0
  ) {
    errors.push({ code: 'a2a_server_budget_required', field: 'budget' });
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    config: deepFreeze({
      ...limits,
      enabled: true,
      bindHost,
      port,
      authorityMode: mode,
      callers: callers.map((c) => ({ ...c })),
      serverAllowedTools: [...(config.serverAllowedTools ?? [])],
      budget: { ...budget! },
      dataModeTemplate: template,
      agentName: config.agentName ?? 'ai-agent',
      agentDescription: config.agentDescription ?? 'Host-owned bounded peer.',
    }),
  };
}
