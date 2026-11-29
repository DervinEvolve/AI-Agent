import { createHash } from 'node:crypto';

/** Runtime-owned destination; never use a model-supplied output filename. */
export function visualArtifactPath(callId: string): string {
  if (typeof callId !== 'string' || callId.length === 0) {
    throw new TypeError('A nonempty runtime call_id is required');
  }
  return `visuals/${createHash('sha256').update(callId, 'utf8').digest('hex')}.png`;
}

export interface VisualByteIdentity {
  sha256: string;
  size: number;
}

/** Compute from the bytes actually held by the publisher/export snapshot. */
export function visualByteIdentity(bytes: Uint8Array): VisualByteIdentity {
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    size: bytes.byteLength,
  };
}

/**
 * Byte association only: this grants neither export authorization nor evidence
 * eligibility. Each caller must independently enforce scope and principal checks.
 */
export function sameVisualBytes(
  generation: VisualByteIdentity,
  exported: VisualByteIdentity,
): boolean {
  const valid = (value: VisualByteIdentity): boolean =>
    typeof value.sha256 === 'string' && /^[a-f0-9]{64}$/.test(value.sha256) &&
    Number.isSafeInteger(value.size) && value.size > 0;
  return valid(generation) && valid(exported) &&
    generation.sha256 === exported.sha256 && generation.size === exported.size;
}
