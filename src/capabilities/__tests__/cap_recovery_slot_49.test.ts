import { describe, expect, it } from 'vitest';
import {
  RECOVERY_ALLOWANCE,
  RecoverySlotMachine,
  checkInvariants,
  isRunCodeTrueSuccess,
  mulberry32,
  randomEvent,
  type DispatchEventInput,
} from '../cap_recovery_slot_49';

function ev(partial: Partial<DispatchEventInput>): DispatchEventInput {
  return {
    toolName: 'search',
    isRecall: false,
    outcome: 'non_success',
    ...partial,
  };
}

function openSlot(machine: RecoverySlotMachine, toolName = 'run_code'): void {
  const d = machine.dispatch({ toolName, isRecall: false, outcome: 'non_success' });
  expect(d.slotOpened).toBe(true);
}

describe('isRunCodeTrueSuccess', () => {
  it('requires status=ok AND exit_code=0 AND termination_confirmed', () => {
    expect(isRunCodeTrueSuccess({ status: 'ok', exit_code: 0, termination_confirmed: true })).toBe(true);
    // The candidate ambiguity: status=ok with exit_code!=0 is NOT a success.
    expect(isRunCodeTrueSuccess({ status: 'ok', exit_code: 1, termination_confirmed: true })).toBe(false);
    expect(isRunCodeTrueSuccess({ status: 'ok', exit_code: 0, termination_confirmed: false })).toBe(false);
    expect(isRunCodeTrueSuccess({ status: 'error', exit_code: 0, termination_confirmed: true })).toBe(false);
    expect(isRunCodeTrueSuccess(undefined)).toBe(false);
  });
});

