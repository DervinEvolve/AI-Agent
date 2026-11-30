export type AllowedAudioMimeType =
  | 'audio/wav'
  | 'audio/mpeg'
  | 'audio/ogg'
  | 'audio/flac';

export const DEFAULT_ALLOWED_AUDIO_MIME_TYPES: readonly AllowedAudioMimeType[] = [
  'audio/wav',
  'audio/mpeg',
  'audio/ogg',
  'audio/flac',
];

export const AUDIO_LIMITS = {
  defaultMaxAudioPerRun: 4,
  hardMaxAudioPerRun: 16,
  defaultMaxAudioBytes: 10 * 1024 * 1024,
  hardMaxAudioBytes: 25 * 1024 * 1024,
  defaultMaxTotalAudioBytesPerRun: 20 * 1024 * 1024,
  hardMaxTotalAudioBytesPerRun: 50 * 1024 * 1024,
  defaultMaxTranscriptBytes: 16 * 1024,
  hardMaxTranscriptBytes: 64 * 1024,
  defaultRequestTimeoutMs: 30_000,
  hardMaxRequestTimeoutMs: 120_000,
} as const;

export interface AudioInputPart {
  principal: string;
  audio_id: string;
  sha256: string;
  mime_type: string;
  byte_size: number;
  bytes: Uint8Array;
  language_hint?: string;
}

export interface AudioDisclosureRequest {
  origin: string;
  model: string;
  language_hint?: string;
  sha256: string;
  bytes: Uint8Array;
  purpose: 'audio_transcription';
}

export interface AudioDisclosureAuthorizer {
  authorize(request: AudioDisclosureRequest): Promise<boolean> | boolean;
}

export interface AudioTranscribeRequest {
  audio_id: string;
  sha256: string;
  mime_type: AllowedAudioMimeType;
  bytes: Uint8Array;
  model: string;
  language_hint?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

export type AudioTranscribeFailureCode =
  | 'audio_transcription_not_sent'
  | 'audio_transcription_failed'
  | 'audio_transcription_unknown';

export type AudioTranscribeResult =
  | { ok: true; text: string }
  | { ok: false; code: AudioTranscribeFailureCode; reason: string; retryable: boolean };

export interface AudioTranscriber {
  transcribe(request: AudioTranscribeRequest): Promise<AudioTranscribeResult>;
}

export interface AudioInputConfig {
  enabled: boolean;
  origin?: string;
  model?: string;
  response_format?: 'json';
  maxAudioPerRun?: number;
  maxAudioBytes?: number;
  maxTotalAudioBytesPerRun?: number;
  maxTranscriptBytes?: number;
  requestTimeoutMs?: number;
  allowedMimeTypes?: readonly AllowedAudioMimeType[];
  requireDisclosureAuth?: boolean;
  allowLoopbackHttp?: boolean;
  redactSecrets?: boolean;
  transcriber?: AudioTranscriber;
  authorizer?: AudioDisclosureAuthorizer;
}

export interface AudioExposureRecord {
  audio_id: string;
  sha256: string;
  mime_type: AllowedAudioMimeType;
  byte_size: number;
  provider_destination: string;
  model: string;
  transcript_sha256: string;
  transcript_bytes: number;
  char_count: number;
  truncated: boolean;
}

export interface AudioTranscriptCitation {
  shape: 'audio_transcript';
  audio_id: string;
  sha256: string;
  transcript_sha256: string;
  char_start: number;
  char_end: number;
}
