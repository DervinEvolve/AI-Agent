import { describe, expect, it } from 'vitest';
import { type ModelAdapter, type ToolRegistryLike } from '../agent_runtime';
import {
  baselineAdmissionFailures,
  runCorePairedTrial,
  type RunPairedTrialConfig,
} from '../eval_baseline_blocked';

class ScriptedAdapter implements ModelAdapter {
  private index = 0;
  constructor(
    private readonly script: Array<{ response: unknown; usage?: { tokens?: number; cost?: number } }>
  ) {}

  async complete(): Promise<{ response: unknown; usage?: { tokens?: number; cost?: number } }> {
    const item = this.script[this.index];
    this.index += 1;
    if (!item) {
      throw new Error('ScriptedAdapter exhausted');
    }
    return item;
  }
}

const noopRegistry: ToolRegistryLike = {
  listSchemas: () => [{ name: 'noop', inputSchema: { type: 'object', properties: {} } }],
  isIdempotent: () => true,
  call: async () => ({ status: 'ok', output: { ok: true } }),
};

describe('eval_baseline_blocked follow-up coverage', () => {
  it('baselineAdmissionFailures flags missing credentials only in live mode and checks availability flags', () => {
    const liveReasons = baselineAdmissionFailures({
      mode: 'live',
      credential: '   ',
      harnessAvailable: false,
      adapterAvailable: false,
      wireFeaturesAvailable: false,
      directCitationsAvailable: true,
      exposureTrackingAvailable: true,
    });

    expect(liveReasons).toContain('credentials_unavailable');
    expect(liveReasons).toContain('harness_unavailable');
    expect(liveReasons).toContain('adapter_unavailable');
    expect(liveReasons).toContain('wire_features_unavailable');

    const scriptedReasons = baselineAdmissionFailures({
      mode: 'scripted',
      harnessAvailable: true,
      adapterAvailable: true,
      wireFeaturesAvailable: true,
      directCitationsAvailable: true,
      exposureTrackingAvailable: true,
    });

    expect(scriptedReasons).not.toContain('credentials_unavailable');
  });

  it('runCorePairedTrial runs a single scripted fixture and preserves score_available=false and provenance', async () => {
    const config: RunPairedTrialConfig = {
      codeRevision: '8b28e7d',
      fixtures: {
        bounded_absence: {
          task: 'Verify absence',
          provenance: 'scripted',
          registry: noopRegistry,
          adapterFactory: () =>
            new ScriptedAdapter([
              { response: { kind: 'final', answer: 'absent' }, usage: { tokens: 10, cost: 0.001 } },
            ]),
        },
      },
    };

    const report = await runCorePairedTrial(config);

    expect(report.suite).toBe('core-paired-v1');
    expect(report.score_available).toBe(false);
    expect(report.code_revision).toBe('8b28e7d');
    expect(report.attempted).toBe(1);
    expect(report.owner_regressions).toBe(0);
    expect(report.tasks).toHaveLength(6);

    const ranTask = report.tasks.find((t) => t.task_id === 'bounded_absence');
    expect(ranTask).toBeDefined();
    expect(ranTask?.provenance).toBe('scripted');
    expect(ranTask?.status).not.toBe('blocked');
  });

  it('runCorePairedTrial flags an owner regression when candidate diverges from baseline', async () => {
    let armCall = 0;
    const config: RunPairedTrialConfig = {
      codeRevision: '8b28e7d',
      fixtures: {
        known_failure_repair: {
          task: 'Repair known failure',
          provenance: 'scripted',
          registry: noopRegistry,
          adapterFactory: () => {
            armCall += 1;
            if (armCall === 1) {
              return new ScriptedAdapter([{ response: { kind: 'final', answer: 'repaired' } }]);
            }
            return new ScriptedAdapter([]);
          },
        },
      },
    };

    const report = await runCorePairedTrial(config);

    expect(report.attempted).toBe(1);
    expect(report.owner_regressions).toBeGreaterThanOrEqual(1);
  });
});
