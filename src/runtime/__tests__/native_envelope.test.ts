import { describe, it, expect } from 'vitest';
import { decodeNativeEnvelope, makeNativeAssistantMessage } from '../native_envelope';

const schemas = [
  { name: 'add', inputSchema: { type: 'object', properties: { a: { type: 'number' } }, required: ['a'] } },
];

describe('decodeNativeEnvelope', () => {
  it.each([undefined, null, []])('legacy selection for tool_calls=%j', (tc) => {
    const r = decodeNativeEnvelope({ role: 'assistant', content: 'x', tool_calls: tc, reasoning_details: [{}] }, schemas);
    expect(r.kind).toBe('legacy');
  });

  it.each([undefined, null, 'hello'])('native accepted with content %j', (content) => {
    const msg = makeNativeAssistantMessage({
      id: 'p1', name: 'add', argumentsText: '{ "a": 1 }', content, reasoningDetails: [{ t: 1 }],
    });
    const r = decodeNativeEnvelope(msg, schemas);
    expect(r.kind).toBe('native');
    if (r.kind !== 'native') return;
    expect(r.action).toMatchObject({ kind: 'tool_call', toolName: 'add', arguments: { a: 1 } });
    expect(r.continuation.providerToolCallId).toBe('p1');
    expect(r.continuation.argumentsText).toBe('{ "a": 1 }');
  });

  it('rejects competing complete legacy action content', () => {
    const msg = makeNativeAssistantMessage({
      id: 'p1', name: 'add', argumentsText: '{"a":1}',
      content: JSON.stringify({ kind: 'final_answer', text: 'hi' }),
    });
    expect(decodeNativeEnvelope(msg, schemas).kind).toBe('rejected');
  });

  it.each(['prose', '```json\n{"kind":"final_answer","text":"x"}\n```', '{"foo":1}'])('keeps content %j', (c) => {
    const msg = makeNativeAssistantMessage({ id: 'p', name: 'add', argumentsText: '{"a":1}', content: c });
    expect(decodeNativeEnvelope(msg, schemas).kind).toBe('native');
  });

  it('rejects malformed natives', () => {
    const ok = { id: 'p', type: 'function', function: { name: 'add', arguments: '{"a":1}' } };
    for (const tc of [
      'x', {}, [ok, { ...ok, id: 'q' }], [{ ...ok, id: '' }],
      [{ ...ok, function: { name: 'add', arguments: '{bad' } }],
      [{ ...ok, function: { name: 'add', arguments: { a: 1 } } }],
      [{ ...ok, type: 'x' }], [null],
    ]) {
      expect(decodeNativeEnvelope({ role: 'assistant', tool_calls: tc }, schemas).kind).toBe('rejected');
    }
  });
});
