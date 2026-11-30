import * as http from 'node:http';
import { describe, expect, it } from 'vitest';
import { AgentRuntime, type ModelAdapter, type ToolRegistryLike } from '../../agent_runtime';
import {
  AUDIO_LIMITS,
  countCodePoints,
  OpenAIAudioTranscriber,
  sha256Hex,
  TRUNCATION_MARKER,
  truncateUtf8ToMaxBytes,
  validateAudioConfig,
  validateAudioTranscriptCitation,
  type AudioExposureRecord,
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

describe('cap_audio_input_90 edge cases', () => {
  it('validateAudioConfig enforces required fields, HTTPS, and bounds', () => {
    const dummyTranscriber = {
      transcribe: async () => ({ ok: true as const, text: 'hi' }),
    };
    const dummyAuthorizer = {
      authorize: async () => true,
    };

    expect(() =>
      validateAudioConfig({
        enabled: true,
        requireDisclosureAuth: false,
        transcriber: dummyTranscriber,
        authorizer: dummyAuthorizer,
        origin: 'https://api.example.com',
        model: 'whisper-1',
      }),
    ).toThrow();

    expect(() =>
      validateAudioConfig({
        enabled: true,
        authorizer: dummyAuthorizer,
        origin: 'https://api.example.com',
        model: 'whisper-1',
      }),
    ).toThrow();

    expect(() =>
      validateAudioConfig({
        enabled: true,
        transcriber: dummyTranscriber,
        origin: 'https://api.example.com',
        model: 'whisper-1',
      }),
    ).toThrow();

    expect(() =>
      validateAudioConfig({
        enabled: true,
        transcriber: dummyTranscriber,
        authorizer: dummyAuthorizer,
        origin: 'http://api.example.com',
        model: 'whisper-1',
      }),
    ).toThrow();

    expect(() =>
      validateAudioConfig({
        enabled: true,
        transcriber: dummyTranscriber,
        authorizer: dummyAuthorizer,
        origin: 'https://api.example.com',
        model: 'whisper-1',
        maxAudioPerRun: AUDIO_LIMITS.hardMaxAudioPerRun + 1,
      }),
    ).toThrow();

    const resolved = validateAudioConfig({
      enabled: true,
      transcriber: dummyTranscriber,
      authorizer: dummyAuthorizer,
      origin: 'https://api.example.com',
      model: 'whisper-1',
    });
    expect(resolved.maxAudioPerRun).toBe(AUDIO_LIMITS.defaultMaxAudioPerRun);
    expect(resolved.response_format).toBe('json');
  });

  it('truncateUtf8ToMaxBytes preserves multi-byte code points and appends marker', () => {
    const text = 'a😀b😀c';
    expect(countCodePoints(text)).toBe(5);

    const noTrunc = truncateUtf8ToMaxBytes(text, 64);
    expect(noTrunc.truncated).toBe(false);
    expect(noTrunc.text).toBe(text);

    const maxBytes = Buffer.byteLength(TRUNCATION_MARKER, 'utf8') + 5;
    const trunc = truncateUtf8ToMaxBytes(text, maxBytes);
    expect(trunc.truncated).toBe(true);
    expect(trunc.text.endsWith(TRUNCATION_MARKER)).toBe(true);
    expect(trunc.text.startsWith('a😀')).toBe(true);
    expect(trunc.byteLength).toBeLessThanOrEqual(maxBytes);
  });

  it('validateAudioTranscriptCitation validates code-point bounds and hashes', () => {
    const transcript = 'hi 😀';
    const record: AudioExposureRecord = {
      audio_id: 'aud_1',
      sha256: 'abc123',
      mime_type: 'audio/wav',
      byte_size: 16,
      provider_destination: 'https://api.example.com',
      model: 'whisper-1',
      transcript_sha256: sha256Hex(transcript),
      transcript_bytes: Buffer.byteLength(transcript, 'utf8'),
      char_count: countCodePoints(transcript),
      truncated: false,
    };
    const records = new Map<string, AudioExposureRecord>([[record.audio_id, record]]);

    expect(
      validateAudioTranscriptCitation(
        {
          audio_id: 'aud_1',
          sha256: 'abc123',
          transcript_sha256: record.transcript_sha256,
          char_start: 0,
          char_end: 4,
        },
        records,
      ),
    ).toBe(true);

    expect(
      validateAudioTranscriptCitation(
        {
          audio_id: 'aud_missing',
          sha256: 'abc123',
          transcript_sha256: record.transcript_sha256,
          char_start: 0,
          char_end: 2,
        },
        records,
      ),
    ).toBe(false);

    expect(
      validateAudioTranscriptCitation(
        {
          audio_id: 'aud_1',
          sha256: 'wrong',
          transcript_sha256: record.transcript_sha256,
          char_start: 0,
          char_end: 2,
        },
        records,
      ),
    ).toBe(false);

    expect(
      validateAudioTranscriptCitation(
        {
          audio_id: 'aud_1',
          sha256: 'abc123',
          transcript_sha256: record.transcript_sha256,
          char_start: 0,
          char_end: 5,
        },
        records,
      ),
    ).toBe(false);
  });

  it('OpenAIAudioTranscriber handles pre-aborted signal, redirects, and empty text', async () => {
    expect(() => new OpenAIAudioTranscriber({ origin: 'http://example.com' })).toThrow();

    let mode: 'redirect' | 'empty' = 'redirect';
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (mode === 'redirect') {
          res.writeHead(302, { Location: 'https://other.example.com' });
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ text: '' }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('bad address');
      const transcriber = new OpenAIAudioTranscriber({
        origin: `http://127.0.0.1:${addr.port}`,
        allowLoopbackHttp: true,
      });

      const wav = makeWavBytes();
      const ac = new AbortController();
      ac.abort();
      const aborted = await transcriber.transcribe({
        audio_id: 'aud_1',
        sha256: sha256Hex(wav),
        mime_type: 'audio/wav',
        bytes: wav,
        model: 'whisper-1',
        timeoutMs: 5000,
        signal: ac.signal,
      });
      expect(aborted.ok).toBe(false);
      if (!aborted.ok) {
        expect(aborted.code).toBe('audio_transcription_not_sent');
      }

      mode = 'redirect';
      const redir = await transcriber.transcribe({
        audio_id: 'aud_1',
        sha256: sha256Hex(wav),
        mime_type: 'audio/wav',
        bytes: wav,
        model: 'whisper-1',
        timeoutMs: 5000,
      });
      expect(redir.ok).toBe(false);

      mode = 'empty';
      const empty = await transcriber.transcribe({
        audio_id: 'aud_1',
        sha256: sha256Hex(wav),
        mime_type: 'audio/wav',
        bytes: wav,
        model: 'whisper-1',
        timeoutMs: 5000,
      });
      expect(empty).toEqual({ ok: true, text: '' });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('AgentRuntime with audio.enabled=false completes normally', async () => {
    const adapter: ModelAdapter = {
      complete: async () => ({
        response: {
          type: 'final_answer',
          answer: 'done',
          citations: [],
        },
      }),
    };

    const runtime = new AgentRuntime(adapter, {
      registry: makeEmptyRegistry(),
      audio: { enabled: false },
    });

    const report = await runtime.run('hello');
    expect(report.outcome).toBe('completion');
    expect(report.answer).toBe('done');
  });
});
