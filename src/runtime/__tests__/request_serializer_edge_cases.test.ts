import { describe, it, expect } from 'vitest';
import { serializeChatCompletionRequest, serializeRequest, type ChatCompletionPayload } from '../request_serializer';

describe('serializeChatCompletionRequest edge cases and fidelity', () => {
  it('handles empty payload and complex nested structures identically across aliases', () => {
    const payload: ChatCompletionPayload = {
      model: 'test-model',
      messages: [
        {
          role: 'user',
          content: 'Hello with special chars: \u2603 \n \t \"',
          metadata: { nested: { count: 42, active: true, list: [1, 2, null] } },
        },
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: 'get_weather',
            parameters: {
              type: 'object',
              properties: { location: { type: 'string' } },
            },
          },
        },
      ],
      temperature: 0.7,
    };

    const serialized = serializeChatCompletionRequest(payload);
    const serializedAlias = serializeRequest(payload);

    expect(serialized).toBeInstanceOf(Buffer);
    expect(serializedAlias).toBeInstanceOf(Buffer);
    expect(Buffer.compare(serialized, serializedAlias)).toBe(0);

    const parsed = JSON.parse(serialized.toString('utf8'));
    expect(parsed).toEqual(payload);
  });

  it('serializes primitives and handles empty payload structure faithfully', () => {
    const emptyPayload = { messages: [] };
    const buf = serializeChatCompletionRequest(emptyPayload);
    expect(buf.toString('utf8')).toBe('{"messages":[]}');
  });
});
