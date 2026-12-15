import { describe, expect, it } from 'vitest';
import { DigestCompactor, type TurnGroup } from '../../context/digest_compaction';
import {
  FAILURE_DIGEST_UNTRUSTED_LABEL,
  FailureDigestStore,
  MAX_DIAGNOSTIC_EXCERPT_CODE_POINTS,
  buildEligibleFailureDigest,
  parseFailureRetentionOption,
  sliceUnicodeCodePoints,
} from '../failure_digest';

describe('cap_failure_conditioned_retry_131', () => {
  it('parses failureRetention host option with default-off and hard max 8', () => {
    expect(parseFailureRetentionOption(undefined)).toEqual({ enabled: false });
    expect(parseFailureRetentionOption({ enabled: false })).toEqual({ enabled: false });
    expect(parseFailureRetentionOption({ enabled: true })).toEqual({ enabled: true, maxRequests: 4 });
    expect(parseFailureRetentionOption({ enabled: true, maxRequests: 8 })).toEqual({
      enabled: true,
      maxRequests: 8,
    });
    expect(() => parseFailureRetentionOption({ enabled: true, maxRequests: 9 })).toThrow();
    expect(() => parseFailureRetentionOption({ enabled: true, extra: 1 })).toThrow();
  });

  it('slices diagnostic_excerpt by Unicode code points without splitting surrogate pairs', () => {
    const emoji = '🚀';
    const text = emoji.repeat(MAX_DIAGNOSTIC_EXCERPT_CODE_POINTS + 10);
    const { excerpt, truncated } = sliceUnicodeCodePoints(text);
    expect(truncated).toBe(true);
    expect(Array.from(excerpt).length).toBe(MAX_DIAGNOSTIC_EXCERPT_CODE_POINTS);
    expect(excerpt).toBe(emoji.repeat(MAX_DIAGNOSTIC_EXCERPT_CODE_POINTS));
  });

  it('accepts eligible run_check (passed=false) and run_code (completed, nonzero exit_code) and excludes ineligible results', () => {
    const checkDigest = buildEligibleFailureDigest({
      scope: 'parent',
      scopeId: 'run_1',
      callId: 'call_1',
      toolName: 'run_check',
      started: true,
      status: 'ok',
      termination_confirmed: true,
      cleanup_confirmed: true,
      generation: 3,
      output: { passed: false, stderr: 'AssertionError: expected 1 to be 2' },
    });
    expect(checkDigest).toEqual({
      source_call_id: 'call_1',
      tool_name: 'run_check',
      status: 'ok',
      exit_code: null,
      generation: 3,
      diagnostic_excerpt: 'AssertionError: expected 1 to be 2',
      excerpt_truncated: false,
    });
    expect('changed_paths' in (checkDigest as object)).toBe(false);

    const codeDigest = buildEligibleFailureDigest({
      scope: 'parent',
      scopeId: 'run_1',
      callId: 'call_2',
      toolName: 'run_code',
      started: true,
      status: 'ok',
      termination_confirmed: true,
      cleanup_confirmed: true,
      output: { outcome: 'completed', exit_code: 2, stderr: '' },
    });
    expect(codeDigest).toEqual({
      source_call_id: 'call_2',
      tool_name: 'run_code',
      status: 'ok',
      exit_code: 2,
      generation: null,
      diagnostic_excerpt: '',
      excerpt_truncated: false,
    });

    // Refusal (started=false)
    expect(
      buildEligibleFailureDigest({
        scope: 'parent',
        scopeId: 'run_1',
        callId: 'call_3',
        toolName: 'run_check',
        started: false,
        termination_confirmed: true,
        cleanup_confirmed: true,
        output: { passed: false, stderr: 'err' },
      }),
    ).toBeNull();

    // Unconfirmed cleanup
    expect(
      buildEligibleFailureDigest({
        scope: 'parent',
        scopeId: 'run_1',
        callId: 'call_4',
        toolName: 'run_code',
        started: true,
        termination_confirmed: true,
        cleanup_confirmed: false,
        output: { outcome: 'completed', exit_code: 1, stderr: 'err' },
      }),
    ).toBeNull();

    // Child/delegate scope
    expect(
      buildEligibleFailureDigest({
        scope: 'delegate',
        scopeId: 'child_1',
        callId: 'call_5',
        toolName: 'run_check',
        started: true,
        termination_confirmed: true,
        cleanup_confirmed: true,
        output: { passed: false, stderr: 'err' },
      }),
    ).toBeNull();
  });

  it('replaces on next eligible failure, expires after TTL, labels historical on generation change, and isolates from children', () => {
    const store = new FailureDigestStore({ enabled: true, maxRequests: 2 });
    store.record({
      scope: 'parent',
      scopeId: 'run_1',
      callId: 'call_1',
      toolName: 'run_check',
      started: true,
      termination_confirmed: true,
      cleanup_confirmed: true,
      generation: 1,
      output: { passed: false, stderr: 'first' },
    });
    store.record({
      scope: 'parent',
      scopeId: 'run_1',
      callId: 'call_2',
      toolName: 'run_check',
      started: true,
      termination_confirmed: true,
      cleanup_confirmed: true,
      generation: 1,
      output: { passed: false, stderr: 'second' },
    });
    expect(store.current?.source_call_id).toBe('call_2');

    // Child scope never receives it
    const childRender = store.renderForPrimaryRequest({
      scope: 'delegate',
      currentGeneration: 1,
      baseRequest: { messages: [] },
      buildWithDigest: (d) => ({ messages: [d] }),
    });
    expect(childRender.rendered).toBeNull();

    // Parent request 1: generation changed -> historical=true
    const r1 = store.renderForPrimaryRequest({
      scope: 'parent',
      currentGeneration: 2,
      baseRequest: { messages: [] },
      buildWithDigest: (d) => ({ messages: [d] }),
    });
    expect(r1.historical).toBe(true);
    expect(r1.rendered).toContain(FAILURE_DIGEST_UNTRUSTED_LABEL);
    expect(r1.rendered).toContain('"historical":true');

    // Parent request 2: still alive, then expires
    const r2 = store.renderForPrimaryRequest({
      scope: 'parent',
      currentGeneration: 2,
      baseRequest: { messages: [] },
      buildWithDigest: (d) => ({ messages: [d] }),
    });
    expect(r2.rendered).not.toBeNull();

    // Parent request 3: expired
    const r3 = store.renderForPrimaryRequest({
      scope: 'parent',
      currentGeneration: 2,
      baseRequest: { messages: [] },
      buildWithDigest: (d) => ({ messages: [d] }),
    });
    expect(r3.rendered).toBeNull();
  });

  it('omits with a bounded host reason when over context budget and survives DigestCompactor compaction', () => {
    const store = new FailureDigestStore({ enabled: true, maxRequests: 4 });
    store.record({
      scope: 'parent',
      scopeId: 'run_1',
      callId: 'call_1',
      toolName: 'run_code',
      started: true,
      termination_confirmed: true,
      cleanup_confirmed: true,
      generation: 1,
      output: { outcome: 'completed', exit_code: 1, stderr: 'boom' },
    });

    const overBudget = store.renderForPrimaryRequest({
      scope: 'parent',
      currentGeneration: 1,
      baseRequest: { messages: [] },
      hardLimitBytes: 10,
      buildWithDigest: (d) => ({ messages: [d] }),
    });
    expect(overBudget.rendered).toBeNull();
    expect(overBudget.omittedReason).toContain('failure_digest_omitted_over_budget:');

    const compactor = new DigestCompactor({ hardLimitBytes: 1200, keepRecentGroups: 2 });
    const groups: TurnGroup[] = Array.from({ length: 6 }, (_, i) => ({
      id: `g_${i}`,
      kind: 'tool_call',
      step: i + 1,
      tool: 'read_file',
      call_id: `c_${i}`,
      outcome: 'ok',
      stored_bytes: 200,
      messages: [{ role: 'assistant', content: 'x'.repeat(180) }],
    }));

    const withinBudget = store.renderForPrimaryRequest({
      scope: 'parent',
      currentGeneration: 1,
      baseRequest: { messages: [] },
      hardLimitBytes: 1200,
      buildWithDigest: (d) =>
        compactor.render(groups, (digest, retained) => ({
          digest,
          retained: retained.map((g) => g.messages),
          failureDigest: d,
        })).request,
    });
    expect(withinBudget.rendered).not.toBeNull();
    expect(withinBudget.omittedReason).toBeNull();
    expect(compactor.record.groupsCompacted).toBeGreaterThan(0);
  });
});
