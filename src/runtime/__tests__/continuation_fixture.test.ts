import { describe, it, expect } from 'vitest';
import { buildChatCompletionFixture, buildContinuationFixture } from '../continuation_fixture';
import { decodeNativeEnvelope } from '../native_envelope';

describe('continuation_fixture builders', () => {
  const schemas = [
    {
      name: 'calculate',
      inputSchema: {
        type: 'object',
        properties: { value: { type: 'number' } },
        required: ['value'],
      },
    },
  ];

  it('buildChatCompletionFixture constructs compliant envelope and bare message with object arguments', () => {
    const built = buildChatCompletionFixture({
      id: 'call_calc_99',
      toolName: 'calculate',
      arguments: { value: 42 },
      reasoningDetails: [{ type: 'thought', text: 'internal note' }],
      content: null,
      finishReason: 'tool_calls',
      usage: { prompt_tokens: 100, completion_tokens: 25 },
    });

    expect(built.bareMessage.role).toBe('assistant');
    expect(built.bareMessage.content).toBeNull();
    expect(built.bareMessage.reasoning_details).toEqual([{ type: 'thought', text: 'internal note' }]);

    expect(Array.isArray(built.bareMessage.tool_calls)).toBe(true);
    const toolCalls = built.bareMessage.tool_calls as Array<any>;
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].id).toBe('call_calc_99');
    expect(toolCalls[0].type).toBe('function');
    expect(toolCalls[0].function.name).toBe('calculate');
    expect(toolCalls[0].function.arguments).toBe(JSON.stringify({ value: 42 }));

    expect(built.envelope.object).toBe('chat.completion');
    expect(built.envelope.choices[0].finish_reason).toBe('tool_calls');
    expect(built.envelope.choices[0].message).toEqual(built.bareMessage);
    expect(built.envelope.usage).toEqual({ prompt_tokens: 100, completion_tokens: 25 });

    // Verify bareMessage directly decodes cleanly with decodeNativeEnvelope
    const decoded = decodeNativeEnvelope(built.bareMessage, schemas);
    expect(decoded.kind).toBe('tool_call');
    if (decoded.kind === 'tool_call') {
      expect(decoded.calls).toHaveLength(1);
      expect(decoded.calls[0].callId).toBe('call_calc_99');
      expect(decoded.calls[0].name).toBe('calculate');
      expect(decoded.calls[0].arguments).toEqual({ value: 42 });
      expect(decoded.reasoningDetails).toEqual([{ type: 'thought', text: 'internal note' }]);
    }
  });

  it('buildContinuationFixture supports legacy action content fallback with opaque reasoning details', () => {
    const legacy = { type: 'legacy_command', command: 'ping' };
    const built = buildContinuationFixture({
      legacyAction: legacy,
      reasoningDetails: ['sig_alpha'],
    });

    expect(built.bareMessage.tool_calls).toBeUndefined();
    expect(typeof built.bareMessage.content).toBe('string');
    expect(JSON.parse(built.bareMessage.content as string)).toEqual(legacy);
    expect(built.bareMessage.reasoning_details).toEqual(['sig_alpha']);

    const decoded = decodeNativeEnvelope(built.bareMessage, schemas);
    expect(decoded.kind).toBe('legacy');
    if (decoded.kind === 'legacy') {
      expect(decoded.action).toEqual(legacy);
      expect(decoded.reasoningDetails).toEqual(['sig_alpha']);
    }
  });

  it('buildChatCompletionFixture passes through toolCallsRaw verbatim for reject-branch testing', () => {
    const built = buildChatCompletionFixture({
      toolCallsRaw: 'malformed_non_array',
    });

    expect(built.bareMessage.tool_calls).toBe('malformed_non_array');
    const decoded = decodeNativeEnvelope(built.bareMessage, schemas);
    expect(decoded.kind).toBe('rejected');
  });
});
