import { describe, expect, it } from 'vitest';
import {
  BASELINE_TASK_IDS,
  CORE_PAIRED_CONTRACTS,
  isLoopbackOrigin,
  resetStartedCallCounter,
  runCorePairedTrial,
  tryStartCall,
  peekStartedCalls,
  evaluateContract,
  type TaskContract,
  type TaskCriterion,
} from '../eval_baseline_blocked';

const good = [
  { type: 'tool_result' as const, toolName: 'calc' },
  { type: 'answer_predicate' as const, predicate: (answer: string) => answer === '5' },
] satisfies TaskCriterion[];

describe('core-paired-v1 trial arm', () => {
  it('pins criteria to the exported TaskContract union', () => {
    const contract: TaskContract = {
      task_id: 'arithmetic_evidence',
      prompt: 'add',
      criteria: good,
    };
    expect(contract.criteria[0]?.type).toBe('tool_result');
    expect(CORE_PAIRED_CONTRACTS).toHaveLength(6);
    expect(CORE_PAIRED_CONTRACTS.map((c) => c.task_id)).toEqual([...BASELINE_TASK_IDS]);
    for (const c of CORE_PAIRED_CONTRACTS) {
      expect(c.criteria.length).toBeGreaterThan(0);
      for (const criterion of c.criteria) {
        expect(criterion.type === 'tool_result' || criterion.type === 'answer_predicate').toBe(true);
      }
    }
  });

  it('does not treat an omitted call_id as an implicit tool pass', () => {
    const contract: TaskContract = {
      task_id: 'bounded_absence',
      prompt: 'x',
      criteria: [{ type: 'tool_result' }],
    };
    expect(evaluateContract(contract, 'anything', ['calc'])).toBe('fail');
  });

  it('localhost fixture runs both admission arms as orchestration evidence only', async () => {
    const report = await runCorePairedTrial();
    expect(report.execution).toBe('orchestration');
    expect(report.score_available).toBe(false);
    expect(report.model).toBeNull();
    expect(report.tokens).toBe('unavailable');
    expect(report.cost).toBe('unavailable');
    expect(report.denominator).toBe(6);
    expect(report.admission_divergence).toBe(false);
    expect(report.tasks).toHaveLength(6);
    expect(report.passes).toBe(6);
    for (const task of report.tasks) {
      expect(task.outcome).toBe('final');
      expect(task.exit_reason).toBe('completed');
      expect(task.steps).not.toBeNull();
    }
  });

  it('labels loopback live config as orchestration and does not set score_available', async () => {
    for (const baseUrl of [
      'http://127.0.0.1:9',
      'http://localhost:9',
      'http://[::1]:9',
      'http://0.0.0.0:9',
      'http://[::ffff:127.0.0.1]:9',
    ]) {
      const report = await runCorePairedTrial({
        live: { baseUrl, apiKey: 'k', model: 'google/gemini-3.8-flash' },
      });
      expect(report.score_available).toBe(false);
      expect(report.model).toBeNull();
      expect(report.attempted).toBe(0);
      expect(report.execution === 'orchestration' || report.execution === 'blocked').toBe(true);
    }
    expect(isLoopbackOrigin('http://127.4.0.1')).toBe(true);
    expect(isLoopbackOrigin('https://example.test')).toBe(false);
  });

  it('missing key does not start network and reports blocked', async () => {
    const report = await runCorePairedTrial({
      live: { baseUrl: 'https://example.test', apiKey: '  ', model: 'google/gemini-3.8-flash' },
    });
    expect(report.score_available).toBe(false);
    expect(report.attempted).toBe(0);
    expect(report.execution).toBe('blocked');
    expect(report.model).toBeNull();
    expect(report.tokens).toBe('unavailable');
    expect(report.call_count).toBe(0);
  });

  it('never starts the 19th call and marks unstarted tasks not_attempted', async () => {
    resetStartedCallCounter();
    let started = 0;
    for (let i = 0; i < 18; i++) {
      expect(tryStartCall(18)).toBe(true);
      started += 1;
    }
    expect(tryStartCall(18)).toBe(false);
    expect(peekStartedCalls()).toBe(18);
    expect(started).toBe(18);

    const report = await runCorePairedTrial({ maxStartedCalls: 0 });
    expect(report.tasks.every((t) => t.status === 'not_attempted')).toBe(true);
    expect(report.passes).toBe(0);
    expect(report.not_attempted).toBe(6);
    expect(report.score_available).toBe(false);
  });
});