describe('RecoverySlotMachine spec-gap rule', () => {
  it('run_code status=ok with exit_code!=0 opens a slot (non-success per true-success criteria)', () => {
    const m = new RecoverySlotMachine();
    const d = m.dispatch({
      toolName: 'run_code',
      isRecall: false,
      outcome: 'success',
      runCode: { status: 'ok', exit_code: 1, termination_confirmed: true },
    });
    expect(d.slotOpened).toBe(true);
    expect(m.snapshot().slot?.toolName).toBe('run_code');
  });

  it('(a) every non-recall dispatch while the slot is open consumes exactly one allowance', () => {
    const m = new RecoverySlotMachine();
    openSlot(m);
    const before = m.snapshot().slot!.attemptsRemaining;
    // Succeeding on an unrelated tool still charges.
    m.dispatch(ev({ toolName: 'search', outcome: 'success' }));
    expect(m.snapshot().slot!.attemptsRemaining).toBe(before - 1);
    // Failing on an unrelated tool still charges.
    m.dispatch(ev({ toolName: 'search', outcome: 'non_success' }));
    expect(m.snapshot().slot!.attemptsRemaining).toBe(before - 2);
    // Recall never charges.
    m.dispatch(ev({ toolName: 'recall', isRecall: true, outcome: 'success' }));
    expect(m.snapshot().slot!.attemptsRemaining).toBe(before - 2);
  });

  it('(b) a non-success from any tool never opens a second slot', () => {
    const m = new RecoverySlotMachine();
    openSlot(m, 'run_code');
    const callId = m.snapshot().slot!.call_id;
    for (let i = 0; i < 3; i++) {
      m.dispatch(ev({ toolName: 'search', outcome: 'unknown' }));
      const snap = m.snapshot();
      expect(snap.slot).not.toBeNull();
      expect(snap.slot!.call_id).toBe(callId);
      expect(snap.slot!.toolName).toBe('run_code');
    }
    expect(checkInvariants(m.snapshot())).toEqual([]);
  });

  it('(c) success on a different tool is reconciliation evidence only and never closes the slot', () => {
    const m = new RecoverySlotMachine();
    openSlot(m, 'run_code');
    const d = m.dispatch(ev({ toolName: 'search', outcome: 'success' }));
    expect(d.slotClosed).toBe(false);
    expect(d.note).toBe('reconciliation_evidence_only');
    expect(m.snapshot().slot).not.toBeNull();
    expect(m.snapshot().slot!.reconciliationEvidence).toHaveLength(1);
  });

  it('(c) the slot closes only on true success of the bound tool', () => {
    const m = new RecoverySlotMachine();
    openSlot(m, 'run_code');
    // Bound tool, outcome success, but exit_code!=0: not a close.
    const notTrue = m.dispatch({
      toolName: 'run_code',
      isRecall: false,
      outcome: 'success',
      runCode: { status: 'ok', exit_code: 2, termination_confirmed: true },
    });
    expect(notTrue.slotClosed).toBe(false);
    expect(notTrue.note).toBe('reconciliation_evidence_only');
    // Bound tool with full true-success criteria: closes.
    const closed = m.dispatch({
      toolName: 'run_code',
      isRecall: false,
      outcome: 'success',
      runCode: { status: 'ok', exit_code: 0, termination_confirmed: true },
    });
    expect(closed.slotClosed).toBe(true);
    expect(m.snapshot().slot).toBeNull();
  });

  it('unknown outcome on the bound tool blocks same-tool dispatch until reconciliation proves no effect', () => {
    const m = new RecoverySlotMachine();
    m.dispatch(ev({ toolName: 'run_code', outcome: 'unknown' }));
    expect(m.snapshot().slot!.unknownOutcome).toBe(true);
    const blocked = m.dispatch(ev({ toolName: 'run_code', outcome: 'non_success' }));
    expect(blocked.allowed).toBe(false);
    expect(blocked.refusalReason).toBe('unknown_blocks_same_tool');
    // A different tool is not blocked.
    const other = m.dispatch(ev({ toolName: 'search', outcome: 'non_success' }));
    expect(other.allowed).toBe(true);
    // Recall proving no effect unlocks an explicit retry.
    m.dispatch(ev({ toolName: 'recall', isRecall: true, outcome: 'success', reconciliationProvedNoEffect: true }));
    const retry = m.dispatch({
      toolName: 'run_code',
      isRecall: false,
      outcome: 'success',
      isRetryOfSlotTool: true,
      runCode: { status: 'ok', exit_code: 0, termination_confirmed: true },
    });
    expect(retry.allowed).toBe(true);
    expect(retry.charged).toBe(true);
    expect(retry.slotClosed).toBe(true);
  });

  it('an explicit retry without proof is refused', () => {
    const m = new RecoverySlotMachine();
    openSlot(m, 'search');
    const d = m.dispatch(ev({ toolName: 'search', outcome: 'non_success', isRetryOfSlotTool: true }));
    expect(d.allowed).toBe(false);
    expect(d.refusalReason).toBe('retry_without_proof');
    // With proof, the retry draws on the same allowance.
    const ok = m.dispatch(
      ev({ toolName: 'search', outcome: 'success', isRetryOfSlotTool: true, reconciliationProvedNoEffect: true }),
    );
    expect(ok.allowed).toBe(true);
    expect(ok.charged).toBe(true);
    expect(ok.slotClosed).toBe(true);
  });

  it('at allowance 0 the machine refuses, mints no new slot, and finalizes honestly', () => {
    const m = new RecoverySlotMachine();
    m.dispatch(ev({ toolName: 'run_code', outcome: 'non_success' }));
    const callId = m.snapshot().slot!.call_id;
    // Burn the full allowance on unrelated tools.
    for (let i = 0; i < RECOVERY_ALLOWANCE; i++) {
      m.dispatch(ev({ toolName: 'search', outcome: 'non_success' }));
    }
    expect(m.snapshot().slot!.attemptsRemaining).toBe(0);
    const refused = m.dispatch(ev({ toolName: 'search', outcome: 'non_success' }));
    expect(refused.allowed).toBe(false);
    expect(refused.refusalReason).toBe('allowance_exhausted');
    expect(refused.slotOpened).toBe(false);
    expect(refused.finalization).toBeDefined();
    expect(refused.finalization!.call_id).toBe(callId);
    expect(refused.finalization!.allowance_spent).toBe(RECOVERY_ALLOWANCE);
    expect(refused.finalization!.last_known_state).toContain('slot_open_on=run_code');
    // No new slot, no further dispatch, recall still permitted for reporting.
    expect(m.snapshot().slot).not.toBeNull();
    const after = m.dispatch(ev({ toolName: 'search', outcome: 'success' }));
    expect(after.allowed).toBe(false);
    expect(after.refusalReason).toBe('already_finalized');
    const recall = m.dispatch(ev({ toolName: 'recall', isRecall: true, outcome: 'success' }));
    expect(recall.allowed).toBe(true);
  });

  it('a non-recall dispatch after finalization is always refused', () => {
    const m = new RecoverySlotMachine();
    openSlot(m);
    m.finalizeHonestFailure();
    const d = m.dispatch(ev({ toolName: 'search', outcome: 'success' }));
    expect(d.allowed).toBe(false);
    expect(d.refusalReason).toBe('already_finalized');
  });
});

