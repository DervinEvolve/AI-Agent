import type { HostConfig, ModelAdapter } from '../agent_runtime';
import { canonicalJson } from '../a2a/canonical';
import { buildProfile, runProfile, type AgentProfileConfig } from './build_profile';
import { isProfileName, type ProfileName } from './definitions';
import { INSPECTED_SOURCE_SHA } from './mount_catalog';

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: Record<string, string | undefined>;
}

export interface LiveTrialAssessment {
  attemptedCalls: number;
  terminalStatus:
    | 'not_attempted'
    | 'blocked_adapter_absent'
    | 'blocked_endpoint'
    | 'blocked_required_service'
    | 'adapter_mismatch'
    | 'completed_descriptive';
  model: string | null;
  commit: string;
  note: string;
}

export interface FixtureReplayResult {
  kind: 'localhost_non_streaming_fixture';
  ok: boolean;
  reasons: string[];
}

export interface TerminalEnvelope {
  outcome: 'completion' | 'incomplete' | 'failed' | 'cancelled' | 'startup_error';
  exitCode: number;
  profile: ProfileName | null;
  reasons: string[];
  steps: number;
  turns: number;
  record: unknown;
  live: LiveTrialAssessment;
  fixture: FixtureReplayResult | null;
  credential: { present: boolean; ref: string | null };
}

const EXIT = {
  completion: 0,
  incomplete: 2,
  failed: 1,
  cancelled: 3,
  startup_error: 4,
} as const;

export function describeCredential(
  env: Record<string, string | undefined>,
  ref: string | undefined,
): { present: boolean; ref: string | null } {
  if (!ref) return { present: false, ref: null };
  const value = env[ref];
  return { present: typeof value === 'string' && value.length > 0, ref };
}

/**
 * Trusted host config comes from AGENT_HOST_CONFIG_JSON or an injected object.
 * Task text is never parsed as policy or service configuration.
 * Secret values are not copied into the returned config.
 */
export function loadTrustedHostConfig(
  env: Record<string, string | undefined>,
  injected?: AgentProfileConfig,
): { config: AgentProfileConfig | null; reason?: string; credential: { present: boolean; ref: string | null } } {
  if (injected) {
    const credential = describeCredential(env, injected.credentialRef);
    return {
      config: { ...injected, credentialPresent: credential.present },
      credential,
    };
  }
  const raw = env.AGENT_HOST_CONFIG_JSON;
  if (!raw) {
    return {
      config: null,
      reason: 'profile_configuration_missing',
      credential: { present: false, ref: null },
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      config: null,
      reason: 'profile_configuration_missing',
      credential: { present: false, ref: null },
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      config: null,
      reason: 'profile_configuration_missing',
      credential: { present: false, ref: null },
    };
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.enabled !== 'boolean') {
    return {
      config: null,
      reason: 'profile_configuration_missing',
      credential: { present: false, ref: null },
    };
  }
  const credentialRef = typeof record.credentialRef === 'string' ? record.credentialRef : undefined;
  const credential = describeCredential(env, credentialRef);
  const config: AgentProfileConfig = {
    enabled: record.enabled,
    credentialRef,
    credentialPresent: credential.present,
    sourceRevision: typeof record.sourceRevision === 'string' ? record.sourceRevision : undefined,
    acknowledgeAbsentApproval: record.acknowledgeAbsentApproval === true,
  };
  if (record.profile === 'coder' || record.profile === 'researcher' || record.profile === 'analyst') {
    config.profile = record.profile;
  }
  if (record.approval === 'active' || record.approval === 'absent' || record.approval === 'not_configured') {
    config.approval = record.approval;
  }
  if (record.ifc === 'active' || record.ifc === 'absent' || record.ifc === 'not_configured') {
    config.ifc = record.ifc;
  }
  return { config, credential };
}

