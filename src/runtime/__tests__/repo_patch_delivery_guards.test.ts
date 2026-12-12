import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RepoPatchArgvError, isErrnoLike, isOid } from '../repo_patch_delivery.js';

describe('isErrnoLike (TS2339 repair type guard)', () => {
  it('accepts a plain Error without a code', () => {
    expect(isErrnoLike(new Error('boom'))).toBe(true);
  });

  it('accepts an Error with a string code and narrows so .code is readable', () => {
    const e: unknown = Object.assign(new Error('missing'), { code: 'ENOENT' });
    expect(isErrnoLike(e)).toBe(true);
    let seen: string | undefined;
    if (isErrnoLike(e)) seen = e.code;
    expect(seen).toBe('ENOENT');
  });

  it('rejects an Error whose code is not a string', () => {
    expect(isErrnoLike(Object.assign(new Error('odd'), { code: 5 }))).toBe(false);
    expect(isErrnoLike(Object.assign(new Error('odd'), { code: null }))).toBe(false);
    expect(isErrnoLike(Object.assign(new Error('odd'), { code: { a: 1 } }))).toBe(false);
  });

  it('rejects values that are not Error instances', () => {
    expect(isErrnoLike('ENOENT')).toBe(false);
    expect(isErrnoLike(null)).toBe(false);
    expect(isErrnoLike(undefined)).toBe(false);
    expect(isErrnoLike(42)).toBe(false);
    expect(isErrnoLike({ code: 'ENOENT', message: 'looks like one' })).toBe(false);
  });

  it('recognises a real fs errno error', () => {
    const missing = join(tmpdir(), `repo-patch-guard-missing-${process.pid}-${Date.now()}`, 'nope.txt');
    let caught: unknown;
    try {
      readFileSync(missing);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeDefined();
    expect(isErrnoLike(caught)).toBe(true);
    let code: string | undefined;
    if (isErrnoLike(caught)) code = caught.code;
    expect(code).toBe('ENOENT');
  });

  it('accepts RepoPatchArgvError, which carries a string code', () => {
    expect(isErrnoLike(new RepoPatchArgvError('invalid_oid', 'bad oid'))).toBe(true);
  });
});

describe('isOid', () => {
  it('accepts full lowercase sha1 and sha256 hex ids', () => {
    expect(isOid('a'.repeat(40))).toBe(true);
    expect(isOid('0123456789abcdef0123456789abcdef01234567')).toBe(true);
    expect(isOid('f'.repeat(64))).toBe(true);
  });

  it('rejects wrong lengths, including abbreviated ids', () => {
    expect(isOid('')).toBe(false);
    expect(isOid('abc1234')).toBe(false);
    expect(isOid('a'.repeat(39))).toBe(false);
    expect(isOid('a'.repeat(41))).toBe(false);
    expect(isOid('a'.repeat(63))).toBe(false);
    expect(isOid('a'.repeat(65))).toBe(false);
  });

  it('rejects uppercase, non-hex and whitespace-padded values', () => {
    expect(isOid('A'.repeat(40))).toBe(false);
    expect(isOid('g'.repeat(40))).toBe(false);
    expect(isOid(`${'a'.repeat(40)}\n`)).toBe(false);
    expect(isOid(` ${'a'.repeat(40)}`)).toBe(false);
    expect(isOid(`${'a'.repeat(40)} ${'b'.repeat(40)}`)).toBe(false);
  });

  it('rejects refs and option-shaped strings', () => {
    expect(isOid('HEAD')).toBe(false);
    expect(isOid('refs/heads/main')).toBe(false);
    expect(isOid('--output=/tmp/x')).toBe(false);
    expect(isOid(`-${'a'.repeat(39)}`)).toBe(false);
  });

  it('rejects non-string values', () => {
    expect(isOid(undefined)).toBe(false);
    expect(isOid(null)).toBe(false);
    expect(isOid(1234)).toBe(false);
    expect(isOid(['a'.repeat(40)])).toBe(false);
  });
});

describe('RepoPatchArgvError', () => {
  it('is an Error carrying its name, code and message', () => {
    const e = new RepoPatchArgvError('invalid_log_request', 'nope');
    expect(e).toBeInstanceOf(Error);
    expect(e).toBeInstanceOf(RepoPatchArgvError);
    expect(e.name).toBe('RepoPatchArgvError');
    expect(e.code).toBe('invalid_log_request');
    expect(e.message).toBe('nope');
  });
});
