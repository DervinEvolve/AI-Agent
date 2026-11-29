import { deepFreeze } from './canonical';

/** One host-pinned remote agent. The model only ever sees agent_id and trusted_description. */
export interface A2AAgentBinding {
  /** Bounded lowercase ASCII id; control-position. */
  agent_id: string;
  /** HTTPS origin (scheme://host[:port], no path). http://127.0.0.1 only via allowLoopbackHttpForTests. */
  origin: string;
  /**
   * Path of the agent card on the origin. Required while enabled: the default
   * has not been confirmed from a pinned first-party spec quote, so none is baked in.
   */
  card_path?: string;
  /** Lowercase hex sha256 of the RFC 8785 canonical card (see canonicalCardDigest). */
  card_sha256: string;
  /** Protocol version the host pinned for this agent. */
  protocol_version: string;
  /** Host-written text shown to the model instead of any card text. */
  trusted_description: string;
  pinnedAddresses?: string[];
  /** Held only by the trusted transport; never rendered. */
  staticAuthHeader?: { name: string; value: string };
}

export type A2ADisclosureAuthorizer = (request: {
  purpose: 'a2a_message';
  canonicalBytes: Uint8Array;
}) => boolean | Promise<boolean>;

export const A2A_LIMITS = {
  maxAgents: { default: 4, hard: 8 },
  maxTasksPerRun: { default: 4, hard: 16 },
  maxMessagesPerTask: { default: 4, hard: 8 },
  maxMessageBytes: { default: 8192, hard: 32768 },
  maxResponseBytes: { default: 262144, hard: 1048576 },
  maxArtifactBytesPerTask: { default: 524288, hard: 2097152 },
  maxPollsPerTask: { default: 20, hard: 100 },
  maxWaitMs: { default: 10000, hard: 30000 },
  requestTimeoutMs: { default: 30000, hard: 120000 },
  maxNotSentPerAgent: { default: 2, hard: 4 },
} as const;

export type A2ALimitName = keyof typeof A2A_LIMITS;

/** Only `enabled` is required, so `{ enabled: false }` typechecks. */
export interface A2AClientConfig extends Partial<Record<A2ALimitName, number>> {
  enabled: boolean;
  agents?: A2AAgentBinding[];
  authorizeDisclosure?: A2ADisclosureAuthorizer;
  followUpSendTier?: 'ask' | 'allow';
  /** Explicit test seam: permits http://127.0.0.1 origins. */
  allowLoopbackHttpForTests?: boolean;
  /** Host opt-in for use inside scored evaluation trials. */
  allowScoredEvaluationTrials?: boolean;
}

export type FrozenA2AClientConfig = Readonly<Record<A2ALimitName, number>> & {
  readonly enabled: boolean;
  readonly agents: readonly Readonly<A2AAgentBinding>[];
  readonly followUpSendTier: 'ask' | 'allow';
  readonly authorizeDisclosure?: A2ADisclosureAuthorizer;
};

/** Features that may not be mounted together with the A2A client. */
export const A2A_REJECTED_COMOUNTS: readonly string[] = [
  'durable_runs',
  'sessions',
  'composed_runtime',
  'triggers',
  'workspace_trials',
  'edit_alternatives',
  'credential_proxy',
  'scored_evaluation_trials',
];

export interface A2AConfigError {
  code: string;
  field: string;
}

export type A2AConfigResult =
  | { ok: true; config: FrozenA2AClientConfig }
  | { ok: false; errors: A2AConfigError[] };

const AGENT_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

function originError(origin: unknown, allowLoopback: boolean): string | null {
  if (typeof origin !== 'string') return 'a2a_origin_invalid';
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return 'a2a_origin_invalid';
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    return 'a2a_origin_invalid';
  }
  if (url.protocol === 'https:') return null;
  if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && allowLoopback) return null;
  return 'a2a_origin_not_https';
}

/**
 * Static startup validation. Errors carry codes and field names only (no
 * config values, so a static auth header can never leak through an error).
 * The returned config is deep-frozen.
 */
