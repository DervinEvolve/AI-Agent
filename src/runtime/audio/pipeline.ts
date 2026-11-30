import { redactOutboundString } from '../../capabilities/secret_redactor';
import { validateAudioHeader } from './header';
import { countCodePoints, sha256Hex, truncateUtf8ToMaxBytes } from './multipart';
import {
  AUDIO_LIMITS,
  DEFAULT_ALLOWED_AUDIO_MIME_TYPES,
  type AllowedAudioMimeType,
  type AudioExposureRecord,
  type AudioInputConfig,
  type AudioInputPart,
  type AudioTranscriptCitation,
} from './types';

export interface ResolvedAudioConfig {
  origin: string;
  model: string;
  response_format: 'json';
  maxAudioPerRun: number;
  maxAudioBytes: number;
  maxTotalAudioBytesPerRun: number;
  maxTranscriptBytes: number;
  requestTimeoutMs: number;
  allowedMimeTypes: readonly AllowedAudioMimeType[];
  redactSecrets: boolean;
}

export function validateAudioConfig(config: AudioInputConfig): ResolvedAudioConfig {
  if (config.requireDisclosureAuth === false) {
    throw new Error('AUDIO_DISCLOSURE_AUTH_REQUIRED');
  }
  if (!config.transcriber) {
    throw new Error('AUDIO_TRANSCRIBER_REQUIRED');
  }
  if (!config.authorizer) {
    throw new Error('AUDIO_AUTHORIZER_REQUIRED');
  }
  if (!config.origin) {
    throw new Error('AUDIO_ORIGIN_REQUIRED');
  }
  const url = new URL(config.origin);
  const isLoopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  if (url.protocol !== 'https:' && !(config.allowLoopbackHttp && url.protocol === 'http:' && isLoopback)) {
    throw new Error('AUDIO_ORIGIN_HTTPS_REQUIRED');
  }
  if (!config.model || config.model.trim().length === 0) {
    throw new Error('AUDIO_MODEL_REQUIRED');
  }
  if (config.response_format !== undefined && config.response_format !== 'json') {
    throw new Error('AUDIO_RESPONSE_FORMAT_MUST_BE_JSON');
  }

  const clamp = (val: number | undefined, def: number, max: number): number => {
    if (val === undefined) return def;
    if (!Number.isFinite(val) || val < 1 || val > max) {
      throw new Error('AUDIO_CONFIG_OUT_OF_BOUNDS');
    }
    return Math.floor(val);
  };

  return {
    origin: config.origin,
    model: config.model,
    response_format: 'json',
    maxAudioPerRun: clamp(config.maxAudioPerRun, AUDIO_LIMITS.defaultMaxAudioPerRun, AUDIO_LIMITS.hardMaxAudioPerRun),
    maxAudioBytes: clamp(config.maxAudioBytes, AUDIO_LIMITS.defaultMaxAudioBytes, AUDIO_LIMITS.hardMaxAudioBytes),
    maxTotalAudioBytesPerRun: clamp(
      config.maxTotalAudioBytesPerRun,
      AUDIO_LIMITS.defaultMaxTotalAudioBytesPerRun,
      AUDIO_LIMITS.hardMaxTotalAudioBytesPerRun,
    ),
    maxTranscriptBytes: clamp(
      config.maxTranscriptBytes,
      AUDIO_LIMITS.defaultMaxTranscriptBytes,
      AUDIO_LIMITS.hardMaxTranscriptBytes,
    ),
    requestTimeoutMs: clamp(
      config.requestTimeoutMs,
      AUDIO_LIMITS.defaultRequestTimeoutMs,
      AUDIO_LIMITS.hardMaxRequestTimeoutMs,
    ),
    allowedMimeTypes: config.allowedMimeTypes ?? DEFAULT_ALLOWED_AUDIO_MIME_TYPES,
    redactSecrets: config.redactSecrets ?? true,
  };
}

export function renderUntrustedAudioTranscript(
  record: AudioExposureRecord,
  transcriptText: string,
): string {
  return `[UNTRUSTED AUDIO TRANSCRIPT audio_id=${record.audio_id} sha256=${record.sha256}]\n${transcriptText}\n[/UNTRUSTED AUDIO TRANSCRIPT]`;
}

