import { describe, it, expect } from 'vitest';
import { ActionDecoder } from '../action_decoder';
import {
  ProviderTranscriptManager,
  buildExecutionToolMessage,
  buildNonexecutionToolMessage,
  validateProviderContinuationComposition,
  redactReasoningDetails,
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

describe('ActionDecoder.decodeNativeEnvelope', () => {
  const decoder = new ActionDecoder();

  it('decodes a valid native tool_call with opaque reasoning_details', () => {
    const res = decoder.decodeNativeEnvelope(
      {
        content: null,
        tool_calls: [
          {
            id: 'prov_1',
            type: 'function',
            function: { name: 'add', arguments: '{"a":1,"b":2}' },
          },
        ],
        reasoning_details: [{ type: 'thinking', signature: 'opaque-sig' }],
      },
      schemas,
    );
    expect(res.kind).toBe('native_tool_calls');
    if (res.kind !== 'native_tool_calls') return;
    expect(res.calls).toHaveLength(1);
    expect(res.calls[0].validForDispatch).toBe(true);
    expect(res.calls[0].arguments).toEqual({ a: 1, b: 2 });
    expect(res.reasoning_details).toEqual([{ type: 'thinking', signature: 'opaque-sig' }]);
  });

  it('rejects malformed arguments, duplicate/empty ids, over-limit arrays, and competing envelopes', () => {
    expect(
      decoder.decodeNativeEnvelope(
        { tool_calls: [{ id: '', type: 'function', function: { name: 'add', arguments: '{}' } }] },
        schemas,
      ),
    ).toEqual({ kind: 'rejected', reason: 'empty_tool_call_id' });

    expect(
      decoder.decodeNativeEnvelope(
        {
          tool_calls: [
            { id: 'dup', type: 'function', function: { name: 'add', arguments: '{"a":1,"b":2}' } },
            { id: 'dup', type: 'function', function: { name: 'add', arguments: '{"a":1,"b":2}' } },
          ],
        },
        schemas,
        { batchDispatcherEnabled: true, maxToolCalls: 2 },
      ),
    ).toEqual({ kind: 'rejected', reason: 'duplicate_tool_call_id' });

    expect(
      decoder.decodeNativeEnvelope(
        { tool_calls: [{ id: 'p1', type: 'function', function: { name: 'add', arguments: '{bad' } }] },
        schemas,
      ),
    ).toEqual({ kind: 'rejected', reason: 'malformed_arguments_json' });

    expect(
      decoder.decodeNativeEnvelope(
        {
          tool_calls: [
            { id: 'p1', type: 'function', function: { name: 'add', arguments: '{"a":1,"b":2}' } },
            { id: 'p2', type: 'function', function: { name: 'add', arguments: '{"a":3,"b":4}' } },
          ],
        },
        schemas,
      ),
    ).toEqual({ kind: 'rejected', reason: 'multi_action_not_allowed' });

    expect(
      decoder.decodeNativeEnvelope(
        {
          kind: 'final_answer',
          text: 'hi',
          tool_calls: [{ id: 'p1', type: 'function', function: { name: 'add', arguments: '{"a":1,"b":2}' } }],
        },
        schemas,
      ),
    ).toEqual({ kind: 'rejected', reason: 'competing_action_envelopes' });
  });

  it('allows valid legacy action accompanied only by reasoning_details', () => {
    const res = decoder.decodeNativeEnvelope(
      {
        kind: 'final_answer',
        text: 'done',
        reasoning_details: { opaque: true },
      },
      schemas,
    );
    expect(res.kind).toBe('legacy');
    if (res.kind !== 'legacy') return;
    expect(res.action).toEqual({ kind: 'final_answer', text: 'done', citations: undefined, claimsNoToolEvidence: false, plan: undefined });
    expect(res.reasoning_details).toEqual({ opaque: true });
  });

  it('marks unregistered or schema-invalid calls as non-dispatchable for nonexecution pairing', () => {
    const res = decoder.decodeNativeEnvelope(
      {
        tool_calls: [
          { id: 'p1', type: 'function', function: { name: 'missing_tool', arguments: '{}' } },
        ],
      },
      schemas,
    );
    expect(res.kind).toBe('native_tool_calls');
    if (res.kind !== 'native_tool_calls') return;
    expect(res.calls[0].validForDispatch).toBe(false);
    expect(res.calls[0].validationError).toBe('unknown_tool:missing_tool');
  });
});

describe('ProviderTranscriptManager', () => {
  const identity = { adapterDestination: 'https://lab.example/v1', model: 'google/gemini-3.8-flash' };

  it('preserves tool_calls and reasoning_details verbatim and pairs tool messages in order', () => {
    const mgr = new ProviderTranscriptManager('run-1', identity);
    const g = mgr.beginAssistantTurn(
      'g1',
      1,
      {
        content: null,
        tool_calls: [{ id: 'prov_1', type: 'function', function: { name: 'add', arguments: '{"a": 1, "b": 2}' } }],
        reasoning_details: [{ sig: 'abc' }],
      },
      identity,
    );
    mgr.appendToolMessage(g.id, buildExecutionToolMessage('prov_1', { sum: 3 }));

    const rendered = mgr.renderForRequest([{ role: 'user', content: 'add 1 and 2' }], {
      hardLimitBytes: 8192,
    });
    expect(rendered.ok).toBe(true);
    if (!rendered.ok) return;
    expect(rendered.messages[1]).toEqual({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'prov_1', type: 'function', function: { name: 'add', arguments: '{"a": 1, "b": 2}' } }],
      reasoning_details: [{ sig: 'abc' }],
    });
    expect(rendered.messages[2]).toEqual({
      role: 'tool',
      tool_call_id: 'prov_1',
      content: '{"sum":3}',
    });
  });

  it('builds runtime-authored nonexecution pairing and redacts reasoning_details from telemetry', () => {
    const msg = buildNonexecutionToolMessage('prov_x', 'unknown_tool:foo', false);
    expect(msg.role).toBe('tool');
    expect(msg.tool_call_id).toBe('prov_x');
    expect(JSON.parse(msg.content)).toEqual({
      ok: false,
      executed: false,
      started: false,
      reason: 'unknown_tool:foo',
    });

    const redacted = redactReasoningDetails({
      role: 'assistant',
      tool_calls: [{ id: '1' }],
      reasoning_details: { secret: 'opaque' },
    });
    expect(redacted).toEqual({ role: 'assistant', tool_calls: [{ id: '1' }] });
  });

  it('enforces composition policy and context limit without stripping reasoning_details', () => {
    expect(validateProviderContinuationComposition({ routingOrFailover: true }).ok).toBe(false);
    expect(validateProviderContinuationComposition({ durableRun: true }).ok).toBe(false);
    expect(validateProviderContinuationComposition({ interactiveSession: true }).ok).toBe(false);
    expect(
      validateProviderContinuationComposition({
        semanticCompaction: true,
        reasoningDetailsExclusionEnforced: true,
      }).ok,
    ).toBe(true);

    const mgr = new ProviderTranscriptManager('run-2', identity);
    const g = mgr.beginAssistantTurn(
      'g1',
      1,
      {
        content: null,
        tool_calls: [{ id: 'prov_1', type: 'function', function: { name: 'add', arguments: '{"a":1,"b":2}' } }],
        reasoning_details: { blob: 'x'.repeat(500) },
      },
      identity,
    );
    mgr.appendToolMessage(g.id, buildExecutionToolMessage('prov_1', '3'));
    const rendered = mgr.renderForRequest([{ role: 'user', content: 'hi' }], { hardLimitBytes: 200 });
    expect(rendered.ok).toBe(false);
    if (rendered.ok) return;
    expect(rendered.reason).toBe('context_limit_exceeded');
  });
});
