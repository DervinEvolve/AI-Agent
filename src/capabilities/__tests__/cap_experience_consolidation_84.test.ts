import { describe, expect, it } from 'vitest';
import {
  normalizeConsolidationConfig,
  type ConsolidationConfig,
} from '../cap_experience_consolidation_84';

describe('normalizeConsolidationConfig', () => {
  it('applies all defaults when input is empty', () => {
    const config = normalizeConsolidationConfig({});

    expect(config).toEqual({
      enabled: false,
      maxCandidates: 3,
      maxCandidateBytes: 2048,
      maxSourceRefsPerCandidate: 4,
      maxPassBytes: 16384,
    } satisfies ConsolidationConfig);
  });

  it('preserves explicitly provided values within limits', () => {
    const input: ConsolidationConfig = {
      enabled: true,
      maxCandidates: 5,
      maxCandidateBytes: 4096,
      maxSourceRefsPerCandidate: 6,
      maxPassBytes: 20000,
    };

    const config = normalizeConsolidationConfig(input);

    expect(config).toEqual(input);
  });

  it('clamps values to hard maximums', () => {
    const config = normalizeConsolidationConfig({
      enabled: true,
      maxCandidates: 100,
      maxCandidateBytes: 99999,
      maxSourceRefsPerCandidate: 50,
      maxPassBytes: 99999,
    });

    expect(config.maxCandidates).toBe(8);
    expect(config.maxCandidateBytes).toBe(8192);
    expect(config.maxSourceRefsPerCandidate).toBe(8);
    expect(config.maxPassBytes).toBe(32768);
  });

  it('coerces non-integer values to integers', () => {
    const config = normalizeConsolidationConfig({
      maxCandidates: 3.7,
      maxCandidateBytes: 2048.9,
      maxSourceRefsPerCandidate: 4.2,
      maxPassBytes: 16384.5,
    });

    expect(config.maxCandidates).toBe(3);
    expect(config.maxCandidateBytes).toBe(2048);
    expect(config.maxSourceRefsPerCandidate).toBe(4);
    expect(config.maxPassBytes).toBe(16384);
  });

  it('treats negative values as zero (fail closed)', () => {
    const config = normalizeConsolidationConfig({
      maxCandidates: -5,
      maxCandidateBytes: -100,
      maxSourceRefsPerCandidate: -1,
      maxPassBytes: -50,
    });

    expect(config.maxCandidates).toBe(0);
    expect(config.maxCandidateBytes).toBe(0);
    expect(config.maxSourceRefsPerCandidate).toBe(0);
    expect(config.maxPassBytes).toBe(0);
  });

  it('ignores unknown properties', () => {
    const config = normalizeConsolidationConfig({
      enabled: true,
      // @ts-expect-error - intentionally passing an unknown field
      unknownField: 'should be ignored',
    } as ConsolidationConfig);

    expect(config).not.toHaveProperty('unknownField');
    expect(config.enabled).toBe(true);
  });
});
