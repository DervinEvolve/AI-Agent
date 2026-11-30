import * as crypto from 'node:crypto';
import type { AllowedAudioMimeType } from './types';

export interface MultipartBuildInput {
  boundary: string;
  model: string;
  mimeType: AllowedAudioMimeType;
  audioBytes: Uint8Array;
  languageHint?: string;
}

export function buildMultipartFormData(input: MultipartBuildInput): Buffer {
  const chunks: Buffer[] = [];
  const pushText = (s: string): void => {
    chunks.push(Buffer.from(s, 'utf8'));
  };

  const addField = (name: string, value: string): void => {
    pushText(`--${input.boundary}\r\n`);
    pushText(`Content-Disposition: form-data; name="${name}"\r\n\r\n`);
    pushText(`${value}\r\n`);
  };

  addField('model', input.model);
  addField('response_format', 'json');
  if (input.languageHint !== undefined && input.languageHint.length > 0) {
    addField('language', input.languageHint);
  }

  pushText(`--${input.boundary}\r\n`);
  pushText('Content-Disposition: form-data; name="file"; filename="audio.bin"\r\n');
  pushText(`Content-Type: ${input.mimeType}\r\n\r\n`);
  chunks.push(Buffer.from(input.audioBytes.buffer, input.audioBytes.byteOffset, input.audioBytes.byteLength));
  pushText('\r\n');
  pushText(`--${input.boundary}--\r\n`);

  return Buffer.concat(chunks);
}

export const TRUNCATION_MARKER = '\n[TRUNCATED]';

export function countCodePoints(text: string): number {
  return Array.from(text).length;
}

export function truncateUtf8ToMaxBytes(
  text: string,
  maxBytes: number,
): { text: string; truncated: boolean; byteLength: number } {
  const rawBuf = Buffer.from(text, 'utf8');
  if (rawBuf.length <= maxBytes) {
    return { text, truncated: false, byteLength: rawBuf.length };
  }

  const markerBuf = Buffer.from(TRUNCATION_MARKER, 'utf8');
  const budget = Math.max(0, maxBytes - markerBuf.length);

  let out = '';
  let usedBytes = 0;
  for (const cp of Array.from(text)) {
    const cpBytes = Buffer.byteLength(cp, 'utf8');
    if (usedBytes + cpBytes > budget) break;
    out += cp;
    usedBytes += cpBytes;
  }

  const finalText = maxBytes >= markerBuf.length ? `${out}${TRUNCATION_MARKER}` : out;
  const finalBytes = Buffer.byteLength(finalText, 'utf8');
  return { text: finalText, truncated: true, byteLength: finalBytes };
}

export function sha256Hex(data: string | Uint8Array): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}
