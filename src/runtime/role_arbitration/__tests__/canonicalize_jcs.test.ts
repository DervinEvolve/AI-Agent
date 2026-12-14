import { describe, expect, it } from 'vitest';
import { canonicalizeJcs } from '../index';

describe('canonicalizeJcs (RFC 8785 canonical JSON used for refusal-set digests)', () => {
  it('serializes primitives', () => {
    expect(canonicalizeJcs(null)).toBe('null');
    expect(canonicalizeJcs(true)).toBe('true');
    expect(canonicalizeJcs(false)).toBe('false');
    expect(canonicalizeJcs('plain')).toBe('"plain"');
    expect(canonicalizeJcs(42)).toBe('42');
  });

  it('uses ECMAScript number formatting', () => {
    expect(canonicalizeJcs(1.0)).toBe('1');
    expect(canonicalizeJcs(-0)).toBe('0');
    expect(canonicalizeJcs(1.5)).toBe('1.5');
    expect(canonicalizeJcs(1e21)).toBe('1e+21');
    expect(canonicalizeJcs(100)).toBe('100');
  });

  it('rejects non-finite numbers, including nested ones', () => {
    expect(() => canonicalizeJcs(Number.NaN)).toThrow('jcs_non_finite_number');
    expect(() => canonicalizeJcs(Number.POSITIVE_INFINITY)).toThrow('jcs_non_finite_number');
    expect(() => canonicalizeJcs({ a: [1, { b: Number.NEGATIVE_INFINITY }] })).toThrow(
      'jcs_non_finite_number',
    );
  });

  it('rejects undefined object members instead of silently dropping them', () => {
    expect(() => canonicalizeJcs({ a: 1, b: undefined })).toThrow('jcs_undefined_member');
    expect(() => canonicalizeJcs([{ nested: { gone: undefined } }])).toThrow('jcs_undefined_member');
  });

  it('escapes strings and keys like JSON.stringify', () => {
    expect(canonicalizeJcs('a"b\n')).toBe('"a\\"b\\n"');
    expect(canonicalizeJcs({ 'k"ey': 'v' })).toBe('{"k\\"ey":"v"}');
  });

  it('serializes empty containers and preserves array order', () => {
    expect(canonicalizeJcs({})).toBe('{}');
    expect(canonicalizeJcs([])).toBe('[]');
    expect(canonicalizeJcs([3, 1, 2])).toBe('[3,1,2]');
    expect(canonicalizeJcs([[], {}, null])).toBe('[[],{},null]');
  });

  it('sorts object keys regardless of insertion order, recursively', () => {
    expect(canonicalizeJcs({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
    expect(canonicalizeJcs({ z: [{ y: 1, x: 2 }], a: null, '': true })).toBe(
      '{"":true,"a":null,"z":[{"x":2,"y":1}]}',
    );
  });

  it('produces identical output for semantically equal arguments built in different orders', () => {
    const first = { path: '/tmp/x', opts: { force: true, depth: 2 }, tags: ['a', 'b'] };
    const second = { tags: ['a', 'b'], opts: { depth: 2, force: true }, path: '/tmp/x' };
    expect(canonicalizeJcs(first)).toBe(canonicalizeJcs(second));
    expect(canonicalizeJcs(first)).toBe(
      '{"opts":{"depth":2,"force":true},"path":"/tmp/x","tags":["a","b"]}',
    );
  });

  it('distinguishes materially different arguments', () => {
    expect(canonicalizeJcs({ a: 1 })).not.toBe(canonicalizeJcs({ a: '1' }));
    expect(canonicalizeJcs({ a: [1, 2] })).not.toBe(canonicalizeJcs({ a: [2, 1] }));
    expect(canonicalizeJcs({ a: null })).not.toBe(canonicalizeJcs({}));
  });

  it('sorts integer-like keys as strings, not numerically', () => {
    // Object.entries yields "9" before "10"; string order puts "10" first.
    expect(canonicalizeJcs({ 10: 'a', 9: 'b' })).toBe('{"10":"a","9":"b"}');
  });

  it('orders keys by UTF-16 code units, not code points', () => {
    const emoji = '\u{1F600}'; // surrogate pair, first unit 0xD83D
    const high = '\uFB33'; // single unit 0xFB33, lower code point than the emoji
    const value = { [high]: 1, [emoji]: 2 };
    const expected = '{' + JSON.stringify(emoji) + ':2,' + JSON.stringify(high) + ':1}';
    expect(canonicalizeJcs(value)).toBe(expected);
  });

  it('round-trips through JSON.parse', () => {
    const value = { b: [1, 'two', null, { d: false, c: 3.25 }], a: { nested: 'x' } };
    expect(JSON.parse(canonicalizeJcs(value))).toEqual(value);
  });
});
