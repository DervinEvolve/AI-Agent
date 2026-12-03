/**
 * Meta-tests for the recovery-slot fuzzer itself: determinism, structural
 * soundness of the reported result, and the no-canary default. These only
 * rely on exports confirmed to exist: runFuzz, INVARIANT_IDS, MODEL_SCOPE,
 * and the Canary type.
 */
import { describe, it, expect } from 'vitest';
import {
  INVARIANT_IDS,
  MODEL_SCOPE,
  runFuzz,
  type Canary,
} from '../recovery_slot_fuzz';

const seeds = [7, 42, 1337];

describe('recovery-slot fuzzer meta-properties', () => {
  it('is deterministic: identical seeds produce identical results', () => {
    const a = runFuzz(seeds);
    const b = runFuzz(seeds);
    expect(b.tracesRun).toBe(a.tracesRun);
    expect(b.violations).toEqual(a.violations);
    expect(b.exerciseCounts).toEqual(a.exerciseCounts);
    expect(b.ambiguities ?? []).toEqual(a.ambiguities ?? []);
  });

  it('clean run reports zero violations and a positive trace count', () => {
    const r = runFuzz(seeds);
    expect(r.violations).toEqual([]);
    expect(r.tracesRun).toBeGreaterThan(0);
  });

  it('every exercise count is a non-negative integer keyed by a known invariant', () => {
    const r = runFuzz(seeds);
    const keys = Object.keys(r.exerciseCounts);
    for (const id of INVARIANT_IDS) {
      expect(keys, `missing exercise count for ${id}`).toContain(id);
    }
    for (const k of keys) {
      expect(INVARIANT_IDS as readonly string[]).toContain(k);
      const c = r.exerciseCounts[k as (typeof INVARIANT_IDS)[number]] as number;
      expect(Number.isInteger(c)).toBe(true);
      expect(c).toBeGreaterThanOrEqual(0);
    }
  });

  it('omitting the canary option is the same as canary "none"', () => {
    const plain = runFuzz(seeds);
    const explicit = runFuzz(seeds, { canary: 'none' as Canary });
    expect(explicit.violations).toEqual(plain.violations);
    expect(explicit.exerciseCounts).toEqual(plain.exerciseCounts);
  });

  it('canary violations only ever name known invariants', () => {
    const canaries: Canary[] = [
      'recall_closes_slot',
      'finalize_while_open',
      'crash_as_absent',
      'exit_nonzero_closes',
      'blind_retry',
      'child_slot_ignored',
      'dispatch_while_open',
    ];
    for (const canary of canaries) {
      const r = runFuzz(seeds, { canary });
      expect(r.violations.length, `canary ${canary} was missed`).toBeGreaterThan(0);
      for (const v of r.violations) {
        expect(INVARIANT_IDS as readonly string[]).toContain(v.invariant);
      }
    }
  });

  it('model scope line mentions the protocol rules it claims to encode', () => {
    expect(MODEL_SCOPE).toContain('recovery-slot ledger');
    expect(MODEL_SCOPE).toContain('intent_id');
    expect(MODEL_SCOPE).toContain('outcome_unknown');
  });
});
