/**
 * Narrow model-adapter seam used by the core-paired trial.
 *
 * assistant tool_calls and reasoning_details must be stored on ModelMessage and
 * echoed unchanged on the next request. Dropping or reordering reasoning_details
 * 400s Gemini tool follow-ups.
 */

export interface ModelToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ModelMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_calls?: readonly ModelToolCall[];
  /** Full provider block. Must be replayed unmodified, including order. */
  reasoning_details?: unknown;
  tool_call_id?: string;
}

export interface ModelToolSchema {
  name: string;
  parameters?: Record<string, unknown>;
}

export type ModelResponse =
  | {
      kind: 'tool_calls';
      tool_calls: ModelToolCall[];
      reasoning_details?: unknown;
    }
  | { kind: 'final'; text: string; reasoning_details?: unknown }
  | { kind: 'error'; reason: string }
  | { kind: 'blocked'; reason: string };

export interface ModelAdapter {
  complete(messages: ModelMessage[]): Promise<ModelResponse>;
  /** When false, live scoring must be blocked rather than simulated. */
  readonly supportsReasoningReplay: boolean;
}
