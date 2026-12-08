import { describe, expect, it } from 'vitest';
import { AgentRuntime } from '../agent_runtime';
import type { ModelAdapter, ModelMessage, ModelResponse } from '../model_adapter';
import {
  BASELINE_TASK_IDS,
  CORE_PAIRED_CONTRACTS,
  evaluateContract,
  isLoopbackOrigin,
  peekStartedCalls,
  resetStartedCallCounter,
  runCorePairedTrial,
  tryStartCall,
  type TaskContract,
} from '../eval_baseline_blocked';

class CountingAdapter implements ModelAdapter {
  readonly supportsReasoningReplay = true;
  readonly calls: ModelMessage[][] = [];
  constructor(private readonly script: (messages: ModelMessage[]) => ModelResponse) {}
  async complete(messages: ModelMessage[]): Promise<ModelResponse> {
    this.calls.push(messages.map((m) => ({ ...m })));
    return this.script(messages);
  }
}

describe('live core-paired arm accounting', () => {
  it('counts a real non-loopback admission-on run over six and never starts the 19th call', async () => {
    resetStartedCallCounter();
    const adapter = new CountingAdapter((messages) => {
      const last = messages[messages.length - 1];
      if (last?.role === 'user') {
        return {
          kind: 'tool_calls',
          tool_calls: [{ id: 'c1', name: 'calc', arguments: { expression: '2+2' } }],
          reasoning_details: [{ type: 'reasoning', text: 'add' }],
        };
      }
      return { kind: 'final', text: '4' };
    });
    const runtime = new AgentRuntime({ admissionEnabled: true, adapter, maxSteps: 3 });
    const report = await runCorePairedTrial({
      runtime,
      adapter,
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'test-key-not-committed',
      model: 'google/gemini-3.8-flash',
    });

    expect(isLoopbackOrigin('https://openrouter.ai/api/v1')).toBe(false);
    expect(report.score_available).toBe(true);
    expect(report.execution).not.toBe('blocked');
    expect(report.model).toBe('google/gemini-3.8-flash');
    expect(report.denominator).toBe(6);
    expect(report.attempted + report.not_attempted).toBe(6);
    expect(report.passes).toBeLessThanOrEqual(report.attempted);
    expect(report.passes).toBeLessThanOrEqual(6);
    expect(peekStartedCalls()).toBeLessThanOrEqual(18);
    expect(adapter.calls.length).toBeLessThanOrEqual(18);
    expect(adapter.calls.length).toBeGreaterThan(0);

    const echoed = adapter.calls.find((batch) => batch.some((m) => m.role === 'assistant'));
    expect(echoed?.some((m) => m.reasoning_details != null)).toBe(true);

    const arithmetic = CORE_PAIRED_CONTRACTS.find((c) => c.task_id === 'arithmetic_evidence');
    expect(arithmetic).toBeDefined();
    expect(evaluateContract(arithmetic as TaskContract, '4', ['calc'])).toBe('pass');
    expect(evaluateContract(arithmetic as TaskContract, 'nope', ['calc'])).not.toBe('pass');

    expect(report.tokens).toBe('unavailable');
    expect(report.cost).toBe('unavailable');
    expect(BASELINE_TASK_IDS).toHaveLength(6);
  });

  it('blocks when the adapter cannot replay reasoning_details and does not invent passes', async () => {
    resetStartedCallCounter();
    const adapter: ModelAdapter = {
      supportsReasoningReplay: false,
      async complete() {
        return { kind: 'final', text: '4' };
      },
    };
    const report = await runCorePairedTrial({
      runtime: new AgentRuntime({ admissionEnabled: true, adapter }),
      adapter,
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'test-key-not-committed',
      model: 'google/gemini-3.8-flash',
    });
    expect(report.score_available).toBe(false);
    expect(report.attempted).toBe(0);
    expect(report.passes).toBe(0);
    expect(peekStartedCalls()).toBe(0);
  });

  it('refuses to start a call once eighteen have already been recorded', () => {
    resetStartedCallCounter();
    let started = 0;
    for (let i = 0; i < 18; i++) {
      if (tryStartCall()) started += 1;
    }
    expect(started).toBe(18);
    expect(tryStartCall()).toBe(false);
    expect(peekStartedCalls()).toBe(18);
  });
});
