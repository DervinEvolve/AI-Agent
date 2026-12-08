import { describe, it, expect } from 'vitest';
import { ActionDecoder } from '../action_decoder';
import {
  validateProviderContinuationComposition,
  buildExecutionToolMessage,
} from '../provider_transcript';
import type { ToolSchemaLike } from '../runtime_context';

const schemas: ToolSchemaLike[] = [
  {
    name: 'add',
    inputSchema: {
      type: 'object',
      properties: { a: { type: 'number' }, b: { type: 'number' } },
      required: ['a', 'b'],
      additionalProperties: false,
    },
  },
];

describe('ActionDecoder.decodeNativeEnvelope composition & edge cases', () => {
  const decoder = new ActionDecoder();

  it('rejects multi-call envelopes when batchDispatcherEnabled is false', () => {
    const res = decoder.decodeNativeEnvelope(
      {
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'add', arguments: '{"a":1,"b":2}' } },
          { id: 'c2', type: 'function', function: { name: 'add', arguments: '{"a":3,"b":4}' } },
        ],
      },
      schemas,
      { batchDispatcherEnabled: false, maxToolCalls: 2 },
    );
    expect(res.kind).toBe('rejected');
  });

  it('accepts multi-call envelopes when batchDispatcherEnabled is true within maxToolCalls', () => {
    const res = decoder.decodeNativeEnvelope(
      {
        content: 'running batch',
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'add', arguments: '{"a":1,"b":2}' } },
          { id: 'c2', type: 'function', function: { name: 'add', arguments: '{"a":3,"b":4}' } },
        ],
      },
      schemas,
      { batchDispatcherEnabled: true, maxToolCalls: 2 },
    );
    expect(res.kind).toBe('native_tool_calls');
    if (res.kind !== 'native_tool_calls') return;
    expect(res.content).toBe('running batch');
    expect(res.calls).toHaveLength(2);
    expect(res.calls[0].providerToolCallId).toBe('c1');
    expect(res.calls[1].providerToolCallId).toBe('c2');
    expect(res.calls[0].validForDispatch).toBe(true);
    expect(res.calls[1].validForDispatch).toBe(true);
  });

  it('marks schema-invalid and unregistered tool calls as validForDispatch=false', () => {
    const res = decoder.decodeNativeEnvelope(
      {
        tool_calls: [
          { id: 'bad_schema', type: 'function', function: { name: 'add', arguments: '{"a":"x","b":2}' } },
          { id: 'unknown_tool', type: 'function', function: { name: 'nope', arguments: '{}' } },
        ],
      },
      schemas,
      { batchDispatcherEnabled: true, maxToolCalls: 2 },
    );
    expect(res.kind).toBe('native_tool_calls');
    if (res.kind !== 'native_tool_calls') return;
    expect(res.calls[0].validForDispatch).toBe(false);
    expect(res.calls[1].validForDispatch).toBe(false);
  });

  it('preserves legacy action when accompanied only by reasoning_details', () => {
    const res = decoder.decodeNativeEnvelope(
      {
        content: JSON.stringify({ action: 'final_answer', text: 'done', claimsNoToolEvidence: true }),
        reasoning_details: [{ type: 'thinking', signature: 'sig-1' }],
      },
      schemas,
    );
    expect(res.kind).toBe('legacy');
    if (res.kind !== 'legacy') return;
    expect(res.action.kind).toBe('final_answer');
    expect(res.reasoning_details).toEqual([{ type: 'thinking', signature: 'sig-1' }]);
  });
});

describe('validateProviderContinuationComposition', () => {
  it('rejects unsupported composition modes and allows enforced exclusion', () => {
    expect(validateProviderContinuationComposition({ routingOrFailover: true })).toEqual({
      ok: false,
      reason: 'unsupported_composition:routing_or_failover',
    });
    expect(validateProviderContinuationComposition({ durableRun: true })).toEqual({
      ok: false,
      reason: 'unsupported_composition:durable_run',
    });
    expect(validateProviderContinuationComposition({ interactiveSession: true })).toEqual({
      ok: false,
      reason: 'unsupported_composition:interactive_session',
    });
    expect(validateProviderContinuationComposition({ semanticCompaction: true })).toEqual({
      ok: false,
      reason: 'unsupported_composition:reasoning_details_exclusion_not_enforced',
    });
    expect(
      validateProviderContinuationComposition({
        semanticCompaction: true,
        reasoningDetailsExclusionEnforced: true,
      }),
    ).toEqual({ ok: true });
    expect(validateProviderContinuationComposition({})).toEqual({ ok: true });
  });
});

describe('buildExecutionToolMessage', () => {
  it('pairs provider tool_call_id with string output', () => {
    expect(buildExecutionToolMessage('prov_42', 'ok')).toEqual({
      role: 'tool',
      tool_call_id: 'prov_42',
      content: 'ok',
    });
  });
});
