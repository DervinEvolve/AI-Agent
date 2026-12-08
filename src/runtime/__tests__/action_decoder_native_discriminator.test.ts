import { describe, expect, it } from 'vitest';
import { ActionDecoder, decodeNativeEnvelope } from '../action_decoder';
import type { ToolSchemaLike } from '../runtime_context';

const echoSchema: ToolSchemaLike = {
  name: 'echo',
  inputSchema: {
    type: 'object',
    properties: { msg: { type: 'string' } },
    required: ['msg'],
    additionalProperties: false,
  },
};

const validNativeCall = {
  id: 'call_1',
  type: 'function',
  function: { name: 'echo', arguments: '{"msg":"hi"}' },
};

const validNativeCall2 = {
  id: 'call_2',
  type: 'function',
  function: { name: 'echo', arguments: '{"msg":"there"}' },
};

function legacyAction(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'tool_call',
    toolName: 'echo',
    arguments: { msg: 'hi' },
    ...overrides,
  };
}

describe('ActionDecoder native tool_calls discriminator', () => {
  const decoder = new ActionDecoder();

  it('decodes a valid legacy action with reasoning_details only as legacy', () => {
    const res = decoder.decode(
      legacyAction({
        reasoning_details: [{ type: 'reasoning', text: 'think' }],
      }),
      [echoSchema],
    );
    expect(res.kind).toBe('tool_call');
    if (res.kind === 'tool_call') {
      expect(res.toolName).toBe('echo');
      expect(res.arguments).toEqual({ msg: 'hi' });
      expect(res.providerToolCallId).toBeUndefined();
    }
  });

  it.each([undefined, null, []])('treats tool_calls=%j as no native action', (toolCalls) => {
    const res = decoder.decode(
      legacyAction({ tool_calls: toolCalls }),
      [echoSchema],
    );
    expect(res.kind).toBe('tool_call');
  });

  it('takes the ordinary legacy reject path for an invalid legacy action with only metadata', () => {
    const res = decoder.decode(
      { kind: 'tool_call', reasoning_details: [{ type: 'reasoning', text: 'think' }] },
      [echoSchema],
    );
    expect(res).toEqual({ kind: 'rejected', reason: 'missing_tool_name' });
  });

  it('rejects a legacy action combined with a non-array tool_calls', () => {
    const res = decoder.decode(
      legacyAction({ tool_calls: 'not-an-array' }),
      [echoSchema],
    );
    expect(res.kind).toBe('rejected');
  });

  it('rejects a legacy action combined with malformed native members', () => {
    const res = decoder.decode(
      legacyAction({
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'echo', arguments: 'not-json' } },
        ],
      }),
      [echoSchema],
    );
    expect(res.kind).toBe('rejected');
  });

  it('rejects a legacy action combined with a valid non-empty native tool_calls', () => {
    const res = decoder.decode(
      legacyAction({ tool_calls: [validNativeCall] }),
      [echoSchema],
    );
    expect(res.kind).toBe('rejected');
  });

  describe('decodeNativeEnvelope', () => {
    it('returns a tool_call for a valid single native call', () => {
      const res = decodeNativeEnvelope([validNativeCall], [echoSchema]);
      expect(res.kind).toBe('tool_call');
      if (res.kind === 'tool_call') {
        expect(res.toolName).toBe('echo');
        expect(res.arguments).toEqual({ msg: 'hi' });
        expect(res.providerToolCallId).toBe('call_1');
      }
    });

    it('rejects non-array input', () => {
      const res = decodeNativeEnvelope('not-an-array' as any, [echoSchema]);
      expect(res.kind).toBe('rejected');
    });

    it('rejects an empty array (should not be called by decoder, but safe)', () => {
      const res = decodeNativeEnvelope([], [echoSchema]);
      expect(res.kind).toBe('rejected');
    });

    it('rejects a call with missing id', () => {
      const res = decodeNativeEnvelope(
        [{ type: 'function', function: { name: 'echo', arguments: '{}' } }] as any,
        [echoSchema],
      );
      expect(res.kind).toBe('rejected');
    });

    it('rejects duplicate ids', () => {
      const res = decodeNativeEnvelope(
        [validNativeCall, { ...validNativeCall, function: { name: 'echo', arguments: '{"msg":"again"}' } }],
        [echoSchema],
      );
      expect(res.kind).toBe('rejected');
    });

    it('rejects a non-string id', () => {
      const res = decodeNativeEnvelope(
        [{ ...validNativeCall, id: 123 }] as any,
        [echoSchema],
      );
      expect(res.kind).toBe('rejected');
    });

    it('rejects a call with type not "function"', () => {
      const res = decodeNativeEnvelope(
        [{ ...validNativeCall, type: 'tool' }] as any,
        [echoSchema],
      );
      expect(res.kind).toBe('rejected');
    });

    it('rejects a call with function name not a string', () => {
      const res = decodeNativeEnvelope(
        [{ ...validNativeCall, function: { name: 42, arguments: '{}' } }] as any,
        [echoSchema],
      );
      expect(res.kind).toBe('rejected');
    });

    it('rejects a call with arguments not a string', () => {
      const res = decodeNativeEnvelope(
        [{ ...validNativeCall, function: { name: 'echo', arguments: { msg: 'hi' } } }] as any,
        [echoSchema],
      );
      expect(res.kind).toBe('rejected');
    });

    it('rejects a call with invalid JSON arguments', () => {
      const res = decodeNativeEnvelope(
        [{ ...validNativeCall, function: { name: 'echo', arguments: 'not-json' } }],
        [echoSchema],
      );
      expect(res.kind).toBe('rejected');
    });

    it('rejects more than one call when no batch dispatcher is available', () => {
      const res = decodeNativeEnvelope([validNativeCall, validNativeCall2], [echoSchema]);
      expect(res.kind).toBe('rejected');
    });

    it('accepts a native call with reasoning_details present', () => {
      const res = decodeNativeEnvelope(
        [{ ...validNativeCall, reasoning_details: [{ type: 'reasoning', text: 'think' }] }],
        [echoSchema],
      );
      expect(res.kind).toBe('tool_call');
      if (res.kind === 'tool_call') {
        expect(res.providerToolCallId).toBe('call_1');
      }
    });
  });
});
