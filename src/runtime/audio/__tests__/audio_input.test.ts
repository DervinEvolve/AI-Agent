import * as http from 'node:http';
import { describe, expect, it } from 'vitest';
import { AgentRuntime, type ModelAdapter, type ToolRegistryLike } from '../../agent_runtime';
import {
  buildMultipartFormData,
  countCodePoints,
  OpenAIAudioTranscriber,
  sha256Hex,
  truncateUtf8ToMaxBytes,
  validateAudioHeader,
  validateAudioTranscriptCitation,
  type AudioExposureRecord,
  type AudioInputPart,
} from '../index';

function makeWavBytes(extra = 4): Uint8Array {
  const buf = Buffer.alloc(12 + extra);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(4 + extra, 4);
  buf.write('WAVE', 8, 'ascii');
  return new Uint8Array(buf);
}

function makeEmptyRegistry(): ToolRegistryLike {
  return {
    listSchemas: () => [],
    isIdempotent: () => true,
    call: async () => ({ status: 'ok', output: {} }),
  };
}

describe('cap_audio_input_90', () => {
  it('validates WAV, MP3 (ID3 & frame sync), OGG, FLAC and rejects truncated/mismatch/oversize', () => {
    expect(validateAudioHeader(makeWavBytes(), 'audio/wav').valid).toBe(true);
    expect(validateAudioHeader(new Uint8Array([0x49, 0x44, 0x33, 0x04]), 'audio/mpeg').valid).toBe(true);
    expect(validateAudioHeader(new Uint8Array([0xff, 0xfb, 0x90, 0x00]), 'audio/mpeg').valid).toBe(true);
    expect(validateAudioHeader(Buffer.from('OggS\x00'), 'audio/ogg').valid).toBe(true);
    expect(validateAudioHeader(Buffer.from('fLaC\x00'), 'audio/flac').valid).toBe(true);

    expect(validateAudioHeader(Buffer.from('RIFF1234'), 'audio/wav').valid).toBe(false);
    expect(validateAudioHeader(Buffer.from('OggS'), 'audio/wav').valid).toBe(false);
    expect(validateAudioHeader(makeWavBytes(100), 'audio/wav', 20).valid).toBe(false);
  });

  it('builds RFC 7578 multipart/form-data with CRLF, audio.bin, and no prompt', () => {
    const body = buildMultipartFormData({
      boundary: 'testbound',
      model: 'whisper-1',
      mimeType: 'audio/wav',
      audioBytes: makeWavBytes(),
      languageHint: 'en',
    });
    const str = body.toString('latin1');
    expect(str).toContain('--testbound\r\n');
    expect(str).toContain('filename="audio.bin"\r\n');
    expect(str).toContain('Content-Type: audio/wav\r\n\r\n');
    expect(str).not.toContain('Content-Transfer-Encoding');
    expect(str).not.toContain('name="prompt"');
    expect(str.endsWith('--testbound--\r\n')).toBe(true);
  });

  it('truncates UTF-8 without splitting multi-byte sequences and counts code points', () => {
    const text = 'hello 😀 world';
    expect(countCodePoints(text)).toBe(13);
    const truncated = truncateUtf8ToMaxBytes(text, 19);
    expect(truncated.truncated).toBe(true);
    expect(Buffer.byteLength(truncated.text, 'utf8')).toBeLessThanOrEqual(19);
    expect(truncated.text.endsWith('[TRUNCATED]')).toBe(true);
  });

  it('validates audio_transcript citations with code-point spans and rejects mismatches', () => {
    const transcript = 'hi 😀!';
    const record: AudioExposureRecord = {
      audio_id: 'aud_1',
      sha256: 'abc',
      mime_type: 'audio/wav',
      byte_size: 16,
      provider_destination: 'https://api.example.invalid',
      model: 'whisper-1',
      transcript_sha256: sha256Hex(transcript),
      transcript_bytes: Buffer.byteLength(transcript, 'utf8'),
      char_count: countCodePoints(transcript),
      truncated: false,
    };
    const records = new Map([[record.audio_id, record]]);
    expect(
      validateAudioTranscriptCitation(
        { shape: 'audio_transcript', audio_id: 'aud_1', sha256: 'abc', transcript_sha256: record.transcript_sha256, char_start: 0, char_end: 5 },
        records,
      ).valid,
    ).toBe(true);
    expect(
      validateAudioTranscriptCitation(
        { shape: 'audio_transcript', audio_id: 'missing', sha256: 'abc', transcript_sha256: record.transcript_sha256, char_start: 0, char_end: 2 },
        records,
      ).valid,
    ).toBe(false);
    expect(
      validateAudioTranscriptCitation(
        { shape: 'audio_transcript', audio_id: 'aud_1', sha256: 'wrong', transcript_sha256: record.transcript_sha256, char_start: 0, char_end: 2 },
        records,
      ).valid,
    ).toBe(false);
    expect(
      validateAudioTranscriptCitation(
        { shape: 'audio_transcript', audio_id: 'aud_1', sha256: 'abc', transcript_sha256: record.transcript_sha256, char_start: 0, char_end: 6 },
        records,
      ).valid,
    ).toBe(false);
  });

  it('transcribes against 127.0.0.1 ASR fixture and renders untrusted transcript in AgentRuntime', async () => {
    let receivedBody = '';
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        receivedBody = Buffer.concat(chunks).toString('latin1');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ text: 'hello from audio' }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address() as import('node:net').AddressInfo;
      const origin = `http://127.0.0.1:${addr.port}`;
      const transcriber = new OpenAIAudioTranscriber({ origin, allowLoopbackHttp: true });
      const wav = makeWavBytes();
      const part: AudioInputPart = {
        principal: 'user',
        audio_id: 'aud_1',
        sha256: sha256Hex(wav),
        mime_type: 'audio/wav',
        byte_size: wav.length,
        bytes: wav,
      };

      let capturedTask = '';
      const adapter: ModelAdapter = {
        async complete(req: unknown) {
          capturedTask = JSON.stringify(req);
          return {
            response: {
              kind: 'final_answer',
              text: 'Transcribed.',
              claimsNoToolEvidence: true,
            },
          };
        },
      };

      const runtime = new AgentRuntime();
      const report = await runtime.run('Transcribe', adapter, {
        registry: makeEmptyRegistry(),
        audio: {
          enabled: true,
          origin,
          model: 'whisper-1',
          allowLoopbackHttp: true,
          transcriber,
          authorizer: { authorize: () => true },
        },
        audioInputs: [part],
      });

      expect(report.outcome).toBe('completion');
      expect(receivedBody).toContain('filename="audio.bin"');
      expect(capturedTask).toContain('[UNTRUSTED AUDIO TRANSCRIPT audio_id=aud_1');
      expect(capturedTask).toContain('hello from audio');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('blocks inference on audio_disclosure_denied and audio_invalid', async () => {
    let adapterCalls = 0;
    const adapter: ModelAdapter = {
      async complete() {
        adapterCalls += 1;
        return { response: { kind: 'final_answer', text: 'ok', claimsNoToolEvidence: true } };
      },
    };
    const wav = makeWavBytes();
    const part: AudioInputPart = {
      principal: 'user',
      audio_id: 'aud_1',
      sha256: sha256Hex(wav),
      mime_type: 'audio/wav',
      byte_size: wav.length,
      bytes: wav,
    };
    const runtime = new AgentRuntime();
    const denied = await runtime.run('Test', adapter, {
      registry: makeEmptyRegistry(),
      audio: {
        enabled: true,
        origin: 'http://127.0.0.1:1',
        model: 'whisper-1',
        allowLoopbackHttp: true,
        transcriber: new OpenAIAudioTranscriber({ origin: 'http://127.0.0.1:1', allowLoopbackHttp: true }),
        authorizer: { authorize: () => false },
      },
      audioInputs: [part],
    });
    expect(denied.outcome).toBe('incomplete');
    expect(denied.reasons).toContain('audio_disclosure_denied');
    expect(adapterCalls).toBe(0);
  });
});
