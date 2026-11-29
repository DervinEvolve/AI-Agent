import { createHash } from 'node:crypto';

/**
 * RFC 8785 (JCS) canonical JSON for the A2A policy core.
 *
 * Object members are sorted by UTF-16 code units, numbers and strings use the
 * ECMAScript serialisation that RFC 8785 specifies. Values that JSON cannot
 * carry (undefined, non-finite numbers, lone surrogates, class instances) are
 * rejected instead of being silently altered.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new Error('a2a_canonical_non_finite_number');
      return JSON.stringify(value);
    case 'string':
      assertWellFormed(value);
      return JSON.stringify(value);
    case 'object':
      break;
    default:
      throw new Error('a2a_canonical_unsupported_type');
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new Error('a2a_canonical_unsupported_type');
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const members: string[] = [];
  for (const key of keys) {
    assertWellFormed(key);
    members.push(`${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  }
  return `{${members.join(',')}}`;
}

function assertWellFormed(text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) throw new Error('a2a_canonical_lone_surrogate');
      i += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw new Error('a2a_canonical_lone_surrogate');
    }
  }
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

/** sha256 (lowercase hex) of the RFC 8785 canonical form of a parsed agent card. */
export function canonicalCardDigest(card: unknown): string {
  return sha256Hex(canonicalJson(card));
}

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}
