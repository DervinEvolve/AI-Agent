/**
 * Request serializer helper providing deterministic JSON serialization
 * for model transport requests.
 */

export interface ChatCompletionPayload {
  model?: string;
  messages: Array<Record<string, unknown>>;
  tools?: Array<Record<string, unknown>>;
  tool_choice?: unknown;
  max_tokens?: number;
  max_completion_tokens?: number;
  temperature?: number;
  response_format?: unknown;
  stream?: boolean;
  [key: string]: unknown;
}

/**
 * Serializes a chat completion request payload to UTF-8 Buffer.
 * Preserves exact JSON stringification representation without wrapper overhead.
 */
export function serializeChatCompletionRequest(payload: unknown): Buffer {
  return Buffer.from(JSON.stringify(payload), 'utf8');
}

/**
 * Pure standalone serializer helper.
 */
export const serializeRequest = serializeChatCompletionRequest;
