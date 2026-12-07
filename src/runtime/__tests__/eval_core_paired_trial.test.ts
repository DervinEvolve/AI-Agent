import { describe, expect, it } from 'vitest';
import { type ModelAdapter, type ToolRegistryLike } from '../agent_runtime';
import { runCorePairedTrial, type RunPairedTrialConfig } from '../eval_baseline_blocked';

class ScriptedAdapter implements ModelAdapter {
  private index = 0;
  constructor(private readonly script: Array<{ response: unknown; usage?: { tokens?: number; cost?: number } }>) {}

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

describe('runCorePairedTrial', () => {
  it('returns a blocked report with attempted=0 when no fixtures are provided', async () => {
    const report = await runCorePairedTrial({
      codeRevision: '8b28e7d',
      fixtures: {},
    });

    expect(report.suite).toBe('core-paired-v1');
    expect(report.execution).toBe('blocked');
    expect(report.score_available).toBe(false);
    expect(report.code_revision).toBe('8b28e7d');
    expect(report.attempted).toBe(0);
    expect(report.owner_regressions).toBe(0);
    expect(report.tasks).toHaveLength(6);
    for (const task of report.tasks) {
      expect(task.status).toBe('blocked');
      expect(task.provenance).toBeNull();
    }
  });

  it('executes real AgentRuntime.run sequentially under admission disabled vs enabled', async () => {
    const config: RunPairedTrialConfig = {
      codeRevision: '8b28e7d',
      fixtures: {
        arithmetic_evidence: {
          task: 'Compute 2+2',
          provenance: 'scripted',
          registry: noopRegistry,
          adapterFactory: () =>
            new ScriptedAdapter([
              { response: { kind: 'tool_call', toolName: 'noop', arguments: {} }, usage: { tokens: 10, cost: 0.01 } },
              { response: { kind: 'final_answer', text: '4', citations: [{ shape: 1, call_id: 'call_1' }] }, usage: { tokens: 15, cost: 0.02 } },
            ]),
        },
        bounded_absence: {
          task: 'Check unmounted service',
          provenance: 'scripted',
          registry: noopRegistry,
          requiresUnmountedService: true,
          unmountedServiceReason: 'isolated_python_unmounted',
          adapterFactory: () => new ScriptedAdapter([]),
        },
      },
    };

    const report = await runCorePairedTrial(config);
    expect(report.execution).toBe('executed');
    expect(report.score_available).toBe(false);
    expect(report.attempted).toBe(1);
    expect(report.owner_regressions).toBe(0);

    const executed = report.tasks.find((t) => t.task_id === 'arithmetic_evidence');
    expect(executed?.status).toBe('executed');
    expect(executed?.provenance).toBe('scripted');
    expect(executed?.baseline?.outcome).toBe('completion');
    expect(executed?.candidate?.outcome).toBe('completion');
    expect(executed?.baseline?.steps).toBe(1);
    expect(executed?.candidate?.steps).toBe(1);
    expect(executed?.ownerRegression).toBe(false);

    const gap = report.tasks.find((t) => t.task_id === 'bounded_absence');
    expect(gap?.status).toBe('coverage_gap');
    expect(gap?.reason).toBe('isolated_python_unmounted');
  });

  it('flags outcome or exit-reason divergence between arms as an owner regression', async () => {
    let arm = 0;
    const report = await runCorePairedTrial({
      codeRevision: '8b28e7d',
      fixtures: {
        dependent_lookup: {
          task: 'Divergent task',
          provenance: 'scripted',
          registry: noopRegistry,
          adapterFactory: () => {
            arm += 1;
            if (arm === 1) {
              return new ScriptedAdapter([
                { response: { kind: 'final_answer', text: 'done', claimsNoToolEvidence: true } },
              ]);
            }
            return new ScriptedAdapter([]);
          },
        },
      },
    });

    expect(report.attempted).toBe(1);
    expect(report.owner_regressions).toBe(1);
    const task = report.tasks.find((t) => t.task_id === 'dependent_lookup');
    expect(task?.ownerRegression).toBe(true);
    expect(task?.regressionDetails?.length).toBeGreaterThan(0);
  });
});
