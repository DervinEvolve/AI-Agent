import { describe, expect, it } from 'vitest';
import {
  generateCompatibilityMatrix,
  sharedStartupValidation,
  SHARED_STARTUP_VALIDATOR_ID,
  INSPECTED_SOURCE_SHA,
} from '../index';

describe('shared startup validation seam', () => {
  it('reports the validator absent and never invents acceptance', () => {
    const seam = sharedStartupValidation();
    expect(seam.validatorId).toBe(SHARED_STARTUP_VALIDATOR_ID);
    expect(seam.available).toBe(false);
    expect(seam.reason_code).toBe('blocked_validator_absent');
    expect(seam.checks).toEqual([]);
    expect(seam.note.length).toBeGreaterThan(0);
  });

  it('matrix generation uses the same seam, stays blocked, and is digest-stable', () => {
    const a = generateCompatibilityMatrix();
    const b = generateCompatibilityMatrix({ inspectedSha: INSPECTED_SOURCE_SHA });
    expect(a.status).toBe('blocked');
    expect(a.reason_code).toBe('blocked_validator_absent');
    expect(a.sharedValidator).toEqual(sharedStartupValidation());
    expect(a.digest).toBe(b.digest);
    expect(a.coverage.accepted).toBe(0);
    expect(a.coverage.rejected).toBe(0);
    expect(a.coverage.unchecked).toBe(a.pairwise.length + a.fullProfiles.length);
    expect(a.coverage.unchecked).toBeGreaterThan(0);
    for (const record of [...a.pairwise, ...a.fullProfiles]) {
      expect(record.status).toBe('unchecked');
      expect(record.reason_code).toBe('unchecked_no_shared_startup_checks');
      expect(record.source_check).toBe(SHARED_STARTUP_VALIDATOR_ID);
      expect(record.configurationDigest).toMatch(/^[0-9a-f]{64}$/);
    }
    const profiles = new Set(a.fullProfiles.map((r) => r.profile));
    expect(profiles).toEqual(new Set(['coder', 'researcher', 'analyst']));
    expect(a.pairwise.length).toBeGreaterThan(a.fullProfiles.length);
    expect(a.limitations.length).toBeGreaterThan(0);
    expect(a.inspectedSha).toBe(INSPECTED_SOURCE_SHA);
  });

  it('changed inspected SHA changes the matrix digest without accepting combinations', () => {
    const base = generateCompatibilityMatrix();
    const shifted = generateCompatibilityMatrix({ inspectedSha: '0'.repeat(40) });
    expect(shifted.digest).not.toBe(base.digest);
    expect(shifted.inspectedSha).toBe('0'.repeat(40));
    expect(shifted.coverage.accepted).toBe(0);
    expect(shifted.fullProfiles.every((r) => r.status === 'unchecked')).toBe(true);
  });
});