export function validateA2AConfig(
  config: A2AClientConfig,
  options: { activeCoMounts?: readonly string[] } = {},
): A2AConfigResult {
  const errors: A2AConfigError[] = [];
  const limits = {} as Record<A2ALimitName, number>;
  for (const name of Object.keys(A2A_LIMITS) as A2ALimitName[]) {
    const supplied = config[name];
    const value = supplied === undefined ? A2A_LIMITS[name].default : supplied;
    if (!Number.isInteger(value) || value < 1 || value > A2A_LIMITS[name].hard) {
      errors.push({ code: 'a2a_limit_out_of_range', field: name });
    }
    limits[name] = value;
  }
  const tier = config.followUpSendTier ?? 'ask';
  if (tier !== 'ask' && tier !== 'allow') {
    errors.push({ code: 'a2a_follow_up_tier_invalid', field: 'followUpSendTier' });
  }

  if (config.enabled !== true) {
    if (errors.length > 0) return { ok: false, errors };
    return {
      ok: true,
      config: deepFreeze({ ...limits, enabled: false, agents: [], followUpSendTier: tier }),
    };
  }

  for (const mount of options.activeCoMounts ?? []) {
    if (!A2A_REJECTED_COMOUNTS.includes(mount)) continue;
    if (mount === 'scored_evaluation_trials' && config.allowScoredEvaluationTrials === true) continue;
    errors.push({ code: 'a2a_comount_rejected', field: mount });
  }
  if (typeof config.authorizeDisclosure !== 'function') {
    errors.push({ code: 'a2a_authorizer_required', field: 'authorizeDisclosure' });
  }

  const agents = config.agents ?? [];
  if (agents.length < 1) errors.push({ code: 'a2a_agents_required', field: 'agents' });
  if (agents.length > limits.maxAgents) errors.push({ code: 'a2a_too_many_agents', field: 'agents' });

  const seen = new Set<string>();
  const frozenAgents: A2AAgentBinding[] = [];
  agents.forEach((agent, index) => {
    const at = (field: string) => `agents[${index}].${field}`;
    if (typeof agent.agent_id !== 'string' || !AGENT_ID.test(agent.agent_id)) {
      errors.push({ code: 'a2a_agent_id_invalid', field: at('agent_id') });
    } else if (seen.has(agent.agent_id)) {
      errors.push({ code: 'a2a_agent_id_duplicate', field: at('agent_id') });
    } else {
      seen.add(agent.agent_id);
    }
    const originProblem = originError(agent.origin, config.allowLoopbackHttpForTests === true);
    if (originProblem) errors.push({ code: originProblem, field: at('origin') });
    const path = agent.card_path;
    if (
      typeof path !== 'string' ||
      !path.startsWith('/') ||
      path.length > 256 ||
      path.includes('?') ||
      path.includes('#') ||
      path.split('/').includes('..')
    ) {
      errors.push({ code: 'a2a_card_path_required', field: at('card_path') });
    }
    if (typeof agent.card_sha256 !== 'string' || !SHA256_HEX.test(agent.card_sha256)) {
      errors.push({ code: 'a2a_card_sha256_invalid', field: at('card_sha256') });
    }
    if (typeof agent.protocol_version !== 'string' || agent.protocol_version.trim() === '') {
      errors.push({ code: 'a2a_protocol_version_required', field: at('protocol_version') });
    }
    if (
      typeof agent.trusted_description !== 'string' ||
      agent.trusted_description.trim() === '' ||
      agent.trusted_description.length > 1024
    ) {
      errors.push({ code: 'a2a_trusted_description_invalid', field: at('trusted_description') });
    }
    if (agent.staticAuthHeader !== undefined) {
      const header = agent.staticAuthHeader;
      if (
        typeof header.name !== 'string' ||
        !/^[A-Za-z0-9-]{1,64}$/.test(header.name) ||
        typeof header.value !== 'string' ||
        header.value === '' ||
        /[\r\n]/.test(header.value)
      ) {
        errors.push({ code: 'a2a_static_auth_header_invalid', field: at('staticAuthHeader') });
      }
    }
    frozenAgents.push({
      ...agent,
      pinnedAddresses: agent.pinnedAddresses ? [...agent.pinnedAddresses] : undefined,
      staticAuthHeader: agent.staticAuthHeader ? { ...agent.staticAuthHeader } : undefined,
    });
  });

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    config: deepFreeze({
      ...limits,
      enabled: true,
      agents: frozenAgents,
      followUpSendTier: tier,
      authorizeDisclosure: config.authorizeDisclosure,
    }),
  };
}
