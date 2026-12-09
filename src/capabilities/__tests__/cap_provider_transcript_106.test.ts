import { describe, expect, it } from 'vitest';
import {
  DECODER_KIND_VOCABULARY,
  evaluateProviderTranscriptProbe,
} from '../cap_provider_transcript_106';

describe('cap_provider_transcript_106 decoder kind contract', () => {
  it('pins the kind vocabulary to rejected | legacy | native', () => {
    expect(DECODER_KIND_VOCABULARY).toEqual(['rejected', 'legacy', 'native']);
  });

  it('probe gate passes against the main decoder and request serializer', async () => {
    const actionDecoder: any = await import('../../runtime/action_decoder');
    const decode = actionDecoder.decodeNativeEnvelope;
    expect(typeof decode).toBe('function');

    const transport: any = await import('../../runtime/live_model_transport');
    const serialize =
      transport.serializeRequest ??
      transport.serializeChatRequest ??
      transport.serializeAssistantMessage ??
      transport.serializeNativeEnvelope ??
      transport.serialize;
    expect(typeof serialize).toBe('function');

    const result = evaluateProviderTranscriptProbe(decode, serialize);
    expect(result.outcome).toBe('pass');
    expect(result.failures).toEqual([]);
  });
});
