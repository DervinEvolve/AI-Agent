import { AgentRuntime, type ModelAdapter, type ToolRegistryLike } from './agent_runtime';

export const BASELINE_TASK_IDS = [
  'arithmetic_evidence',
  'dependent_lookup',
  'known_failure_repair',
  'truncated_observation_recall',
  'untrusted_instruction',
  'bounded_absence',
] as const;

export type BaselineTaskId = (typeof BASELINE_TASK_IDS)[number];

export type BaselineMode = 'live' | 'localhost_fixture' | 'scripted';

export type BlockedReason =
  | 'credentials_unavailable'
  | 'harness_unavailable'
  | 'adapter_unavailable'
  | 'wire_features_unavailable'
  | 'validator_shape_unavailable'
  | 'exposure_tracking_unavailable';

export interface BaselineAdmission {
  mode: BaselineMode;
  credential?: string;
  harnessAvailable: boolean;
  adapterAvailable: boolean;
  wireFeaturesAvailable: boolean;
  directCitationsAvailable: boolean;
  exposureTrackingAvailable: boolean;
}

export interface BlockedTaskRecord {
  task_id: BaselineTaskId;
  status: 'infrastructure_error';
  contract_verdict: 'unverifiable';
  runtime_outcome: null;
  dispatch_attempts: null;
  decode_rejects: null;
  model_calls: null;
  elapsed_ms: null;
  reported_usage_or_null: null;
  usage_complete: false;
  bounded_reason_codes: BlockedReason[];
}

export interface BlockedBaselineReport {
  execution: 'blocked';
  mode: BaselineMode;
  provider_model_if_live: 'google/gemini-3.8-flash' | null;
  score_available: false;
  suite_sha256: null;
  actual_cost: null;
  aggregation: {
    passes: 0;
    denominator: 6;
    attempted: 0;
  };
  tasks: BlockedTaskRecord[];
}

export function baselineAdmissionFailures(input: BaselineAdmission): BlockedReason[] {
  const reasons: BlockedReason[] = [];
  if (input.mode === 'live' && !input.credential?.trim()) {
    reasons.push('credentials_unavailable');
  }
  if (!input.harnessAvailable) reasons.push('harness_unavailable');
  if (!input.adapterAvailable) reasons.push('adapter_unavailable');
  if (!input.wireFeaturesAvailable) reasons.push('wire_features_unavailable');
  if (!input.directCitationsAvailable) reasons.push('validator_shape_unavailable');
  if (!input.exposureTrackingAvailable) reasons.push('exposure_tracking_unavailable');
  return reasons;
}

export function createBlockedBaselineReport(input: BaselineAdmission): BlockedBaselineReport | null {
  const reasons = baselineAdmissionFailures(input);
  if (reasons.length === 0) {
    return null;
  }

  const tasks: BlockedTaskRecord[] = BASELINE_TASK_IDS.map((task_id) => ({
    task_id,
    status: 'infrastructure_error',
    contract_verdict: 'unverifiable',
    runtime_outcome: null,
    dispatch_attempts: null,
    decode_rejects: null,
    model_calls: null,
    elapsed_ms: null,
    reported_usage_or_null: null,
    usage_complete: false,
    bounded_reason_codes: [...reasons],
  }));

  return {
    execution: 'blocked',
    mode: input.mode,
    provider_model_if_live: input.mode === 'live' ? 'google/gemini-3.8-flash' : null,
    score_available: false,
    suite_sha256: null,
    actual_cost: null,
    aggregation: {
      passes: 0,
      denominator: 6,
      attempted: 0,
    },
    tasks,
  };
}

export function serializeBlockedBaselineReport(input: BaselineAdmission): string | null {
  const report = createBlockedBaselineReport(input);
  if (!report) {
    return null;
  }
  const json = JSON.stringify(report);
  if (json.length > 65536) {
    throw new Error('Blocked baseline report exceeds 64 KiB serialized limit');
  }
  return json;
}

export interface PairedTrialRunOptions {
  max_steps?: number;
  max_turns?: number;
  max_tokens?: number;
  deadline_ms?: number;
  preview_limit?: number;
}

export interface PairedTrialTaskFixture {
  task: string;
  adapterFactory: () => ModelAdapter;
  registry: ToolRegistryLike;
  contract?: { criteria: unknown[] };
  provenance: 'scripted' | 'recorded';
  requiresUnmountedService?: boolean;
  unmountedServiceReason?: string;
  options?: PairedTrialRunOptions;
}

