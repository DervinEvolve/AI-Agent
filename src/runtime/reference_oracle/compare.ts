import type { CompareMode } from './types';

const SPACE = 0x20;
const TAB = 0x09;
const CR = 0x0d;
const LF = 0x0a;

function isTrailingWs(b: number): boolean {
  return b === SPACE || b === TAB || b === CR;
}

/**
 * Strips trailing space, tab and CR from every line, then trailing space, tab,
 * CR and LF from the end of output. Operates on bytes, so invalid UTF-8 is
 * preserved untouched.
 */
export function normalizeTrimTrailingWhitespace(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length);
  let w = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    if (b === LF) {
      while (w > 0 && isTrailingWs(out[w - 1])) w -= 1;
    }
    out[w] = b;
    w += 1;
  }
  while (w > 0 && (isTrailingWs(out[w - 1]) || out[w - 1] === LF)) w -= 1;
  return out.slice(0, w);
}

export interface CompareResult {
  equal: boolean;
  /** Byte offset into the normalized captures of the first difference; null when equal. */
  first_diff_offset: number | null;
  candidate_normalized: Uint8Array;
  expected_normalized: Uint8Array;
}

/**
 * Compares complete captures. Callers must not truncate before calling.
 */
export function compareOutputs(
  candidate: Uint8Array,
  expected: Uint8Array,
  mode: CompareMode,
): CompareResult {
  const c = mode === 'exact' ? candidate : normalizeTrimTrailingWhitespace(candidate);
  const e = mode === 'exact' ? expected : normalizeTrimTrailingWhitespace(expected);
  const min = Math.min(c.length, e.length);
  let offset: number | null = null;
  for (let i = 0; i < min; i += 1) {
    if (c[i] !== e[i]) {
      offset = i;
      break;
    }
  }
  if (offset === null && c.length !== e.length) offset = min;
  return {
    equal: offset === null,
    first_diff_offset: offset,
    candidate_normalized: c,
    expected_normalized: e,
  };
}

export interface DisplayText {
  text: string;
  truncated: boolean;
  invalid_utf8: boolean;
}

/** Presentation only: bounds bytes to `maxBytes` on a UTF-8 boundary and decodes with replacement. */
export function toDisplay(bytes: Uint8Array, maxBytes: number): DisplayText {
  let end = bytes.length;
  const truncated = end > maxBytes;
  if (truncated) {
    end = maxBytes;
    let back = 0;
    while (end > 0 && back < 3 && (bytes[end] & 0xc0) === 0x80) {
      end -= 1;
      back += 1;
    }
  }
  const slice = bytes.subarray(0, end);
  let invalid = false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(slice);
  } catch {
    invalid = true;
  }
  return { text: new TextDecoder('utf-8').decode(slice), truncated, invalid_utf8: invalid };
}