export function validateAudioTranscriptCitation(
  citation: AudioTranscriptCitation,
  records: ReadonlyMap<string, AudioExposureRecord>,
): { valid: boolean; reason?: string } {
  const record = records.get(citation.audio_id);
  if (!record) {
    return { valid: false, reason: 'audio_not_attached' };
  }
  if (citation.sha256 !== record.sha256) {
    return { valid: false, reason: 'audio_sha256_mismatch' };
  }
  if (citation.transcript_sha256 !== record.transcript_sha256) {
    return { valid: false, reason: 'transcript_sha256_mismatch' };
  }
  if (
    !Number.isInteger(citation.char_start) ||
    !Number.isInteger(citation.char_end) ||
    citation.char_start < 0 ||
    citation.char_end < citation.char_start ||
    citation.char_end > record.char_count
  ) {
    return { valid: false, reason: 'audio_citation_offset_out_of_range' };
  }
  return { valid: true };
}

export type PrepareAudioResult =
  | {
      ok: true;
      records: Map<string, AudioExposureRecord>;
      renderedTranscripts: string[];
    }
  | {
      ok: false;
      reason: string;
      cancelled?: boolean;
    };

export async function prepareAudioInputs(
  config: AudioInputConfig,
  parts: readonly AudioInputPart[],
  signal?: AbortSignal,
): Promise<PrepareAudioResult> {
  const resolved = validateAudioConfig(config);
  if (parts.length > resolved.maxAudioPerRun) {
    return { ok: false, reason: 'audio_invalid' };
  }

  let totalBytes = 0;
  const records = new Map<string, AudioExposureRecord>();
  const renderedTranscripts: string[] = [];

  for (const part of parts) {
    totalBytes += part.bytes.length;
    if (totalBytes > resolved.maxTotalAudioBytesPerRun) {
      return { ok: false, reason: 'audio_invalid' };
    }

    const headerCheck = validateAudioHeader(
      part.bytes,
      part.mime_type,
      resolved.maxAudioBytes,
      resolved.allowedMimeTypes,
    );
    if (!headerCheck.valid) {
      return { ok: false, reason: headerCheck.reason };
    }

    let authorized = false;
    try {
      authorized = await config.authorizer!.authorize({
        origin: resolved.origin,
        model: resolved.model,
        language_hint: part.language_hint,
        sha256: part.sha256,
        bytes: part.bytes,
        purpose: 'audio_transcription',
      });
    } catch {
      authorized = false;
    }
    if (!authorized) {
      return { ok: false, reason: 'audio_disclosure_denied' };
    }

    let result = await config.transcriber!.transcribe({
      audio_id: part.audio_id,
      sha256: part.sha256,
      mime_type: headerCheck.mime_type,
      bytes: part.bytes,
      model: resolved.model,
      language_hint: part.language_hint,
      timeoutMs: resolved.requestTimeoutMs,
      signal,
    });

    if (!result.ok && result.code === 'audio_transcription_not_sent' && result.retryable && !signal?.aborted) {
      result = await config.transcriber!.transcribe({
        audio_id: part.audio_id,
        sha256: part.sha256,
        mime_type: headerCheck.mime_type,
        bytes: part.bytes,
        model: resolved.model,
        language_hint: part.language_hint,
        timeoutMs: resolved.requestTimeoutMs,
        signal,
      });
    }

    if (!result.ok) {
      return {
        ok: false,
        reason: result.code,
        cancelled: signal?.aborted === true,
      };
    }

    const scrubbed = resolved.redactSecrets ? redactOutboundString(result.text) : result.text;
    const bounded = truncateUtf8ToMaxBytes(scrubbed, resolved.maxTranscriptBytes);
    const record: AudioExposureRecord = {
      audio_id: part.audio_id,
      sha256: part.sha256,
      mime_type: headerCheck.mime_type,
      byte_size: part.byte_size,
      provider_destination: resolved.origin,
      model: resolved.model,
      transcript_sha256: sha256Hex(bounded.text),
      transcript_bytes: bounded.byteLength,
      char_count: countCodePoints(bounded.text),
      truncated: bounded.truncated,
    };
    records.set(part.audio_id, record);
    renderedTranscripts.push(renderUntrustedAudioTranscript(record, bounded.text));
  }

  return { ok: true, records, renderedTranscripts };
}
