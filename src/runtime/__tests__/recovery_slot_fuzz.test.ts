import { describe, it, expect } from 'vitest';
import {
  INVARIANT_IDS,
  MODEL_SCOPE,
  generateTrace,
  runFuzz,
  runTrace,
  type Canary,
  type InvariantId,
} from '../recovery_slot_fuzz';

const seeds = Array.from({ length: 40 }, (_, i) => i + 1);

describe('recovery-slot property fuzz', () => {
  it('states the model scope in one line before any conformance claim', () => {
    expect(MODEL_SCOPE).toContain('recovery-slot ledger');
    expect(MODEL_SCOPE).toContain('outcome_unknown');
    expect(MODEL_SCOPE).toContain('closure only on true success');
  });

  it('clean model: no violations, every invariant exercised at least once', () => {
    const r = runFuzz(seeds);
    expect(r.violations).toEqual([]);
    expect(r.tracesRun).toBeGreaterThan(0);
    for (const id of INVARIANT_IDS) {
      expect(r.exerciseCounts[id], `invariant ${id} was vacuous/unreachable`).toBeGreaterThan(0);
    }
  });

  const canaryToInvariant: Array<[Canary, InvariantId]> = [
    ['recall_closes_slot', 'recall_slot_neutral'],
    ['finalize_while_open', 'finalize_blocked_while_open'],
    ['crash_as_absent', 'crash_window_outcome_unknown'],
    ['exit_nonzero_closes', 'exit_nonzero_not_success'],
    ['blind_retry', 'completed_dedup'],
    ['child_slot_ignored', 'child_slot_conflict'],
    ['dispatch_while_open', 'refuse_dispatch_while_slot_open'],
  ];

  it.each(canaryToInvariant.map(([c]) => c))(
    'mutation self-test: canary %s must be caught (suite goes red)',
    (canary) => {
      const r = runFuzz(seeds, { canary: canary as Canary });
      expect(r.violations.length, `canary ${canary} was missed`).toBeGreaterThan(0);
    },
  );

  it.each(canaryToInvariant)('canary %s flags invariant %s', (canary, invariant) => {
    const r = runFuzz(seeds, { canary });
    expect(r.violations.some((v) => v.invariant === invariant)).toBe(true);
  });

  it('reports a minimal counterexample trace for a canary', () => {
    // Only the seeded edge traces run, so the trace is the minimal prefix.
    const r = runFuzz([], { canary: 'recall_closes_slot' });
    const v = r.violations[0];
    expect(v.invariant).toBe('recall_slot_neutral');
    expect(v.trace).toEqual([
      { kind: 'dispatch', tool: 'read_file', digest: 'd1' },
      { kind: 'dispatch', tool: 'recall', digest: 'r1', isRecall: true },
    ]);
  });

  it('ambiguity: retry after outcome-unknown is recorded with both policies, both run clean', () => {
    const refuse = runFuzz(seeds, { policy: 'refuse_all' });
    const reconcile = runFuzz(seeds, { policy: 'exact_digest_reconcile' });
    expect(refuse.ambiguities.length).toBeGreaterThan(0);
    expect(refuse.violations).toEqual([]);
    expect(reconcile.violations).toEqual([]);
    const first = refuse.ambiguities[0];
    expect(first.caseId).toBe('retry_after_outcome_unknown');
    expect(first.policyRefuse.length).toBeGreaterThan(0);
    expect(first.policyReconcile.length).toBeGreaterThan(0);
    expect(first.trace.length).toBeGreaterThan(0);
  });

  it('is deterministic for a fixed seed', () => {
    expect(runFuzz([7])).toEqual(runFuzz([7]));
    expect(generateTrace(7, 10)).toEqual(generateTrace(7, 10));
  });

  it('events and ledger snapshot match the requested ledger shape', () => {
    const { events, snapshot } = runTrace(
      [
        { kind: 'dispatch', tool: 'read_file', digest: 'd1' },
        { kind: 'succeed', classification: 'success' },
        { kind: 'finalize', claimSuccess: true },
      ],
      1,
    );
    expect(events.map((e) => e.reason)).toEqual(['dispatched', 'outcome_recorded', 'published']);
    expect(snapshot).toMatchObject({
      slot: 'completed',
      allowance: 7,
      pendingDigest: null,
      completedDigests: ['d1'],
    });
    expect(snapshot.intentId).toBe('intent_1');
  });

  it('a crash window leaves the slot outcome_unknown and blocks finalize and fresh dispatch', () => {
    const { events, snapshot } = runTrace(
      [
        { kind: 'dispatch', tool: 'run_code', digest: 'd1' },
        { kind: 'crash' },
        { kind: 'dispatch', tool: 'read_file', digest: 'd2' },
        { kind: 'finalize', claimSuccess: true },
      ],
      2,
    );
    expect(events[1].slotAfter).toBe('outcome_unknown');
    expect(events[2]).toMatchObject({ allowed: false, reason: 'slot_open' });
    expect(events[3]).toMatchObject({ allowed: false, reason: 'slot_open' });
    expect(snapshot.slot).toBe('outcome_unknown');
  });

  it('an exact retry after completion is deduplicated, not redispatched', () => {
    const { events, snapshot } = runTrace(
      [
        { kind: 'dispatch', tool: 'read_file', digest: 'd1' },
        { kind: 'succeed', classification: 'success' },
        { kind: 'retry', digest: 'd1' },
      ],
      3,
    );
    expect(events[2]).toMatchObject({ allowed: true, reason: 'deduplicated_result' });
    expect(snapshot.allowance).toBe(7);
  });

  it('run_code ok with exit_code!=0 (classification unknown) does not close the slot', () => {
    const { events, snapshot } = runTrace(
      [
        { kind: 'dispatch', tool: 'run_code', digest: 'd1' },
        { kind: 'succeed', classification: 'unknown' },
      ],
      4,
    );
    expect(events[1].slotAfter).toBe('outcome_unknown');
    expect(snapshot.slot).toBe('outcome_unknown');
    expect(snapshot.completedDigests).toEqual([]);
  });

  it('a child dispatch is refused while the parent slot is open', () => {
    const { events } = runTrace(
      [
        { kind: 'dispatch', tool: 'read_file', digest: 'd1' },
        { kind: 'dispatch', tool: 'delegate_child', digest: 'd2', child: true },
      ],
      5,
    );
    expect(events[1]).toMatchObject({ allowed: false, reason: 'child_slot_conflicts_parent' });
  });

  it('recall is free: it consumes no allowance and never touches the slot', () => {
    const { events, snapshot } = runTrace(
      [
        { kind: 'dispatch', tool: 'read_file', digest: 'd1' },
        { kind: 'dispatch', tool: 'recall', digest: 'r1', isRecall: true },
      ],
      6,
    );
    expect(events[1]).toMatchObject({ allowed: true, reason: 'recall_free' });
    expect(events[1].slotAfter).toBe('in_progress');
    expect(events[1].allowanceAfter).toBe(7);
    expect(snapshot.allowance).toBe(7);
  });
});