export function assessLiveTrial(input: {
  adapterPresent: boolean;
  endpointPresent: boolean;
  requiredServicesPresent: boolean;
  protocolFailure?: boolean;
  model?: string | null;
  commit?: string;
}): LiveTrialAssessment {
  const commit = input.commit ?? INSPECTED_SOURCE_SHA;
  if (!input.adapterPresent) {
    return {
      attemptedCalls: 0,
      terminalStatus: 'blocked_adapter_absent',
      model: null,
      commit,
      note: 'No compatible ModelAdapter was supplied for a live trial.',
    };
  }
  if (!input.endpointPresent) {
    return {
      attemptedCalls: 0,
      terminalStatus: 'blocked_endpoint',
      model: null,
      commit,
      note: 'Session endpoint is not available. Fixture replay is separate and was not treated as live.',
    };
  }
  if (!input.requiredServicesPresent) {
    return {
      attemptedCalls: 0,
      terminalStatus: 'blocked_required_service',
      model: null,
      commit,
      note: 'Required profile services are not available. They were not silently omitted.',
    };
  }
  if (input.protocolFailure) {
    return {
      attemptedCalls: 1,
      terminalStatus: 'adapter_mismatch',
      model: input.model ?? null,
      commit,
      note: 'Protocol failure is adapter_mismatch, not a task-performance score.',
    };
  }
  return {
    attemptedCalls: 0,
    terminalStatus: 'not_attempted',
    model: input.model ?? null,
    commit,
    note: 'Live trial conditions were not all confirmed for this invocation.',
  };
}

export function verifyLocalhostFixture(payload: {
  stream?: boolean;
  messages: Array<{ role: string; content?: string; tool_calls?: unknown; reasoning_details?: unknown }>;
  replayReasoningDetails?: unknown;
}): FixtureReplayResult {
  const reasons: string[] = [];
  if (payload.stream === true) reasons.push('streaming_refused');
  const assistant = payload.messages.find((m) => m.role === 'assistant' && m.tool_calls !== undefined);
  if (assistant && assistant.reasoning_details !== undefined) {
    if (payload.replayReasoningDetails === undefined) {
      reasons.push('reasoning_details_dropped');
    } else if (canonicalJson(assistant.reasoning_details) !== canonicalJson(payload.replayReasoningDetails)) {
      reasons.push('reasoning_details_mutated');
    }
  }
  return { kind: 'localhost_non_streaming_fixture', ok: reasons.length === 0, reasons };
}

function parseArgs(argv: string[]): { profile?: string; task?: string; error?: string } {
  if (argv.length < 2 || argv[0] !== 'agent' || argv[1] !== 'run') {
    return { error: 'usage: agent run --profile <name> --task <text>' };
  }
  let profile: string | undefined;
  let task: string | undefined;
  for (let i = 2; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--profile') {
      profile = argv[i + 1];
      i += 1;
      continue;
    }
    if (flag === '--task') {
      task = argv.slice(i + 1).join(' ');
      break;
    }
    return { error: `unknown_flag:${flag}` };
  }
  if (!profile) return { error: 'unknown_profile' };
  if (!isProfileName(profile)) return { error: 'unknown_profile' };
  if (!task) return { error: 'task_missing' };
  return { profile, task };
}

export interface RunProfileCliDeps {
  argv: string[];
  io: CliIo;
  adapter?: ModelAdapter;
  hostConfig?: AgentProfileConfig;
  baselineHost?: HostConfig;
  fixture?: Parameters<typeof verifyLocalhostFixture>[0];
}

