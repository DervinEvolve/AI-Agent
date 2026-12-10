import { describe, it, expect } from 'vitest';
import {
  serializeRequest,
  serializeChatCompletionRequest,
  type ChatCompletionPayload,
} from '../request_serializer';

describe('request_serializer', () => {
  it('serializes assistant tool_calls, reasoning_details, and tool result pairing fields unchanged', () => {
    const payload: ChatCompletionPayload = {
      model: 'test-model',
      messages: [
        { role: 'user', content: 'Run the tool' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call_abc_123',
              type: 'function',
              function: { name: 'lookup', arguments: '{"q":"test"}' },
            },
          ],
          reasoning_details: [
            { type: 'reasoning.encrypted', data: 'opaque-vault-bytes' },
          ],
        },
        {
          role: 'tool',
          tool_call_id: 'call_abc_123',
          content: '{"ok":true}',
        },
      ],
    };

    const buf = serializeRequest(payload);
    expect(Buffer.isBuffer(buf)).toBe(true);

    const parsed = JSON.parse(buf.toString('utf8')) as ChatCompletionPayload;
    expect(parsed).toEqual(payload);
    expect(parsed.messages[1].tool_calls).toEqual(payload.messages[1].tool_calls);
    expect(parsed.messages[1].reasoning_details).toEqual(payload.messages[1].reasoning_details);
    expect(parsed.messages[2]).toEqual({
      role: 'tool',
      tool_call_id: 'call_abc_123',
      content: '{"ok":true}',
    });
  });

  it('serializeRequest produces identical UTF-8 bytes to serializeChatCompletionRequest', () => {
    const payload: ChatCompletionPayload = {
      model: 'test-model',
      temperature: 0,
      stream: false,
      messages: [{ role: 'user', content: 'hello' }],
    };

    const a = serializeRequest(payload);
    const b = serializeChatCompletionRequest(payload);
    expect(a.equals(b)).toBe(true);
  });
});
