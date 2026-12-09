import { describe, it, expect } from 'vitest';
import { ActionDecoder, type DecodedAction } from '../action_decoder';
import { serializeChatCompletionRequest, serializeRequest } from '../request_serializer';

type ActionDecoderKind = DecodedAction['kind'];
const VALID_DECODER_KINDS: readonly ActionDecoderKind[] = [
  'rejected',
  'tool_call',
  'final_answer',
  'plan_revision',
] as const;

describe('cap_provider_transcript_106 repair matrix and serializer exports', () => {
  it('verifies request serializer exports are defined and functions', () => {
    expect(typeof serializeChatCompletionRequest).toBe('function');
    expect(typeof serializeRequest).toBe('function');
  });

  it('guarantees byte-identical serialization without mutation or wrapper drift', () => {
    const payload = {
      model: 'thinkingmachines/inkling-2-small',
      messages: [
        { role: 'system', content: 'You are an agent.' },
        { role: 'user', content: 'Execute task 106.' },
      ],
      temperature: 0,
      stream: false,
    };
    const bufferA = serializeChatCompletionRequest(payload);
    const bufferB = serializeRequest(payload);
    const expected = Buffer.from(JSON.stringify(payload), 'utf8');

    expect(Buffer.compare(bufferA, expected)).toBe(0);
    expect(Buffer.compare(bufferB, expected)).toBe(0);
    expect(bufferA.toString('utf8')).toBe(JSON.stringify(payload));
  });

  it('evaluates ActionDecoder against test matrix cases and emits per-case kind/reason diagnostics', () => {
    const decoder = new ActionDecoder();
    expect(typeof decoder.decode).toBe('function');

    const testMatrix: Array<{
      name: string;
      input: unknown;
      tools?: Array<{ name: string; parameters?: Record<string, unknown> }>;
      expectedKind: ActionDecoderKind;
      expectedReasonPattern?: RegExp | string;
    }> = [
      {
        name: 'malformed_null',
        input: null,
        expectedKind: 'rejected',
        expectedReasonPattern: 'malformed_response',
      },
      {
        name: 'malformed_array',
        input: [1, 2, 3],
        expectedKind: 'rejected',
        expectedReasonPattern: 'malformed_response',
      },
      {
        name: 'unknown_kind',
        input: { kind: 'unexpected_kind_value' },
        expectedKind: 'rejected',
        expectedReasonPattern: 'unknown_action_kind',
      },
      {
        name: 'multi_action_conflict',
        input: { kind: 'tool_call', toolName: 'test', text: 'ambiguous' },
        expectedKind: 'rejected',
        expectedReasonPattern: 'multi_action_not_allowed',
      },
      {
        name: 'valid_final_answer',
        input: { kind: 'final_answer', text: 'Task completed successfully.' },
        expectedKind: 'final_answer',
      },
      {
        name: 'valid_plan_revision',
        input: { kind: 'plan_revision', plan: '1. Step one\n2. Step two' },
        expectedKind: 'plan_revision',
      },
      {
        name: 'tool_call_valid',
        input: {
          kind: 'tool_call',
          toolName: 'calculator',
          arguments: { a: 10, b: 20 },
        },
        tools: [{ name: 'calculator' }],
        expectedKind: 'tool_call',
      },
      {
        name: 'tool_call_unknown_tool',
        input: {
          kind: 'tool_call',
          toolName: 'missing_tool',
          arguments: {},
        },
        tools: [{ name: 'calculator' }],
        expectedKind: 'rejected',
        expectedReasonPattern: /unknown_tool/,
      },
    ];

    for (const testCase of testMatrix) {
      const result = decoder.decode(testCase.input, testCase.tools ?? []);

      // Diagnostic failure message containing per-case kind and reason
      const diagnosticMessage = `Matrix case "${testCase.name}" yielded kind="${result.kind}"${
        result.kind === 'rejected' ? ` reason="${result.reason}"` : ''
      }, expected kind="${testCase.expectedKind}"`;

      expect(VALID_DECODER_KINDS).toContain(result.kind);
      expect(result.kind, diagnosticMessage).toBe(testCase.expectedKind);

      if (testCase.expectedReasonPattern && result.kind === 'rejected') {
        if (typeof testCase.expectedReasonPattern === 'string') {
          expect(result.reason, diagnosticMessage).toBe(testCase.expectedReasonPattern);
        } else {
          expect(result.reason, diagnosticMessage).toMatch(testCase.expectedReasonPattern);
        }
      }
    }
  });
});
