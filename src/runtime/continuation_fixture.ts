export interface ContinuationFixtureOptions {
  id?: string;
  toolName?: string;
  arguments?: Record<string, unknown> | string | null;
  content?: string | null;
  reasoningDetails?: unknown[];
  model?: string;
  finishReason?: string;
  usage?: { prompt_tokens: number; completion_tokens: number };
  legacyAction?: Record<string, unknown>;
  toolCallsRaw?: unknown;
}

export interface ChatCompletionEnvelope {
  id: string;
  object: 'chat.completion';
  created: number;
  model: string;
  choices: Array<{
    index: number;
    finish_reason: string;
    message: Record<string, unknown>;
  }>;
  usage: { prompt_tokens: number; completion_tokens: number };
}

export interface BuiltFixture {
  bareMessage: Record<string, unknown>;
  envelope: ChatCompletionEnvelope;
}

/**
 * Exported fixture builder for cap_provider_transcript_106 continuation and decode testing.
 * Builds OpenAI-compatible chat completion envelopes containing bare assistant messages,
 * native tool calls, reasoning_details, or legacy action content.
 */
export function buildChatCompletionFixture(options: ContinuationFixtureOptions = {}):
  BuiltFixture {
  const bareMessage: Record<string, unknown> = {
    role: 'assistant',
    content: options.content !== undefined ? options.content : null,
  };

  if (options.toolCallsRaw !== undefined) {
    bareMessage.tool_calls = options.toolCallsRaw;
  } else if (options.arguments !== null && options.toolName !== undefined) {
    const toolCallId = options.id ?? 'call_fixture_106';
    const argsText =
      typeof options.arguments === 'string'
        ? options.arguments
        : JSON.stringify(options.arguments ?? { a: 1 });
    bareMessage.tool_calls = [
      {
        id: toolCallId,
        type: 'function',
        function: {
          name: options.toolName,
          arguments: argsText,
        },
      },
    ];
  }

  if (options.reasoningDetails !== undefined) {
    bareMessage.reasoning_details = options.reasoningDetails;
  }

  if (options.legacyAction !== undefined) {
    Object.assign(bareMessage, options.legacyAction);
    if (bareMessage.content === null) {
      bareMessage.content = JSON.stringify(options.legacyAction);
    }
  }

  const finishReason =
    options.finishReason ??
    (bareMessage.tool_calls && Array.isArray(bareMessage.tool_calls) && bareMessage.tool_calls.length > 0
      ? 'tool_calls'
      : 'stop');

  const envelope: ChatCompletionEnvelope = {
    id: 'chatcmpl-fixture-106',
    object: 'chat.completion',
    created: 1710000000,
    model: options.model ?? 'fixture-model',
    choices: [
      {
        index: 0,
        finish_reason: finishReason,
        message: bareMessage,
      },
    ],
    usage: options.usage ?? { prompt_tokens: 10, completion_tokens: 5 },
  };

  return { bareMessage, envelope };
}

export const buildContinuationFixture = buildChatCompletionFixture;
