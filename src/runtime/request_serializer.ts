export interface ChatCompletionMessage {
  role: string;
  content?: string | null;
  tool_calls?: unknown;
  reasoning_details?: unknown;
  tool_call_id?: string;
  [key: string]: unknown;
}

export interface ChatCompletionPayload {
  model?: string;
  messages: ChatCompletionMessage[];
  tools?: unknown[];
  tool_choice?: unknown;
  temperature?: number;
  max_tokens?: number;
  max_completion_tokens?: number;
  response_format?: unknown;
  stream?: boolean;
  [key: string]: unknown;
}

/**
 * Serializes a chat completion request payload to UTF-8 JSON bytes without
 * mutating or scrubbing assistant `tool_calls`, `reasoning_details`, or
 * tool-result pairing fields.
 */
export function serializeChatCompletionRequest(payload: ChatCompletionPayload): Buffer {
  return Buffer.from(JSON.stringify(payload), 'utf8');
}

export function serializeRequest(payload: ChatCompletionPayload): Buffer {
  return serializeChatCompletionRequest(payload);
}
