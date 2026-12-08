/**
 * Minimal AgentRuntime surface used by the paired trial.
 *
 * The full controller loop is not reimplemented here. run() delegates to the
 * injected adapter through the same message seam (reasoning_details preserved)
 * and returns Finalizer-shaped fields the localhost accounting check needs.
 */

import type { ModelAdapter, ModelMessage } from './model_adapter';
import type { TaskContract } from './eval_baseline_blocked';

export interface RunResult {
  outcome: string | null;
  exitReason: string | null;
  steps: number;
  answer: string;
  toolNames: string[];
  /** Usage is not invented. Absent means the caller must report 'unavailable'. */
  usage?: { tokens?: number; cost?: number } | null;
}

export interface AgentRuntimeOptions {
  admissionEnabled: boolean;
  adapter: ModelAdapter;
  maxSteps?: number;
}

export class AgentRuntime {
  constructor(private readonly options: AgentRuntimeOptions) {}

  async run(contract: Pick<TaskContract, 'prompt'> & { tools?: (name: string, args: Record<string, unknown>) => string }): Promise<RunResult> {
    const maxSteps = this.options.maxSteps ?? 3;
    const messages: ModelMessage[] = [{ role: 'user', content: contract.prompt }];
    const toolNames: string[] = [];
    let steps = 0;
    for (let i = 0; i < maxSteps; i++) {
      const response = await this.options.adapter.complete(messages);
      steps += 1;
      if (response.kind === 'blocked') {
        return { outcome: null, exitReason: response.reason, steps: steps - 1, answer: '', toolNames, usage: null };
      }
      if (response.kind === 'error') {
        return { outcome: 'error', exitReason: response.reason, steps, answer: '', toolNames, usage: null };
      }
      if (response.kind === 'final') {
        return { outcome: 'final', exitReason: 'completed', steps, answer: response.text, toolNames, usage: null };
      }
      const call = response.tool_calls[0];
      if (!call) {
        return { outcome: 'error', exitReason: 'empty_tool_calls', steps, answer: '', toolNames, usage: null };
      }
      toolNames.push(call.name);
      const observation = contract.tools ? contract.tools(call.name, call.arguments) : '';
      messages.push({
        role: 'assistant',
        content: '',
        tool_calls: response.tool_calls,
        reasoning_details: response.reasoning_details,
      });
      messages.push({ role: 'tool', content: observation, tool_call_id: call.id });
    }
    return { outcome: 'incomplete', exitReason: 'max_steps', steps, answer: '', toolNames, usage: null };
  }
}