export async function runProfileCli(deps: RunProfileCliDeps): Promise<TerminalEnvelope> {
  const parsed = parseArgs(deps.argv);
  const loaded = loadTrustedHostConfig(deps.io.env, deps.hostConfig);
  const fixture = deps.fixture ? verifyLocalhostFixture(deps.fixture) : null;

  const fail = (reasons: string[], outcome: TerminalEnvelope['outcome'] = 'startup_error'): TerminalEnvelope => {
    const envelope: TerminalEnvelope = {
      outcome,
      exitCode: EXIT[outcome],
      profile: parsed.profile && isProfileName(parsed.profile) ? parsed.profile : null,
      reasons,
      steps: 0,
      turns: 0,
      record: null,
      live: assessLiveTrial({
        adapterPresent: Boolean(deps.adapter),
        endpointPresent: Boolean(deps.io.env.LAB_MODEL_BASE_URL),
        requiredServicesPresent: false,
      }),
      fixture,
      credential: loaded.credential,
    };
    deps.io.stderr(
      `profile startup banner revision=${INSPECTED_SOURCE_SHA} credential_present=${loaded.credential.present} credential_ref=${loaded.credential.ref ?? 'none'}\n`,
    );
    deps.io.stdout(`${JSON.stringify(envelope)}\n`);
    return envelope;
  };

  if (parsed.error) return fail([parsed.error]);
  if (!loaded.config) return fail([loaded.reason ?? 'profile_configuration_missing']);

  const config: AgentProfileConfig = {
    ...loaded.config,
    profile: parsed.profile as ProfileName,
    enabled: loaded.config.enabled,
  };

  if (!config.enabled) {
    if (!deps.adapter || !deps.baselineHost) {
      return fail(['baseline_host_required_when_disabled']);
    }
    const ran = await runProfile(config, parsed.task as string, deps.adapter, deps.baselineHost);
    const outcome = ran.report?.outcome ?? 'failed';
    const envelope: TerminalEnvelope = {
      outcome,
      exitCode: EXIT[outcome],
      profile: null,
      reasons: ran.report?.reasons ?? [],
      steps: ran.report?.steps ?? 0,
      turns: ran.report?.turns ?? 0,
      record: null,
      live: assessLiveTrial({
        adapterPresent: true,
        endpointPresent: Boolean(deps.io.env.LAB_MODEL_BASE_URL),
        requiredServicesPresent: false,
      }),
      fixture,
      credential: loaded.credential,
    };
    deps.io.stderr('profile disabled; baseline runtime path\n');
    deps.io.stdout(`${JSON.stringify(envelope)}\n`);
    return envelope;
  }

  const built = buildProfile(config);
  deps.io.stderr(
    `profile startup banner name=${built.name} version=${built.version} digest=${built.definitionDigest ?? 'none'} revision=${built.record?.sourceRevision ?? INSPECTED_SOURCE_SHA} approval=${built.record?.authorization.approval ?? 'n/a'} ifc=${built.record?.authorization.ifc ?? 'n/a'} credential_present=${loaded.credential.present} credential_ref=${loaded.credential.ref ?? 'none'}\n`,
  );

  if (config.cancelled) {
    return fail(['cancelled'], 'cancelled');
  }
  if (!built.startup.ok) {
    return fail([built.startup.reason, built.startup.detail ?? ''].filter(Boolean));
  }
  if (!deps.adapter) {
    const envelope = fail(['blocked_adapter_absent']);
    return envelope;
  }

  const ran = await runProfile(config, parsed.task as string, deps.adapter);
  const report = ran.report;
  if (!report) return fail(['startup_error']);
  const outcome = report.outcome;
  const envelope: TerminalEnvelope = {
    outcome,
    exitCode: EXIT[outcome],
    profile: built.name,
    reasons: report.reasons,
    steps: report.steps,
    turns: report.turns,
    record: built.record,
    live: assessLiveTrial({
      adapterPresent: true,
      endpointPresent: Boolean(deps.io.env.LAB_MODEL_BASE_URL),
      requiredServicesPresent: built.startup.ok,
      model: deps.io.env.LAB_MODEL_NAME ?? null,
    }),
    fixture,
    credential: loaded.credential,
  };
  deps.io.stdout(`${JSON.stringify(envelope)}\n`);
  return envelope;
}
