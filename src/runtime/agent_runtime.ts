import { LiveModelAdapter, type ModelMessage } from "./live_model_adapter.js";
import { ActionDecoder } from "./action_decoder.js";
import { ToolRegistry } from "./tool_registry.js";
import { Finalizer } from "./finalizer.js";

export interface AgentRuntimeOptions {
  modelAdapter: LiveModelAdapter;
  actionDecoder: ActionDecoder;
  toolRegistry: ToolRegistry;
  finalizer: Finalizer;
}

export interface AgentRunParams {
  input: string;
  abortSignal?: AbortSignal;
  onTurn?: () => void;
  onToolDispatch?: (name: string, args: unknown) => void;
}

export interface AgentRunResult {
  verdict: string;
  unresolved: string[];
  tokens?: number | "unavailable";
  cost?: number | "unavailable";
}

export class AgentRuntime {
  constructor(private readonly opts: AgentRuntimeOptions) {}

  async run(params: AgentRunParams): Promise<AgentRunResult> {
    const messages: ModelMessage[] = [
      { role: "user", content: params.input },
    ];

    const executionHistory: Array<{ tool: string; result: unknown }> = [];
    const inFlightDispatches = new Set<Promise<void>>();
    const maxTurns = 8;
    let currentTurn = 0;

    try {
      while (currentTurn < maxTurns) {
        if (params.abortSignal?.aborted) {
          throw new Error("AbortError");
        }

        params.onTurn?.();
        currentTurn++;

        const response = await this.opts.modelAdapter.chatCompletions({
          messages,
          tools: this.opts.toolRegistry.toModelTools(),
          abortSignal: params.abortSignal,
        });

        const decoded = this.opts.actionDecoder.decode(response);

        // Record assistant turn preserving reasoning_details and tool_calls round-trip
        const assistantMessage: ModelMessage = {
          role: "assistant",
          content: response.content,
          reasoning_details: response.reasoning_details,
        };
        if (response.tool_calls) {
          assistantMessage.tool_calls = response.tool_calls;
        }
        messages.push(assistantMessage);

        if (decoded.isFinal || !decoded.toolCalls || decoded.toolCalls.length === 0) {
          const finalized = this.opts.finalizer.finalize(
            decoded.message ?? "",
            executionHistory
          );
          return {
            verdict: finalized.verdict,
            unresolved: finalized.unresolved,
            tokens: "unavailable",
            cost: "unavailable",
          };
        }

        // Dispatch tool calls
        for (const call of decoded.toolCalls) {
          if (params.abortSignal?.aborted) {
            throw new Error("AbortError");
          }
          params.onToolDispatch?.(call.name, call.arguments);

          const dispatchPromise = (async () => {
            const toolRes = await this.opts.toolRegistry.dispatch(call.name, call.arguments);
            executionHistory.push({ tool: call.name, result: toolRes });
            messages.push({
              role: "tool",
              tool_call_id: call.id,
              content: JSON.stringify(toolRes),
            });
          })();

          inFlightDispatches.add(dispatchPromise);
          try {
            await dispatchPromise;
          } finally {
            inFlightDispatches.delete(dispatchPromise);
          }
        }
      }

      const finalized = this.opts.finalizer.finalize("Reached max turns", executionHistory);
      return {
        verdict: finalized.verdict,
        unresolved: finalized.unresolved,
        tokens: "unavailable",
        cost: "unavailable",
      };
    } finally {
      // Always drain started tool dispatches before exit
      if (inFlightDispatches.size > 0) {
        await Promise.allSettled(Array.from(inFlightDispatches));
      }
    }
  }
}
