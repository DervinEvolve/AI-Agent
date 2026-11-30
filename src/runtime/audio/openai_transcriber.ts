import * as crypto from 'node:crypto';
import * as http from 'node:http';
import * as https from 'node:https';
import { buildMultipartFormData } from './multipart';
import type { AudioTranscribeRequest, AudioTranscribeResult, AudioTranscriber } from './types';

export interface OpenAIAudioTranscriberConfig {
  origin: string;
  apiKey?: string;
  allowLoopbackHttp?: boolean;
  path?: string;
}

export class OpenAIAudioTranscriber implements AudioTranscriber {
  private readonly originUrl: URL;
  private readonly apiKey?: string;
  private readonly path: string;

  constructor(config: OpenAIAudioTranscriberConfig) {
    const url = new URL(config.origin);
    const isLoopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
    if (url.protocol !== 'https:' && !(config.allowLoopbackHttp && url.protocol === 'http:' && isLoopback)) {
      throw new Error('AUDIO_ORIGIN_HTTPS_REQUIRED');
    }
    this.originUrl = url;
    this.apiKey = config.apiKey;
    this.path = config.path ?? '/v1/audio/transcriptions';
  }

  async transcribe(request: AudioTranscribeRequest): Promise<AudioTranscribeResult> {
    if (request.signal?.aborted) {
      return {
        ok: false,
        code: 'audio_transcription_not_sent',
        reason: 'aborted_before_write',
        retryable: false,
      };
    }

    const boundary = `----aiagent${crypto.randomBytes(12).toString('hex')}`;
    const body = buildMultipartFormData({
      boundary,
      model: request.model,
      mimeType: request.mime_type,
      audioBytes: request.bytes,
      languageHint: request.language_hint,
    });

    const target = new URL(this.path, this.originUrl);
    const transport = target.protocol === 'https:' ? https : http;

    return new Promise<AudioTranscribeResult>((resolve) => {
      let bytesWritten = false;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (result: AudioTranscribeResult): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        request.signal?.removeEventListener('abort', onAbort);
        resolve(result);
      };

      const headers: Record<string, string | number> = {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': body.length,
      };
      if (this.apiKey) {
        headers.Authorization = `Bearer ${this.apiKey}`;
      }

      const req = transport.request(
        target,
        {
          method: 'POST',
          headers,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400) {
            res.resume();
            finish({
              ok: false,
              code: 'audio_transcription_failed',
              reason: 'redirect_refused',
              retryable: false,
            });
            return;
          }

          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            if (status !== 200) {
              finish({
                ok: false,
                code: 'audio_transcription_failed',
                reason: `http_status_${status}`,
                retryable: false,
              });
              return;
            }
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { text?: unknown };
              if (typeof parsed.text !== 'string') {
                finish({
                  ok: false,
                  code: 'audio_transcription_failed',
                  reason: 'missing_text_field',
                  retryable: false,
                });
                return;
              }
              finish({ ok: true, text: parsed.text });
            } catch {
              finish({
                ok: false,
                code: 'audio_transcription_failed',
                reason: 'invalid_json_response',
                retryable: false,
              });
            }
          });
          res.on('error', () => {
            finish({
              ok: false,
              code: 'audio_transcription_unknown',
              reason: 'response_stream_error',
              retryable: false,
            });
          });
        },
      );

      const onAbort = (): void => {
        req.destroy();
        finish({
          ok: false,
          code: bytesWritten ? 'audio_transcription_unknown' : 'audio_transcription_not_sent',
          reason: 'aborted',
          retryable: false,
        });
      };

      if (request.signal) {
        request.signal.addEventListener('abort', onAbort, { once: true });
      }

      timer = setTimeout(() => {
        req.destroy();
        finish({
          ok: false,
          code: bytesWritten ? 'audio_transcription_unknown' : 'audio_transcription_not_sent',
          reason: 'request_timeout',
          retryable: !bytesWritten,
        });
      }, request.timeoutMs);

      req.on('error', () => {
        finish({
          ok: false,
          code: bytesWritten ? 'audio_transcription_unknown' : 'audio_transcription_not_sent',
          reason: bytesWritten ? 'post_write_socket_error' : 'pre_write_socket_error',
          retryable: !bytesWritten,
        });
      });

      req.on('socket', (socket) => {
        socket.on('connect', () => {
          bytesWritten = true;
          req.write(body);
          req.end();
        });
      });

      // Fallback if socket is already connected (e.g. keep-alive)
      if (req.socket && !req.socket.connecting && !bytesWritten) {
        bytesWritten = true;
        req.write(body);
        req.end();
      }
    });
  }
}
