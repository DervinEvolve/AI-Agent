import { describe, it, expect } from 'vitest';
import { compareOutputs } from '../index';

const enc = (s: string) => new TextEncoder().encode(s);

describe('reference_oracle compareOutputs', () => {
  it('exact compares bytes and reports the first differing offset', () => {
    expect(compareOutputs(enc('abc\n'), enc('abc\n'), 'exact')).toMatchObject({
      equal: true,
      first_diff_offset: null,
    });
    expect(compareOutputs(enc('abc\n'), enc('abc'), 'exact')).toMatchObject({
      equal: false,
      first_diff_offset: 3,
    });
    expect(compareOutputs(enc('abd'), enc('abc'), 'exact').first_diff_offset).toBe(2);
  });

  it('trim_trailing_whitespace strips per-line and end-of-output whitespace only', () => {
    const r = compareOutputs(enc('a  \r\nb\t\n\n'), enc('a\nb'), 'trim_trailing_whitespace');
    expect(r.equal).toBe(true);
    expect(new TextDecoder().decode(r.candidate_normalized)).toBe('a\nb');

    // Leading whitespace and interior blank lines are significant.
    expect(compareOutputs(enc(' a'), enc('a'), 'trim_trailing_whitespace').equal).toBe(false);
    expect(compareOutputs(enc('a\n\nb'), enc('a\nb'), 'trim_trailing_whitespace').equal).toBe(false);
    // The same pair differs under exact.
    expect(compareOutputs(enc('a  \r\nb\t\n\n'), enc('a\nb'), 'exact').first_diff_offset).toBe(1);
  });

  it('offsets index the normalized captures, in bytes', () => {
    // Raw difference would be at byte 5; after normalization it is at byte 2.
    const r = compareOutputs(enc('a   \nX'), enc('a\nY'), 'trim_trailing_whitespace');
    expect(r.first_diff_offset).toBe(2);
    // Multi-byte: 'é' is two bytes.
    expect(compareOutputs(enc('é1'), enc('é2'), 'exact').first_diff_offset).toBe(2);
  });

  it('detects a difference in the tail of long outputs', () => {
    const a = enc('a'.repeat(5000) + 'x');
    const b = enc('a'.repeat(5000) + 'y');
    expect(compareOutputs(a, b, 'trim_trailing_whitespace')).toMatchObject({
      equal: false,
      first_diff_offset: 5000,
    });
  });

  it('compares invalid UTF-8 as bytes', () => {
    const a = Uint8Array.from([0xff, 0x41]);
    const b = Uint8Array.from([0xff, 0x42]);
    expect(compareOutputs(a, a, 'exact').equal).toBe(true);
    expect(compareOutputs(a, b, 'trim_trailing_whitespace').first_diff_offset).toBe(1);
    // 0xfe and 0xff both decode to U+FFFD but are different bytes.
    expect(compareOutputs(Uint8Array.from([0xfe]), Uint8Array.from([0xff]), 'exact').equal).toBe(false);
  });
});
