import { describe, expect, it } from 'vitest';
import { evaluateProviderTranscriptProbe } from '../cap_provider_transcript_106';

describe('cap_provider_transcript_106 probe matrix', () => {
  const contractDecoder = (input: unknown) => {
    const obj = (input && typeof input === 'object' ? input : {}) as any;
    const toolCalls = obj.tool_calls;
    const reasoningDetails = obj.reasoning_details;

    const isAbsent =
      toolCalls === undefined ||
      toolCalls === null ||
      (Array.isArray(toolCalls) && toolCalls.length === 0);

    if (isAbsent) {
      return { kind: 'legacy', dispatches: [], reasoning_details: reasoningDetails };
    }

    if (!Array.isArray(toolCalls)) {
      return { kind: 'rejected', dispatches: [] };
    }

    for (const call of toolCalls) {
      if (
        !call ||
        typeof call !== 'object' ||
        call.type !== 'function' ||
        typeof call.name !== 'string'
      ) {
        return { kind: 'rejected', dispatches: [] };
      }

      const args = call.arguments ?? call.args ?? '{}';
      if (typeof args !== 'string') {
        return { kind: 'rejected', dispatches: [] };
      }

      try {
        JSON.parse(args);
      } catch {
        return { kind: 'rejected', dispatches: [] };
      }
    }

    return {
      kind: 'native',
      dispatches: toolCalls,
      tool_calls: toolCalls,
      reasoning_details: reasoningDetails,
    };
  };

  const identitySerializer = (message: unknown) => message;

  it('passes the full matrix for a decoder and serializer that follow the pinned contract', () => {
    const result = evaluateProviderTranscriptProbe(contractDecoder, identitySerializer);
    expect(result.outcome).toBe('pass');
    expect(result.failures).toEqual([]);
  });

  it('reports fail when a bare native call decodes as legacy', () => {
    const wrongDecoder = () => ({ kind: 'legacy', dispatches: [] });
    const result = evaluateProviderTranscriptProbe(wrongDecoder, identitySerializer);
    expect(result.outcome).toBe('fail');
    expect(result.failures.length).toBeGreaterThan(0);
  });
});
