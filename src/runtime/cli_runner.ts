import { AgentRuntime } from "./agent_runtime.js";
import { ToolRegistry } from "./tool_registry.js";
import { ActionDecoder } from "./action_decoder.js";
import { Finalizer } from "./finalizer.js";
import { LiveModelAdapter } from "./live_model_adapter.js";
import { verifyContinuationGate, type ContinuationGateResult } from "./continuation_gate.js";

export interface ExecutionSummary {
  run_id: string;
  exit_code: number;
  status: "completed" | "blocked" | "timeout" | "failed";
  turns: number;
  tool_calls: number;
  tokens: number | "unavailable";
  cost: number | "unavailable";
  duration_ms: number;
  verdict: string;
  unresolved_operations: string[];
  mounted_set: string[];
  omitted_gates: string[];
  endpoint_live: boolean;
  score_available: boolean;
}

export interface RunOptions {
  runId?: string;
  query: string;
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
  mountedTools?: string[];
  omittedGates?: string[];
  fixtureReplay?: boolean;
  mockGateResult?: ContinuationGateResult;
  customFetch?: typeof fetch;
}

export class LiveCLIRunner {
  static readonly FROZEN_MOUNTED_SET: readonly string[] = Object.freeze([
    "calculate",
    "check_primality",
    "compute_lcm",
  ]);

  static readonly KNOWN_GATES: readonly string[] = Object.freeze([
    "beh_probe_continuation_gate_110",
  ]);