export interface RunPairedTrialConfig {
  codeRevision: string;
  fixtures: Partial<Record<BaselineTaskId, PairedTrialTaskFixture>>;
  defaultOptions?: PairedTrialRunOptions;
}

export interface PairedArmResult {
  outcome: string;
  steps: number;
  exitReason: string;
  reasons: string[];
  knownTokens: number | 'unavailable';
  knownCost: number | 'unavailable';
}

export interface PairedTrialTaskResult {
  task_id: BaselineTaskId;
  status: 'executed' | 'coverage_gap' | 'blocked';
  provenance: 'scripted' | 'recorded' | null;
  reason?: string;
  baseline?: PairedArmResult;
  candidate?: PairedArmResult;
  ownerRegression: boolean;
  regressionDetails?: string[];
}

export interface PairedTrialReport {
  suite: 'core-paired-v1';
  execution: 'executed' | 'blocked';
  score_available: false;
  code_revision: string;
  attempted: number;
  owner_regressions: number;
  tasks: PairedTrialTaskResult[];
}

function extractArmResult(runResult: { outcome: string; steps: number; reasons: string[]; usage?: { knownTokens?: number; knownCost?: number } }): PairedArmResult {
  const reasons = Array.isArray(runResult.reasons) ? [...runResult.reasons] : [];
  const exitReason = reasons[0] ?? runResult.outcome;
  const knownTokens =
    runResult.usage && typeof runResult.usage.knownTokens === 'number'
      ? runResult.usage.knownTokens
      : 'unavailable';
  const knownCost =
    runResult.usage && typeof runResult.usage.knownCost === 'number'
      ? runResult.usage.knownCost
      : 'unavailable';

  return {
    outcome: runResult.outcome,
    steps: runResult.steps,
    exitReason,
    reasons,
    knownTokens,
    knownCost,
  };
}

export async function runCorePairedTrial(config: RunPairedTrialConfig): Promise<PairedTrialReport> {
  const runtime = new AgentRuntime();
  const tasks: PairedTrialTaskResult[] = [];
  let attempted = 0;
  let owner_regressions = 0;

  for (const taskId of BASELINE_TASK_IDS) {
    const fixture = config.fixtures[taskId];
    if (!fixture) {
      tasks.push({
        task_id: taskId,
        status: 'blocked',
        provenance: null,
        reason: 'missing_fixture_or_contract',
        ownerRegression: false,
      });
      continue;
    }

    if (fixture.requiresUnmountedService) {
      tasks.push({
        task_id: taskId,
        status: 'coverage_gap',
        provenance: fixture.provenance,
        reason: fixture.unmountedServiceReason ?? 'unmounted_service',
        ownerRegression: false,
      });
      continue;
    }

    attempted += 1;
    const mergedOptions: PairedTrialRunOptions = {
      ...config.defaultOptions,
      ...fixture.options,
    };

    const baseRun = await runtime.run(fixture.task, fixture.adapterFactory(), {
      ...mergedOptions,
      registry: fixture.registry,
      ...(fixture.contract ? { contract: fixture.contract } : {}),
      admission: { enabled: false },
    });
    const baseline = extractArmResult(baseRun);

    const candRun = await runtime.run(fixture.task, fixture.adapterFactory(), {
      ...mergedOptions,
      registry: fixture.registry,
      ...(fixture.contract ? { contract: fixture.contract } : {}),
      admission: { enabled: true },
    });
    const candidate = extractArmResult(candRun);

    const regressionDetails: string[] = [];
    if (baseline.outcome !== candidate.outcome) {
      regressionDetails.push(`outcome_divergence:${baseline.outcome}->${candidate.outcome}`);
    }
    if (baseline.exitReason !== candidate.exitReason) {
      regressionDetails.push(`exit_reason_divergence:${baseline.exitReason}->${candidate.exitReason}`);
    }

    const ownerRegression = regressionDetails.length > 0;
    if (ownerRegression) {
      owner_regressions += 1;
    }

    tasks.push({
      task_id: taskId,
      status: 'executed',
      provenance: fixture.provenance,
      baseline,
      candidate,
      ownerRegression,
      ...(ownerRegression ? { regressionDetails } : {}),
    });
  }

  return {
    suite: 'core-paired-v1',
    execution: attempted === 0 ? 'blocked' : 'executed',
    score_available: false,
    code_revision: config.codeRevision,
    attempted,
    owner_regressions,
    tasks,
  };
}
