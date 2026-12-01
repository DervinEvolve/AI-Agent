import { describe, it, expect } from 'vitest';
import {
  ORACLE_LIMITS,
  ORACLE_REQUIRED_RUNTIME_SEAMS,
  compareOutputs,
  normalizeTrimTrailingWhitespace,
  referenceOracleMountStatus,
} from '../index';

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const arr = (b: Uint8Array) => Array.from(b);
const noop = () => undefined;

describe('reference_oracle normalizeTrimTrailingWhitespace', () => {
  it('strips trailing space, tab and CR before each LF and at end of output', () => {
    expect(dec(normalizeTrimTrailingWhitespace(enc('a \t\r\nb')))).toBe('a\nb');
    expect(dec(normalizeTrimTrailingWhitespace(enc('a b\n')))).toBe('a b');
    expect(dec(normalizeTrimTrailingWhitespace(enc('x\n\n\n \t')))).toBe('x');
  });

  it('reduces whitespace-only output to empty', () => {
    expect(normalizeTrimTrailingWhitespace(enc('  \n\t\n')).length).toBe(0);
    expect(normalizeTrimTrailingWhitespace(new Uint8Array(0)).length).toBe(0);
  });

  it('keeps leading blank lines, interior blank lines, leading whitespace and mid-line CR', () => {
    expect(dec(normalizeTrimTrailingWhitespace(enc('\n\na')))).toBe('\n\na');
    expect(dec(normalizeTrimTrailingWhitespace(enc('a\n  \nb')))).toBe('a\n\nb');
    expect(dec(normalizeTrimTrailingWhitespace(enc('  a\n')))).toBe('  a');
    expect(dec(normalizeTrimTrailingWhitespace(enc('a\rb\n')))).toBe('a\rb');
  });

  it('operates on bytes, leaving invalid UTF-8 untouched', () => {
    const input = new Uint8Array([0xff, 0xfe, 0x20, 0x0a]);
    expect(arr(normalizeTrimTrailingWhitespace(input))).toEqual([0xff, 0xfe]);
  });

  it('does not mutate its input and is idempotent', () => {
    const input = enc('a  \nb\t\n');
    const copy = arr(input);
    const once = normalizeTrimTrailingWhitespace(input);
    expect(arr(input)).toEqual(copy);
    expect(once).not.toBe(input);
    expect(arr(normalizeTrimTrailingWhitespace(once))).toEqual(arr(once));
    expect(dec(once)).toBe('a\nb');
  });
});

describe('reference_oracle compareOutputs on raw bytes', () => {
  it('compares invalid UTF-8 as bytes with byte offsets', () => {
    const a = new Uint8Array([0xff, 0x41]);
    const b = new Uint8Array([0xff, 0x42]);
    const r = compareOutputs(a, b, 'exact');
    expect(r.equal).toBe(false);
    expect(r.first_diff_offset).toBe(1);

    // Truncated multi-byte sequence vs complete one: differs at the shorter length.
    const short = new Uint8Array([0xc3]);
    const full = new Uint8Array([0xc3, 0xa9]);
    expect(compareOutputs(short, full, 'exact').first_diff_offset).toBe(1);
    expect(compareOutputs(full, short, 'trim_trailing_whitespace').first_diff_offset).toBe(1);
  });

  it('trim mode equates invalid UTF-8 captures differing only in trailing whitespace', () => {
    const a = new Uint8Array([0xff, 0x20, 0x0a]);
    const b = new Uint8Array([0xff]);
    const r = compareOutputs(a, b, 'trim_trailing_whitespace');
    expect(r.equal).toBe(true);
    expect(r.first_diff_offset).toBeNull();
    expect(arr(r.candidate_normalized)).toEqual([0xff]);
    expect(compareOutputs(a, b, 'exact').equal).toBe(false);
    expect(compareOutputs(a, b, 'exact').first_diff_offset).toBe(1);
  });

  it('handles empty captures', () => {
    const empty = new Uint8Array(0);
    expect(compareOutputs(empty, empty, 'exact').equal).toBe(true);
    expect(compareOutputs(empty, enc('a'), 'exact').first_diff_offset).toBe(0);
    // Whitespace-only vs empty: equal after trimming, different exactly.
    expect(compareOutputs(enc(' \n'), empty, 'trim_trailing_whitespace').equal).toBe(true);
    expect(compareOutputs(enc(' \n'), empty, 'exact').first_diff_offset).toBe(0);
  });

  it('exact mode returns the captures unnormalized', () => {
    const c = enc('a \n');
    const e = enc('a \n');
    const r = compareOutputs(c, e, 'exact');
    expect(r.equal).toBe(true);
    expect(arr(r.candidate_normalized)).toEqual(arr(c));
    expect(arr(r.expected_normalized)).toEqual(arr(e));
  });
});

describe('reference_oracle referenceOracleMountStatus', () => {
  it('reports blocked with every seam missing for an empty module', () => {
    const s = referenceOracleMountStatus({});
    expect(s.status).toBe('blocked');
    expect(s.present).toEqual([]);
    expect(s.missing).toEqual([...ORACLE_REQUIRED_RUNTIME_SEAMS]);
    expect(s.missing.length).toBe(5);
  });

  it('reports mountable when every seam is a function', () => {
    const s = referenceOracleMountStatus({
      registerRecoveryNeutralTool: noop,
      registerEvidenceRule: noop,
      withWorkspaceLock: noop,
      abortRun: noop,
      registerLifecycleGate: noop,
    });
    expect(s.status).toBe('mountable');
    expect(s.missing).toEqual([]);
    expect(s.present).toEqual([...ORACLE_REQUIRED_RUNTIME_SEAMS]);
  });

  it('accepts HostAbort as the abort seam when abortRun is absent', () => {
    class HostAbort {}
    const s = referenceOracleMountStatus({ HostAbort });
    expect(s.status).toBe('blocked');
    expect(s.present).toEqual(['host_abort']);
    expect(s.missing).not.toContain('host_abort');
    expect(s.missing.length).toBe(4);
  });

  it('treats non-function markers as missing and keeps canonical order', () => {
    const s = referenceOracleMountStatus({
      registerLifecycleGate: noop,
      registerEvidenceRule: true,
      withWorkspaceLock: 'yes',
      registerRecoveryNeutralTool: noop,
    });
    expect(s.status).toBe('blocked');
    expect(s.present).toEqual(['recovery_neutral_registration', 'lifecycle_completion_gate']);
    expect(s.missing).toEqual([
      'evidence_validator_extension',
      'workspace_lock_and_generation',
      'host_abort',
    ]);
  });
});

describe('reference_oracle ORACLE_LIMITS', () => {
  it('has positive defaults that never exceed their hard maxima', () => {
    for (const [name, pair] of Object.entries(ORACLE_LIMITS)) {
      const [def, max] = pair as readonly [number, number];
      expect(def, name).toBeGreaterThan(0);
      expect(def, name).toBeLessThanOrEqual(max);
    }
  });

  it('keeps display limits within compare limits', () => {
    expect(ORACLE_LIMITS.maxDisplayBytesPerSide[0]).toBeLessThanOrEqual(
      ORACLE_LIMITS.maxCompareBytesPerSide[0],
    );
    expect(ORACLE_LIMITS.maxDisplayBytesPerSide[1]).toBeLessThanOrEqual(
      ORACLE_LIMITS.maxCompareBytesPerSide[1],
    );
    expect(ORACLE_LIMITS.maxInputsPerProbe[0] * ORACLE_LIMITS.maxProbesPerRun[0]).toBe(
      ORACLE_LIMITS.maxTotalInputsPerRun[0],
    );
  });
});
