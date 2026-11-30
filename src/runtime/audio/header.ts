import { AUDIO_LIMITS, DEFAULT_ALLOWED_AUDIO_MIME_TYPES, type AllowedAudioMimeType } from './types';

export type AudioHeaderValidationResult =
  | { valid: true; mime_type: AllowedAudioMimeType }
  | { valid: false; reason: 'audio_invalid'; detail: string };

function hasAscii(bytes: Uint8Array, offset: number, text: string): boolean {
  if (bytes.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function isValidMpegFrameSync(bytes: Uint8Array): boolean {
  if (bytes.length < 2) return false;
  if (bytes[0] !== 0xff || (bytes[1] & 0xe0) !== 0xe0) return false;
  const versionBits = (bytes[1] >> 3) & 0x03;
  const layerBits = (bytes[1] >> 1) & 0x03;
  // version 01 is reserved; layer 00 is reserved
  return versionBits !== 0x01 && layerBits !== 0x00;
}

export function validateAudioHeader(
  bytes: Uint8Array,
  mimeType: string,
  maxBytes: number = AUDIO_LIMITS.defaultMaxAudioBytes,
  allowedMimeTypes: readonly AllowedAudioMimeType[] = DEFAULT_ALLOWED_AUDIO_MIME_TYPES,
): AudioHeaderValidationResult {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    return { valid: false, reason: 'audio_invalid', detail: 'empty_or_invalid_buffer' };
  }
  if (bytes.length > maxBytes) {
    return { valid: false, reason: 'audio_invalid', detail: 'payload_exceeds_max_bytes' };
  }
  if (!allowedMimeTypes.includes(mimeType as AllowedAudioMimeType)) {
    return { valid: false, reason: 'audio_invalid', detail: 'disallowed_mime_type' };
  }

  const mime = mimeType as AllowedAudioMimeType;
  switch (mime) {
    case 'audio/wav': {
      if (bytes.length < 12) {
        return { valid: false, reason: 'audio_invalid', detail: 'truncated_wav_header' };
      }
      if (!hasAscii(bytes, 0, 'RIFF') || !hasAscii(bytes, 8, 'WAVE')) {
        return { valid: false, reason: 'audio_invalid', detail: 'wav_magic_mismatch' };
      }
      return { valid: true, mime_type: mime };
    }
    case 'audio/mpeg': {
      const isId3 = bytes.length >= 3 && hasAscii(bytes, 0, 'ID3');
      const isSync = isValidMpegFrameSync(bytes);
      if (!isId3 && !isSync) {
        return { valid: false, reason: 'audio_invalid', detail: 'mpeg_magic_mismatch' };
      }
      return { valid: true, mime_type: mime };
    }
    case 'audio/ogg': {
      if (bytes.length < 4 || !hasAscii(bytes, 0, 'OggS')) {
        return { valid: false, reason: 'audio_invalid', detail: 'ogg_magic_mismatch' };
      }
      return { valid: true, mime_type: mime };
    }
    case 'audio/flac': {
      if (bytes.length < 4 || !hasAscii(bytes, 0, 'fLaC')) {
        return { valid: false, reason: 'audio_invalid', detail: 'flac_magic_mismatch' };
      }
      return { valid: true, mime_type: mime };
    }
  }
}
