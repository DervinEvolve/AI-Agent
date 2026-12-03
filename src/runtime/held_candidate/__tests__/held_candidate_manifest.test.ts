import { describe, expect, it } from 'vitest';
import {
  MAIN_STAGE_MANIFEST,
  STAGE_CLASS,
  STAGE_ORDER,
  type HeldCandidateStage,
} from '../index';

/**
 * Invariants of the published stage tables for cap_held_candidate_pipeline_101.
 * These cover the fixed order, the mandatory/optional gate classes and the
 * honest "not on main" manifest. Coordinator behaviour is covered in
 * held_candidate_pipeline.test.ts.
 */
describe('held-candidate stage tables', () => {
  it('publishes the fixed stage order from the spec', () => {
    expect([...STAGE_ORDER]).toEqual([
      'self_review',
      'structured_output',
      'evidence_validator',
      'diff_review',
      'test_synthesis',
      'claim_support',
      'task_contract',
      'lifecycle',
    ]);
    expect(new Set(STAGE_ORDER).size).toBe(STAGE_ORDER.length);
    expect(STAGE_ORDER.length).toBe(8);
  });

  it('keeps structured_output as stage 2, the re-entry point, with self_review before it only', () => {
    expect(STAGE_ORDER.indexOf('self_review')).toBe(0);
    expect(STAGE_ORDER.indexOf('structured_output')).toBe(1);
    expect(STAGE_ORDER.indexOf('evidence_validator')).toBeLessThan(STAGE_ORDER.indexOf('diff_review'));
    expect(STAGE_ORDER.indexOf('claim_support')).toBeLessThan(STAGE_ORDER.indexOf('task_contract'));
    expect(STAGE_ORDER[STAGE_ORDER.length - 1]).toBe('lifecycle');
  });

  it('is not reorderable at runtime: the order and class tables are frozen', () => {
    expect(Object.isFrozen(STAGE_ORDER)).toBe(true);
    expect(Object.isFrozen(STAGE_CLASS)).toBe(true);
    const before = [...STAGE_ORDER];
    expect(() => {
      (STAGE_ORDER as HeldCandidateStage[]).reverse();
    }).toThrow();
    expect(() => {
      (STAGE_ORDER as HeldCandidateStage[]).push('lifecycle');
    }).toThrow();
    expect([...STAGE_ORDER]).toEqual(before);
  });

  it('classifies exactly the three reviews as optional and every other stage as mandatory', () => {
    expect(Object.keys(STAGE_CLASS).sort()).toEqual([...STAGE_ORDER].sort());
    const optional = STAGE_ORDER.filter((s) => STAGE_CLASS[s] === 'optional');
    const mandatory = STAGE_ORDER.filter((s) => STAGE_CLASS[s] === 'mandatory');
    expect(optional).toEqual(['self_review', 'diff_review', 'test_synthesis']);
    expect(mandatory).toEqual([
      'structured_output',
      'evidence_validator',
      'claim_support',
      'task_contract',
      'lifecycle',
    ]);
    expect(optional.length + mandatory.length).toBe(STAGE_ORDER.length);
  });

  it('has a well-formed manifest entry for every stage in the order', () => {
    expect(Object.keys(MAIN_STAGE_MANIFEST).sort()).toEqual([...STAGE_ORDER].sort());
    for (const stage of STAGE_ORDER) {
      const entry = MAIN_STAGE_MANIFEST[stage];
      expect(typeof entry.available).toBe('boolean');
      expect(typeof entry.note).toBe('string');
      expect(entry.mechanism === null || typeof entry.mechanism === 'string').toBe(true);
    }
  });

  it('does not fake stages that are absent from main', () => {
    const absent: HeldCandidateStage[] = ['self_review', 'diff_review', 'test_synthesis', 'claim_support'];
    for (const stage of absent) {
      expect(MAIN_STAGE_MANIFEST[stage].available).toBe(false);
    }
  });
});
