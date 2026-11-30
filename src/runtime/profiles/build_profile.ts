import {
  AgentRuntime,
  type HostConfig,
  type ModelAdapter,
  type RunReport,
  type ToolRegistryLike,
} from '../agent_runtime';
import type { ToolSchemaLike } from '../runtime_context';
import { canonicalJson, sha256Hex } from '../a2a/canonical';
import {
  PROFILE_DEFINITIONS,
  PROFILE_VERSION,
  definitionDigest,
  isProfileName,
  requiredMountsMissingCode,
  type ProfileName,
} from './definitions';
import { INSPECTED_SOURCE_SHA, MOUNT_CATALOG, type MountName } from './mount_catalog';
import { sharedStartupValidation } from './startup_validation';

export type Posture = 'active' | 'absent' | 'not_configured';

export interface MountServiceConfig {
  /** Trusted host explicitly configured this mount. Task text cannot set this. */
  configured: boolean;
  schema: ToolSchemaLike;
  idempotent?: boolean;
  call: (args: Record<string, unknown>) => Promise<{
    status?: string;
    output?: unknown;
    call_id?: string;
    toolName?: string;
    started?: boolean;
  }>;
}

export interface ApprovalDecision {
  allow: boolean;
  reason: string;
}

/**
 * Trusted host configuration. `enabled` is required; every other field is
 * optional. `{ enabled: false }` typechecks and preserves baseline behavior.
 * Budget fields are ceilings the profile may not raise.
 */
export interface AgentProfileConfig {
  enabled: boolean;
  profile?: ProfileName;
  sourceRevision?: string;
  max_steps?: number;
  max_turns?: number;
  max_tokens?: number;
  max_cost?: number;
  max_context_bytes?: number;
  deadline_ms?: number;
  finalization_reserve_ms?: number;
  preview_limit?: number;
  approval?: Posture;
  /** Host-supplied only. Deny-by-default when approval is active and this is omitted. */
  approve?: (toolName: string, args: Record<string, unknown>) => ApprovalDecision;
  /** Required to enable effectful tools when approval is absent. Never synthesized. */
  acknowledgeAbsentApproval?: boolean;
  ifc?: Posture;
  /** Actual IFC coverage string from the host. Never presumed. */
  ifcCoverage?: string;
  mounts?: Partial<Record<MountName, MountServiceConfig>>;
  /** Name of an env var or secret slot. The value is never stored here. */
  credentialRef?: string;
  credentialPresent?: boolean;
  cancelled?: boolean;
}

export interface OmittedMount {
  name: MountName;
  reason: 'not_mounted' | 'not_configured';
}

export interface ProfileRecord {
  profileVersion: string;
  definitionDigest: string;
  sourceRevision: string;
  requiredMounts: MountName[];
  mounted: MountName[];
  omittedOptional: OmittedMount[];
  authorization: {
    approval: Posture;
    ifc: Posture;
    ifcCoverage: string;
  };
}

export interface AgentProfile {
  enabled: boolean;
  name: ProfileName | null;
  version: string;
  definitionDigest: string | null;
  record: ProfileRecord | null;
  runtime: AgentRuntime;
  hostConfig: HostConfig | null;
  startup: { ok: true } | { ok: false; reason: string; detail?: string };
  adapterCallsPrevented: boolean;
}

const PROFILE_BUDGET_DEFAULTS = {
  max_steps: 8,
  max_turns: 8,
  max_tokens: 2048,
  max_cost: 0.25,
} as const;

function tighten(hostValue: number | undefined, profileDefault: number): number {
  if (hostValue === undefined) return profileDefault;
  return Math.min(hostValue, profileDefault);
}

function optionalStatus(name: MountName, config: AgentProfileConfig): OmittedMount | MountName {
  if (MOUNT_CATALOG[name].code === 'absent') {
    return { name, reason: 'not_mounted' };
  }
  const host = config.mounts?.[name];
  if (!host?.configured) {
    return { name, reason: 'not_configured' };
  }
  return name;
}

