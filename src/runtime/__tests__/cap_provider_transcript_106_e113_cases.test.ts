import { describe, it, expect } from 'vitest';
import { decodeNativeEnvelope, makeNativeAssistantMessage } from '../native_envelope';
import { serializeRequest, serializeChatCompletionRequest, type ChatCompletionPayload } from '../request_serializer';

/**
 * cap_provider_transcript_106 / delivery_e113: the four named cases.
 *
 * Envelope kinds asserted here are 'rejected' | 'legacy' | 'native' only
 * (never 'tool_call'). Every case is its own test and carries its own
 * kind/reason in the failure message, so a red run names the case instead of
 * one aggregate 'fail'.
 */

type EnvelopeInput = Parameters<typeof decodeNativeEnvelope>[0];
type EnvelopeKind = 'rejected' | 'legacy' | 'native';

const schemas = [
  { name: 'add', inputSchema: { type: 'object', properties: { a: { type: 'number' } }, required: ['a'] } },
];

const PROVIDER_CALL_ID = 'call_prov_9f3a';
const RUNTIME_CALL_ID = 'rt_call_0001';

function nativeCall(id: string, argumentsText = '{"a":1}') {
  return { id, type: 'function', function: { name: 'add', arguments: argumentsText } };
}

function decode(message: unknown) {
  return decodeNativeEnvelope(message as EnvelopeInput, schemas);
}

/** Per-case diagnostic: the decoder's own kind and (if it exposes one) reason. */
function diagnose(caseName: string, result: unknown, expected: EnvelopeKind): string {
  const record = (result ?? {}) as Record<string, unknown>;
  const reason = 'reason' in record ? ` reason=${JSON.stringify(record.reason)}` : '';
  return `case "${caseName}": decoder kind=${JSON.stringify(record.kind)}${reason}, expected kind="${expected}"`;
}

describe('cap_provider_transcript_106 e113 named cases', () => {
  it('serializer imports resolve to functions (import unresolved is not a decoder failure)', () => {
    expect(typeof serializeRequest, 'import unresolved: serializeRequest').toBe('function');
    expect(typeof serializeChatCompletionRequest, 'import unresolved: serializeChatCompletionRequest').toBe('function');
    expect(typeof decodeNativeEnvelope, 'import unresolved: decodeNativeEnvelope').toBe('function');
  });

  it('case native: a well-formed single native call decodes native', () => {
    const message = makeNativeAssistantMessage({
      id: PROVIDER_CALL_ID,
      name: 'add',
      argumentsText: '{"a":1}',
      content: null,
    });
    const result = decode(message);
    expect(result.kind, diagnose('native', result, 'native')).toBe('native');
    if (result.kind !== 'native') return;
    expect(result.action).toMatchObject({ toolName: 'add', arguments: { a: 1 } });
    expect(result.continuation.providerToolCallId).toBe(PROVIDER_CALL_ID);
  });

  it('case legacy: an envelope without tool_calls decodes legacy', () => {
    const result = decode({
      role: 'assistant',
      content: JSON.stringify({ kind: 'final_answer', text: 'done' }),
    });
    expect(result.kind, diagnose('legacy', result, 'legacy')).toBe('legacy');
  });

  it.each([
    ['unparseable arguments', [nativeCall(PROVIDER_CALL_ID, '{bad')]],
    ['empty provider id', [nativeCall('')]],
    ['tool_calls not an array', 'x'],
  ])('case malformed (%s): decodes rejected', (label, toolCalls) => {
    const result = decode({ role: 'assistant', content: null, tool_calls: toolCalls });
    expect(result.kind, diagnose(`malformed/${label}`, result, 'rejected')).toBe('rejected');
  });

  it('slice policy, batch dispatcher not mounted: two native calls in one turn are rejected', () => {
    // Slice policy only (conflict_108_226); not part of decoder_kind_contract.
    const result = decode({
      role: 'assistant',
      content: null,
      tool_calls: [nativeCall(PROVIDER_CALL_ID), nativeCall('call_prov_second')],
    });
    expect(result.kind, diagnose('batch dispatcher not mounted', result, 'rejected')).toBe('rejected');
  });

  describe('case continuation: assistant turn replayed unchanged, tool result keyed to provider call id', () => {
    const reasoningDetails = [{ type: 'reasoning.encrypted', data: 'opaque-vault-bytes' }];

    it.each([
      ['reasoning_details present', true],
      ['reasoning_details absent', false],
    ])('%s', (label, withReasoning) => {
      const assistant: Record<string, unknown> = {
        role: 'assistant',
        content: null,
        tool_calls: [nativeCall(PROVIDER_CALL_ID, '{ "a": 1 }')],
      };
      if (withReasoning) assistant.reasoning_details = reasoningDetails;
      const assistantBefore = structuredClone(assistant);

      const decoded = decode(assistant);
      expect(decoded.kind, diagnose(`continuation/${label}`, decoded, 'native')).toBe('native');
      if (decoded.kind !== 'native') return;
      // Decoding must not mutate the provider's assistant message.
      expect(assistant).toEqual(assistantBefore);

      // The runtime tracks the call under its own id; the wire must use the provider's.
      const runtimeCall = { callId: RUNTIME_CALL_ID, providerCallId: decoded.continuation.providerToolCallId };
      expect(runtimeCall.providerCallId).toBe(PROVIDER_CALL_ID);
      expect(runtimeCall.providerCallId).not.toBe(runtimeCall.callId);

      const toolMessage = { role: 'tool', tool_call_id: runtimeCall.providerCallId, content: '{"sum":1}' };
      const payload = {
        model: 'thinkingmachines/inkling-2-small',
        messages: [{ role: 'user', content: 'add one' }, assistant, toolMessage],
      } as unknown as ChatCompletionPayload;

      const bytes = serializeRequest(payload);
      expect(Buffer.isBuffer(bytes)).toBe(true);
      const text = bytes.toString('utf8');
      const wire = JSON.parse(text) as { messages: Array<Record<string, unknown>> };

      expect(wire.messages).toHaveLength(3);
      const wireAssistant = wire.messages[1];
      expect(wireAssistant.tool_calls).toEqual(assistantBefore.tool_calls);
      if (withReasoning) {
        expect(wireAssistant.reasoning_details).toEqual(reasoningDetails);
      } else {
        // Never invented: the key itself must be absent, not null or [].
        expect(Object.prototype.hasOwnProperty.call(wireAssistant, 'reasoning_details')).toBe(false);
      }
      expect(wireAssistant).toEqual(assistantBefore);

      expect(wire.messages[2]).toEqual({ role: 'tool', tool_call_id: PROVIDER_CALL_ID, content: '{"sum":1}' });
      expect(text).not.toContain(RUNTIME_CALL_ID);

      // Both exported serializer names yield the same bytes for this turn.
      expect(serializeChatCompletionRequest(payload).equals(bytes)).toBe(true);
    });
  });
});
