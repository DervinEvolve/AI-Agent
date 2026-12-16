export interface FinalizerResult {
  verdict: string;
  unresolved: string[];
}

export class Finalizer {
  finalize(message: string, executionHistory: Array<{ tool: string; result: unknown }>): FinalizerResult {
    return {
      verdict: message.trim() || "Task concluded",
      unresolved: [],
    };
  }
}
