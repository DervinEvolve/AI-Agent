import { describe, expect, it } from 'vitest';
import { decodeNativeEnvelope, makeNativeAssistantMessage } from '../native_envelope';

const schemas = [
  {
    name: 'add',
    inputSchema: {
      type: 'object',
      properties: { a: { type: 'number' } },
      required: ['a'],
    },
  },
];

describe('native envelope boundary and continuation fidelity', () => {
  it.each([null, undefined, false, 42, 'assistant', []])(
    'rejects non-message input %j',
    (message) => {
      expect(decodeNativeEnvelope(message, schemas).kind).toBe('rejected');
    },
  );

  it.each([false, 0, '', '[]', {}])(
    'does not fall back to a valid legacy action for malformed tool_calls %j',
    (toolCalls) => {
      const message = {
        role: 'assistant',
        kind: 'final_answer',
        text: 'legacy answer',
        content: JSON.stringify({ kind: 'final_answer', text: 'legacy answer' }),
        tool_calls: toolCalls,
        reasoning_details: [{ opaque: 'provider metadata' }],
      };
      expect(decodeNativeEnvelope(message, schemas).kind).toBe('rejected');
    },
  );

  it.each([
    'Before {"kind":"final_answer","text":"embedded"} after',
    '```json\n{"kind":"final_answer","text":"fenced"}\n```',
    '{"foo":{"kind":"final_answer","text":"nested"}}',
  ])('preserves noncompeting content and opaque continuation fields: %s', (content) => {
    const argumentsText = ' \n{ "a" : 2.5 }\t';
    const reasoningDetails = [
      { type: 'opaque', data: '  signed payload\n', nested: { values: [null, 0, false] } },
    ];
    const message = makeNativeAssistantMessage({
      id: 'provider-call-17',
      name: 'add',
      argumentsText,
      content,
      reasoningDetails,
    });
    const before = JSON.stringify(message);
    const result = decodeNativeEnvelope(message, schemas);

    expect(result.kind).toBe('native');
    if (result.kind !== 'native') throw new Error('Expected native decoding');
    expect(result.action).toMatchObject({
      kind: 'tool_call',
      toolName: 'add',
      arguments: { a: 2.5 },
    });
    expect(result.continuation.providerToolCallId).toBe('provider-call-17');
    expect(result.continuation.argumentsText).toBe(argumentsText);
    expect(result.continuation.content).toBe(content);
    expect(result.continuation.reasoningDetails).toEqual(reasoningDetails);
    expect(JSON.stringify(message)).toBe(before);
  });
});