describe('model-based fuzz (RuleBasedStateMachine-style)', () => {
  const SEQUENCES = 300;
  const STEPS = 40;

  it('random event sequences never violate the slot invariants', () => {
    let totalDispatches = 0;
    let totalRefusals = 0;
    let totalCloses = 0;
    let totalFinalizations = 0;

    for (let s = 0; s < SEQUENCES; s++) {
      const rand = mulberry32(0x5eed + s);
      const m = new RecoverySlotMachine();
      let openedCallId: string | null = null;

      for (let step = 0; step < STEPS; step++) {
        const input = randomEvent(rand);
        const snapBefore = m.snapshot();
        const d = m.dispatch(input);
        totalDispatches += 1;
        if (!d.allowed) totalRefusals += 1;

        const snap = m.snapshot();

        // Invariant: allowance never negative, single slot, finalized implies no slot.
        expect(checkInvariants(snap)).toEqual([]);

        // Invariant: at most one slot; identity is never replaced once opened.
        if (snapBefore.slot && snap.slot) {
          expect(snap.slot.call_id).toBe(snapBefore.slot.call_id);
          expect(snap.slot.toolName).toBe(snapBefore.slot.toolName);
        }
        if (d.slotOpened) {
          expect(snapBefore.slot).toBeNull();
          openedCallId = snap.slot!.call_id;
        }

        // Invariant: a slot opens only on a non-success dispatch with no prior slot.
        if (d.slotOpened) {
          expect(input.outcome).not.toBe('success');
          expect(input.isRecall).toBe(false);
        }

        // Invariant: the slot closes only on a charged success of the bound tool
        // meeting true-success criteria.
        if (d.slotClosed) {
          totalCloses += 1;
          expect(d.charged).toBe(true);
          expect(input.outcome).toBe('success');
          expect(input.toolName).toBe(snapBefore.slot!.toolName);
          if (input.runCode !== undefined) {
            expect(isRunCodeTrueSuccess(input.runCode)).toBe(true);
          }
          expect(snap.slot).toBeNull();
          openedCallId = null;
        }

        // Invariant: a refusal never mutates slot state (no second slot, no charge).
        if (!d.allowed) {
          if (snapBefore.slot && snap.slot) {
            expect(snap.slot.attemptsRemaining).toBe(snapBefore.slot.attemptsRemaining);
            expect(snap.slot.attemptsSpent).toBe(snapBefore.slot.attemptsSpent);
          }
          expect(d.slotOpened).toBe(false);
          expect(d.slotClosed).toBe(false);
          expect(d.charged).toBe(false);
        }

        // Invariant: exactly one allowance consumed per allowed non-recall dispatch
        // while a slot is open.
        if (d.allowed && !input.isRecall && snapBefore.slot) {
          expect(d.charged).toBe(true);
          if (snap.slot) {
            expect(snap.slot.attemptsRemaining).toBe(snapBefore.slot.attemptsRemaining - 1);
            expect(snap.slot.attemptsSpent).toBe(snapBefore.slot.attemptsSpent + 1);
          } else {
            // Slot closed this step: it was charged first.
            expect(snapBefore.slot.attemptsRemaining).toBe(1);
          }
        }

        // Invariant: recall is never charged and never blocked.
        if (input.isRecall) {
          expect(d.allowed).toBe(true);
          expect(d.charged).toBe(false);
        }

        // Invariant: after an honest finalization, no non-recall dispatch is allowed
        // and no new slot is minted.
        if (snap.finalized) {
          totalFinalizations += 1;
          expect(snap.slot).toBeNull();
          if (!input.isRecall) {
            expect(d.allowed).toBe(false);
          }
          expect(d.slotOpened).toBe(false);
          openedCallId = null;
        }

        // Invariant: finalization names the opened slot identity.
        if (d.finalization && openedCallId) {
          expect(d.finalization.call_id).toBe(openedCallId);
          expect(d.finalization.allowance_spent).toBeLessThanOrEqual(RECOVERY_ALLOWANCE);
          expect(d.finalization.last_known_state.length).toBeGreaterThan(0);
        }
      }
    }

    // Sanity: the fuzz actually exercised the interesting transitions.
    expect(totalDispatches).toBeGreaterThan(SEQUENCES * STEPS * 0.9);
    expect(totalRefusals).toBeGreaterThan(0);
    expect(totalCloses).toBeGreaterThan(0);
    expect(totalFinalizations).toBeGreaterThan(0);
  });
});