export function buildProfile(config: AgentProfileConfig): AgentProfile {
  const runtime = new AgentRuntime();
  if (!config.enabled) {
    return {
      enabled: false,
      name: null,
      version: PROFILE_VERSION,
      definitionDigest: null,
      record: null,
      runtime,
      hostConfig: null,
      startup: { ok: true },
      adapterCallsPrevented: false,
    };
  }

  if (!config.profile || !isProfileName(config.profile)) {
    return {
      enabled: true,
      name: null,
      version: PROFILE_VERSION,
      definitionDigest: null,
      record: null,
      runtime,
      hostConfig: null,
      startup: { ok: false, reason: 'unknown_profile' },
      adapterCallsPrevented: true,
    };
  }

  const startupSeam = sharedStartupValidation();
  if (startupSeam.reason_code !== 'blocked_validator_absent') {
    return {
      enabled: true,
      name: config.profile,
      version: PROFILE_VERSION,
      definitionDigest: definitionDigest(config.profile),
      record: null,
      runtime,
      hostConfig: null,
      startup: { ok: false, reason: 'startup_validator_drift' },
      adapterCallsPrevented: true,
    };
  }

  const missingCode = requiredMountsMissingCode(config.profile);
  if (missingCode.length > 0) {
    return {
      enabled: true,
      name: config.profile,
      version: PROFILE_VERSION,
      definitionDigest: definitionDigest(config.profile),
      record: null,
      runtime,
      hostConfig: null,
      startup: {
        ok: false,
        reason: 'profile_mount_missing',
        detail: missingCode.join(','),
      },
      adapterCallsPrevented: true,
    };
  }

  const definition = PROFILE_DEFINITIONS[config.profile];
  const missingConfig = definition.required.filter((name) => !config.mounts?.[name]?.configured);
  if (missingConfig.length > 0) {
    return {
      enabled: true,
      name: config.profile,
      version: PROFILE_VERSION,
      definitionDigest: definitionDigest(config.profile),
      record: null,
      runtime,
      hostConfig: null,
      startup: {
        ok: false,
        reason: 'profile_configuration_missing',
        detail: missingConfig.join(','),
      },
      adapterCallsPrevented: true,
    };
  }

  const mounted: MountName[] = [...definition.required];
  const omittedOptional: OmittedMount[] = [];
  for (const name of definition.optional) {
    const status = optionalStatus(name, config);
    if (typeof status === 'string') mounted.push(status);
    else omittedOptional.push(status);
  }

  const effectfulMounted = mounted.filter((name) => MOUNT_CATALOG[name].effectful);
  const approval: Posture = config.approval ?? 'not_configured';
  if (effectfulMounted.length > 0) {
    if (approval === 'absent' && config.acknowledgeAbsentApproval !== true) {
      return {
        enabled: true,
        name: config.profile,
        version: PROFILE_VERSION,
        definitionDigest: definitionDigest(config.profile),
        record: null,
        runtime,
        hostConfig: null,
        startup: {
          ok: false,
          reason: 'absent_approval_unacknowledged',
          detail: effectfulMounted.join(','),
        },
        adapterCallsPrevented: true,
      };
    }
    if (approval === 'not_configured' && !config.approve) {
      return {
        enabled: true,
        name: config.profile,
        version: PROFILE_VERSION,
        definitionDigest: definitionDigest(config.profile),
        record: null,
        runtime,
        hostConfig: null,
        startup: { ok: false, reason: 'approval_not_configured' },
        adapterCallsPrevented: true,
      };
    }
  }

  const ifc: Posture = config.ifc ?? 'not_configured';
  const record: ProfileRecord = {
    profileVersion: PROFILE_VERSION,
    definitionDigest: definitionDigest(config.profile),
    sourceRevision: config.sourceRevision ?? INSPECTED_SOURCE_SHA,
    requiredMounts: [...definition.required],
    mounted,
    omittedOptional,
    authorization: {
      approval,
      ifc,
      ifcCoverage: ifc === 'active' ? (config.ifcCoverage ?? 'unspecified') : 'none',
    },
  };

  const tools: Record<string, MountServiceConfig> = {};
  for (const name of mounted) {
    const service = config.mounts?.[name];
    if (service?.configured) tools[service.schema.name] = service;
  }

  const registry: ToolRegistryLike = {
    listSchemas: () => Object.values(tools).map((t) => t.schema),
    isIdempotent: (name: string) => tools[name]?.idempotent ?? true,
    call: async (name: string, args: Record<string, unknown>) => {
      const service = tools[name];
      if (!service) {
        return { status: 'error', output: { reason: 'tool_not_mounted' }, started: false };
      }
      const mountName = mounted.find((m) => config.mounts?.[m]?.schema.name === name);
      const effectful = mountName ? MOUNT_CATALOG[mountName].effectful : true;
      if (effectful) {
        if (!config.approve) {
          return { status: 'error', output: { reason: 'denied_no_authorizer' }, started: false };
        }
        const decision = config.approve(name, args);
        if (!decision.allow) {
          return {
            status: 'error',
            output: { reason: 'host_denied', detail: decision.reason },
            started: false,
          };
        }
      }
      return service.call(args);
    },
  };

  const hostConfig: HostConfig = {
    registry,
    max_steps: tighten(config.max_steps, PROFILE_BUDGET_DEFAULTS.max_steps),
    max_turns: tighten(config.max_turns, PROFILE_BUDGET_DEFAULTS.max_turns),
    max_tokens: tighten(config.max_tokens, PROFILE_BUDGET_DEFAULTS.max_tokens),
    max_cost: tighten(config.max_cost, PROFILE_BUDGET_DEFAULTS.max_cost),
    max_context_bytes: config.max_context_bytes,
    deadline_ms: config.deadline_ms,
    finalization_reserve_ms: config.finalization_reserve_ms,
    preview_limit: config.preview_limit,
  };

  return {
    enabled: true,
    name: config.profile,
    version: PROFILE_VERSION,
    definitionDigest: record.definitionDigest,
    record,
    runtime,
    hostConfig,
    startup: { ok: true },
    adapterCallsPrevented: false,
  };
}

export async function runProfile(
  config: AgentProfileConfig,
  task: string,
  adapter: ModelAdapter,
  baselineHost?: HostConfig,
): Promise<{ profile: AgentProfile; report: RunReport | null; inferenceCalls: number }>
{
  const profile = buildProfile(config);
  if (!config.enabled) {
    if (!baselineHost) {
      throw new Error('baseline_host_required_when_disabled');
    }
    const report = await profile.runtime.run(task, adapter, baselineHost);
    return { profile, report, inferenceCalls: 1 };
  }
  if (!profile.startup.ok || !profile.hostConfig) {
    return { profile, report: null, inferenceCalls: 0 };
  }
  if (config.cancelled) {
    return { profile, report: null, inferenceCalls: 0 };
  }
  const report = await profile.runtime.run(task, adapter, profile.hostConfig);
  return { profile, report, inferenceCalls: 1 };
}

export function profileRecordDigest(record: ProfileRecord): string {
  return sha256Hex(canonicalJson(record));
}