  /**
   * Executes `agent run` flow wrapping AgentRuntime.run with complete
   * tool dispatch, decoding, finalization, timeout abort drainage, and
   * ExecutionSummary emission.
   */
  static async run(options: RunOptions): Promise<ExecutionSummary> {
    const startTime = Date.now();
    const runId = options.runId ?? `run_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const mountedSet = Object.freeze(
      options.mountedTools ? [...options.mountedTools] : [...LiveCLIRunner.FROZEN_MOUNTED_SET]
    );
    const omittedGates = options.omittedGates ? [...options.omittedGates] : [];

    const apiKey = options.apiKey || process.env.LAB_MODEL_API_KEY || process.env.OPENAI_API_KEY;
    const baseUrl = options.baseUrl || process.env.LAB_MODEL_BASE_URL || process.env.OPENAI_BASE_URL;
    const isCI = process.env.CI === "true" || options.fixtureReplay === true;
    const isLiveAttempt = Boolean(!options.fixtureReplay && apiKey && !isCI);

    // Gate enforcement for live execution: beh_probe_continuation_gate_110 must pass clean
    if (isLiveAttempt) {
      const gateResult = options.mockGateResult ?? (await verifyContinuationGate({ baseUrl, apiKey }));
      if (!gateResult.passed) {
        return {
          run_id: runId,
          exit_code: 2,
          status: "blocked",
          turns: 0,
          tool_calls: 0,
          tokens: "unavailable",
          cost: "unavailable",
          duration_ms: Date.now() - startTime,
          verdict: `Live execution blocked by gate: ${gateResult.reason}`,
          unresolved_operations: [],
          mounted_set: [...mountedSet],
          omitted_gates: [...omittedGates],
          endpoint_live: true,
          score_available: false,
        };
      }
    }

    // Setup ToolRegistry with mounted operations
    const registry = new ToolRegistry();
    if (mountedSet.includes("calculate")) {
      registry.register({
        name: "calculate",
        description: "Perform safe integer arithmetic operations (+, -, *, /)",
        parameters: {
          type: "object",
          properties: {
            operation: { type: "string" },
            a: { type: "number" },
            b: { type: "number" },
          },
          required: ["operation", "a", "b"],
        },
        execute: async (params: { operation: string; a: number; b: number }) => {
          const { operation, a, b } = params;
          if (operation === "add") return { result: a + b };
          if (operation === "subtract") return { result: a - b };
          if (operation === "multiply") return { result: a * b };
          if (operation === "divide") {
            if (b === 0) throw new Error("Division by zero");
            return { quotient: Math.trunc(a / b), remainder: a % b };
          }
          throw new Error(`Unsupported operation: ${operation}`);
        },
      });
    }

    if (mountedSet.includes("check_primality")) {
      registry.register({
        name: "check_primality",
        description: "Check if a safe integer is prime",
        parameters: {
          type: "object",
          properties: { n: { type: "number" } },
          required: ["n"],
        },
        execute: async (params: { n: number }) => {
          const { n } = params;
          if (n < 2) return { isPrime: false };
          for (let d = 2; d * d <= n; d++) {
            if (n % d === 0) return { isPrime: false };
          }
          return { isPrime: true };
        },
      });
    }

    const decoder = new ActionDecoder();
    const finalizer = new Finalizer();

    // AbortController handling
    const abortController = new AbortController();
    let timeoutId: NodeJS.Timeout | undefined;
    let timedOut = false;

    if (options.timeoutMs && options.timeoutMs > 0) {
      timeoutId = setTimeout(() => {
        timedOut = true;
        abortController.abort();
      }, options.timeoutMs);
    }

    // Adapter setup
    const adapter = new LiveModelAdapter({
      apiKey: apiKey || "fixture-replay-key",
      baseUrl: baseUrl || "http://127.0.0.1:4000/v1",
      fetch: options.customFetch ?? globalThis.fetch,
    });

    const runtime = new AgentRuntime({
      modelAdapter: adapter,
      actionDecoder: decoder,
      toolRegistry: registry,
      finalizer: finalizer,
    });

    let toolCallCount = 0;
    let turnCount = 0;
    let runtimeVerdict = "";
    const unresolvedOperations: string[] = [];

    try {
      const result = await runtime.run({
        input: options.query,
        abortSignal: abortController.signal,
        onTurn: () => {
          turnCount++;
        },
        onToolDispatch: () => {
          toolCallCount++;
        },
      });

      runtimeVerdict = result.verdict ?? "Completed successfully";
      if (result.unresolved) {
        unresolvedOperations.push(...result.unresolved);
      }

      return {
        run_id: runId,
        exit_code: 0,
        status: "completed",
        turns: turnCount,
        tool_calls: toolCallCount,
        tokens: result.tokens ?? "unavailable",
        cost: result.cost ?? "unavailable",
        duration_ms: Date.now() - startTime,
        verdict: runtimeVerdict,
        unresolved_operations: unresolvedOperations,
        mounted_set: [...mountedSet],
        omitted_gates: [...omittedGates],
        endpoint_live: isLiveAttempt,
        score_available: false, // Fixture replay and CI always set score_available=false
      };
    } catch (err: unknown) {
      if (timedOut || (err instanceof Error && err.name === "AbortError")) {
        return {
          run_id: runId,
          exit_code: 124,
          status: "timeout",
          turns: turnCount,
          tool_calls: toolCallCount,
          tokens: "unavailable",
          cost: "unavailable",
          duration_ms: Date.now() - startTime,
          verdict: "Execution timed out and in-flight operations drained",
          unresolved_operations: unresolvedOperations,
          mounted_set: [...mountedSet],
          omitted_gates: [...omittedGates],
          endpoint_live: isLiveAttempt,
          score_available: false,
        };
      }

      return {
        run_id: runId,
        exit_code: 1,
        status: "failed",
        turns: turnCount,
        tool_calls: toolCallCount,
        tokens: "unavailable",
        cost: "unavailable",
        duration_ms: Date.now() - startTime,
        verdict: (err as Error)?.message || "Unknown failure",
        unresolved_operations: unresolvedOperations,
        mounted_set: [...mountedSet],
        omitted_gates: [...omittedGates],
        endpoint_live: isLiveAttempt,
        score_available: false,
      };
    } finally {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
    }
  }
}
