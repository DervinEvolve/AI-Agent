import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import {
  canonicalCardDigest,
  canonicalJson,
  isTerminalA2AState,
  sha256Hex,
  type A2ATaskState,
} from '../index';

describe('canonicalJson (RFC 8785 style canonical form)', () => {
  it('serialises primitives', () => {
    expect(canonicalJson(null)).toBe('null');
    expect(canonicalJson(true)).toBe('true');
    expect(canonicalJson(false)).toBe('false');
    expect(canonicalJson(1.0)).toBe('1');
    expect(canonicalJson(-0)).toBe('0');
    expect(canonicalJson(1e21)).toBe('1e+21');
    expect(canonicalJson(0.5)).toBe('0.5');
    expect(canonicalJson('a"b\n')).toBe('"a\\"b\\n"');
  });

  it('sorts object members and removes whitespace, recursively', () => {
    const value = { b: 1, a: { z: [3, { y: null, x: 'q' }], c: true } };
    expect(canonicalJson(value)).toBe('{"a":{"c":true,"z":[3,{"x":"q","y":null}]},"b":1}');
  });

  it('is independent of insertion order but preserves array order', () => {
    const left = { one: 1, two: [1, 2, 3], three: { a: 'x', b: 'y' } };
    const right = { three: { b: 'y', a: 'x' }, two: [1, 2, 3], one: 1 };
    expect(canonicalJson(left)).toBe(canonicalJson(right));
    expect(canonicalJson([1, 2, 3])).toBe('[1,2,3]');
    expect(canonicalJson([3, 2, 1])).toBe('[3,2,1]');
    expect(canonicalJson({ two: [3, 2, 1] })).not.toBe(canonicalJson({ two: [1, 2, 3] }));
  });

  it('sorts keys by UTF-16 code units, not code points', () => {
    const emoji = '\u{1F600}'; // first code unit 0xD83D
    const bmpHigh = '\uffff'; // code unit 0xFFFF, lower code point than the emoji
    const out = canonicalJson({ [bmpHigh]: 1, [emoji]: 2, a: 3 });
    expect(out).toBe(`{"a":3,${JSON.stringify(emoji)}:2,${JSON.stringify(bmpHigh)}:1}`);
  });

  it('handles empty containers and null-prototype objects', () => {
    expect(canonicalJson({})).toBe('{}');
    expect(canonicalJson([])).toBe('[]');
    const bare = Object.create(null) as Record<string, unknown>;
    bare.b = 2;
    bare.a = 1;
    expect(canonicalJson(bare)).toBe('{"a":1,"b":2}');
  });

  it('round-trips through JSON.parse to an equal value', () => {
    const value = { k: [1, 'two', { three: 3.25, four: null }], j: false, pair: '\u{1F600}' };
    expect(JSON.parse(canonicalJson(value))).toEqual(value);
  });

  it('rejects non-finite numbers', () => {
    expect(() => canonicalJson(NaN)).toThrow('a2a_canonical_non_finite_number');
    expect(() => canonicalJson({ a: [Infinity] })).toThrow('a2a_canonical_non_finite_number');
    expect(() => canonicalJson(-Infinity)).toThrow('a2a_canonical_non_finite_number');
  });

  it('rejects values JSON cannot carry instead of dropping them', () => {
    expect(() => canonicalJson(undefined)).toThrow('a2a_canonical_unsupported_type');
    expect(() => canonicalJson({ a: undefined })).toThrow('a2a_canonical_unsupported_type');
    expect(() => canonicalJson([1, undefined])).toThrow('a2a_canonical_unsupported_type');
    expect(() => canonicalJson(() => 1)).toThrow('a2a_canonical_unsupported_type');
    expect(() => canonicalJson(10n)).toThrow('a2a_canonical_unsupported_type');
    expect(() => canonicalJson(Symbol('s'))).toThrow('a2a_canonical_unsupported_type');
  });

  it('rejects class instances, including nested ones', () => {
    class Thing {
      x = 1;
    }
    expect(() => canonicalJson(new Thing())).toThrow('a2a_canonical_unsupported_type');
    expect(() => canonicalJson({ when: new Date(0) })).toThrow('a2a_canonical_unsupported_type');
    expect(() => canonicalJson([new Map()])).toThrow('a2a_canonical_unsupported_type');
  });

  it('rejects lone surrogates in strings and keys but accepts valid pairs', () => {
    expect(() => canonicalJson('a\ud83d')).toThrow('a2a_canonical_lone_surrogate');
    expect(() => canonicalJson('\ud83dx')).toThrow('a2a_canonical_lone_surrogate');
    expect(() => canonicalJson('\udc00')).toThrow('a2a_canonical_lone_surrogate');
    expect(() => canonicalJson({ ['k\ude00']: 1 })).toThrow('a2a_canonical_lone_surrogate');
    expect(() => canonicalJson({ v: ['\ud800'] })).toThrow('a2a_canonical_lone_surrogate');
    expect(canonicalJson('\ud83d\ude00')).toBe(JSON.stringify('\u{1F600}'));
  });
});

describe('sha256Hex', () => {
  it('matches the known SHA-256 vector for "abc"', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('hashes strings as UTF-8 and agrees with byte input', () => {
    const text = 'h\u00e9llo \u{1F600}';
    const expected = createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
    expect(sha256Hex(text)).toBe(expected);
    expect(sha256Hex(new Uint8Array(Buffer.from(text, 'utf8')))).toBe(expected);
  });
});

describe('canonicalCardDigest', () => {
  const card = {
    name: 'Peer',
    endpoints: [{ url: 'https://agent.example/rpc', binding: 'jsonrpc' }],
    auth: ['none'],
  };

  it('is a lowercase hex sha256 that ignores member order', () => {
    const reordered = {
      auth: ['none'],
      endpoints: [{ binding: 'jsonrpc', url: 'https://agent.example/rpc' }],
      name: 'Peer',
    };
    const digest = canonicalCardDigest(card);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(canonicalCardDigest(reordered)).toBe(digest);
    expect(canonicalCardDigest(JSON.parse(JSON.stringify(card, null, 2)))).toBe(digest);
  });

  it('changes when any card content changes', () => {
    const digest = canonicalCardDigest(card);
    expect(canonicalCardDigest({ ...card, name: 'Peer2' })).not.toBe(digest);
    expect(
      canonicalCardDigest({
        ...card,
        endpoints: [{ url: 'https://agent.example:8443/rpc', binding: 'jsonrpc' }],
      }),
    ).not.toBe(digest);
    expect(canonicalCardDigest({ ...card, extra: null })).not.toBe(digest);
  });
});

describe('isTerminalA2AState', () => {
  it('treats only completed, failed, canceled and rejected as terminal', () => {
    const terminal: A2ATaskState[] = ['completed', 'failed', 'canceled', 'rejected'];
    const open: A2ATaskState[] = ['submitted', 'working', 'input_required', 'auth_required', 'unknown'];
    for (const state of terminal) expect(isTerminalA2AState(state)).toBe(true);
    for (const state of open) expect(isTerminalA2AState(state)).toBe(false);
  });
});
