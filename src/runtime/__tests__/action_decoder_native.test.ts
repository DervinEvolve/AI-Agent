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

describe('ActionDecoder native tool_calls discriminator', () => {
  const decoder = new ActionDecoder();

  it('decodes a valid legacy action with reasoning_details only as legacy', () => {
    const res = decoder.decode(
      {
        kind: 'tool_call',
        toolName: 'echo',
        arguments: { msg: 'hi' },
        reasoning_details: [{ type: 'reasoning', text: 'think' }],
      },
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
      {
        kind: 'tool_call',
        toolName: 'echo',
        arguments: { msg: 'hi' },
        tool_calls: toolCalls,
      },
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

  it('rejects a legacy action combined with a non-array tool_calls value', () => {
    const res = decoder.decode(
      {
        kind: 'tool_call',
        toolName: 'echo',
        arguments: { msg: 'hi' },
        tool_calls: 'not-an-array',
      },
      [echoSchema],
    );
    expect(res).toEqual({ kind: 'rejected', reason: 'native_legacy_conflict' });
  });

  it('rejects a legacy action combined with malformed native members', () => {
    const res = decoder.decode(
      {
        kind: 'tool_call',
        toolName: 'echo',
        arguments: { msg: 'hi' },
        tool_calls: [{ id: 'a' }],
      },
      [echoSchema],
    );
    expect(res).toEqual({ kind: 'rejected', reason: 'native_legacy_conflict' });
  });

  it('rejects a legacy action combined with a valid non-empty native tool_calls', () => {
    const res = decoder.decode(
      {
        kind: 'tool_call',
        toolName: 'echo',
        arguments: { msg: 'hi' },
        tool_calls: [validNativeCall],
      },
      [echoSchema],
    );
    expect(res).toEqual({ kind: 'rejected', reason: 'native_legacy_conflict' });
  });

  it('decodes a valid single native tool call with reasoning_details', () => {
    const res = decoder.decode(
      {
        tool_calls: [validNativeCall],
        reasoning_details: [{ type: 'reasoning', text: 'think' }],
      },
      [echoSchema],
    );
    expect(res).toMatchObject({
      kind: 'tool_call',
      toolName: 'echo',
      arguments: { msg: 'hi' },
      providerToolCallId: 'call_1',
    });
  });

  it('rejects malformed native arguments', () => {
    const res = decoder.decode(
      {
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'echo', arguments: 'not json' },
          },
        ],
      },
      [echoSchema],
    );
    expect(res).toEqual({ kind: 'rejected', reason: 'invalid_native_arguments' });
  });

  it('rejects duplicate native tool-call ids', () => {
    const res = decodeNativeEnvelope(
      {
        tool_calls: [
          { ...validNativeCall, id: 'dup' },
          { ...validNativeCall2, id: 'dup' },
        ],
      },
      [echoSchema],
      2,
    );
    expect(res).toEqual({ kind: 'rejected', reason: 'invalid_native_tool_calls' });
  });

  it('rejects empty native tool-call ids', () => {
    const res = decoder.decode(
      {
        tool_calls: [
          {
            id: '',
            type: 'function',
            function: { name: 'echo', arguments: '{}' },
          },
        ],
      },
      [echoSchema],
    );
    expect(res).toEqual({ kind: 'rejected', reason: 'invalid_native_tool_calls' });
  });

  it('rejects over-limit native call arrays', () => {
    const res = decoder.decode(
      { tool_calls: [validNativeCall, validNativeCall2] },
      [echoSchema],
    );
    expect(res).toEqual({ kind: 'rejected', reason: 'tool_call_limit_exceeded:2' });
  });

  it('rejects multi-call envelopes even when the limit allows them (no batch dispatcher)', () => {
    const res = decodeNativeEnvelope(
      { tool_calls: [validNativeCall, validNativeCall2] },
      [echoSchema],
      2,
    );
    expect(res).toEqual({ kind: 'rejected', reason: 'multi_tool_calls_not_supported' });
  });

  it('does not treat reasoning_details as a competing action', () => {
    const res = decoder.decode(
      {
        kind: 'final_answer',
        text: 'done',
        reasoning_details: [{ type: 'reasoning', text: 'think' }],
      },
      [echoSchema],
    );
    expect(res.kind).toBe('final_answer');
  });
});
