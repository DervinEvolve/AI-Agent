import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FAILURE_RETENTION_TTL,
  MAX_DIAGNOSTIC_EXCERPT_CODE_POINTS,
  MAX_FAILURE_RETENTION_TTL,
  buildEligibleFailureDigest,
  parseFailureRetentionOption,
  sliceUnicodeCodePoints,
} from '../failure_digest';

describe('failure_digest eligibility and option parsing', () => {
  it('validates failureRetention option boundaries and rejects invalid shapes', () => {
    expect(parseFailureRetentionOption(undefined)).toEqual({ enabled: false });
    expect(parseFailureRetentionOption({ enabled: false })).toEqual({ enabled: false });
    expect(parseFailureRetentionOption({ enabled: true })).toEqual({
      enabled: true,
      maxRequests: DEFAULT_FAILURE_RETENTION_TTL,
    });
    expect(parseFailureRetentionOption({ enabled: true, maxRequests: 1 })).toEqual({
      enabled: true,
      maxRequests: 1,
    });
    expect(
      parseFailureRetentionOption({ enabled: true, maxRequests: MAX_FAILURE_RETENTION_TTL }),
    ).toEqual({
      enabled: true,
      maxRequests: MAX_FAILURE_RETENTION_TTL,
    });

    expect(() => parseFailureRetentionOption(null)).toThrow();
    expect(() => parseFailureRetentionOption([])).toThrow();
    expect(() => parseFailureRetentionOption({ enabled: true, maxRequests: 0 })).toThrow();
    expect(() =>
      parseFailureRetentionOption({ enabled: true, maxRequests: MAX_FAILURE_RETENTION_TTL + 1 }),
    ).toThrow();
    expect(() => parseFailureRetentionOption({ enabled: true, unknownKey: true })).toThrow();
  });

  it('does not truncate excerpts at or below MAX_DIAGNOSTIC_EXCERPT_CODE_POINTS', () => {
    const exact = 'a'.repeat(MAX_DIAGNOSTIC_EXCERPT_CODE_POINTS);
    const exactResult = sliceUnicodeCodePoints(exact);
    expect(exactResult.truncated).toBe(false);
    expect(exactResult.excerpt).toBe(exact);

    const over = 'a'.repeat(MAX_DIAGNOSTIC_EXCERPT_CODE_POINTS + 1);
    const overResult = sliceUnicodeCodePoints(over);
    expect(overResult.truncated).toBe(true);
    expect(Array.from(overResult.excerpt).length).toBe(MAX_DIAGNOSTIC_EXCERPT_CODE_POINTS);
  });

  it('rejects non-parent scopes, unstarted calls, unconfirmed lifecycle, and passing results', () => {
    const base = {
      scope: 'parent' as const,
      scopeId: 'run_parent',
      callId: 'call_1',
      toolName: 'run_check',
      started: true,
      status: 'ok',
      termination_confirmed: true,
      cleanup_confirmed: true,
      output: { passed: false, stderr: 'test failed' },
    };

    expect(buildEligibleFailureDigest({ ...base, scope: 'delegate' })).toBeNull();
    expect(buildEligibleFailureDigest({ ...base, scope: 'worker' })).toBeNull();
    expect(buildEligibleFailureDigest({ ...base, scope: 'edit_alternative' })).toBeNull();
    expect(buildEligibleFailureDigest({ ...base, started: false })).toBeNull();
    expect(buildEligibleFailureDigest({ ...base, termination_confirmed: false })).toBeNull();
    expect(buildEligibleFailureDigest({ ...base, cleanup_confirmed: false })).toBeNull();
    expect(buildEligibleFailureDigest({ ...base, toolName: 'read_file' })).toBeNull();
    expect(buildEligibleFailureDigest({ ...base, output: { passed: true } })).toBeNull();
  });

  it('builds digests for eligible run_check and run_code failures with null for missing metadata', () => {
    const checkDigest = buildEligibleFailureDigest({
      scope: 'parent',
      scopeId: 'run_parent',
      callId: 'call_check',
      toolName: 'run_check',
      started: true,
      status: 'ok',
      termination_confirmed: true,
      cleanup_confirmed: true,
      output: { passed: false, stderr: 'Assertion failed' },
    });

    expect(checkDigest).not.toBeNull();
    expect(checkDigest).toMatchObject({
      source_call_id: 'call_check',
      tool_name: 'run_check',
      status: 'ok',
      exit_code: null,
      generation: null,
      diagnostic_excerpt: 'Assertion failed',
      excerpt_truncated: false,
    });

    const codeDigest = buildEligibleFailureDigest({
      scope: 'parent',
      scopeId: 'run_parent',
      callId: 'call_code',
      toolName: 'run_code',
      started: true,
      status: 'ok',
      termination_confirmed: true,
      cleanup_confirmed: true,
      generation: 5,
      output: { outcome: 'completed', exit_code: 2, stderr: 'SyntaxError' },
    });

    expect(codeDigest).not.toBeNull();
    expect(codeDigest).toMatchObject({
      source_call_id: 'call_code',
      tool_name: 'run_code',
      status: 'ok',
      exit_code: 2,
      generation: 5,
      diagnostic_excerpt: 'SyntaxError',
      excerpt_truncated: false,
    });

    const zeroExitCode = buildEligibleFailureDigest({
      scope: 'parent',
      scopeId: 'run_parent',
      callId: 'call_code_ok',
      toolName: 'run_code',
      started: true,
      status: 'ok',
      termination_confirmed: true,
      cleanup_confirmed: true,
      output: { outcome: 'completed', exit_code: 0, stdout: 'ok' },
    });
    expect(zeroExitCode).toBeNull();
  });
});
