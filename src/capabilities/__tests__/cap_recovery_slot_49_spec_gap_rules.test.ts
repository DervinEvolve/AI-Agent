/**
 * Focused tests for the recovery-slot spec-gap rule (cap_recovery_slot_49).
 *
 * These exercise the actual state-machine transitions behind the clarified
 * rule using only the machine's public dispatch/snapshot API:
 *   (b) a non-success from a *different* tool never opens a second slot,
 *   (c) a success on a different tool is reconciliation evidence only and
 *       never closes the slot; only a true success of the bound tool closes,
 *   (a)/(e) exhaustion: after RECOVERY_ALLOWANCE charged dispatches no new
 *       slot is minted and no further dispatch opens one,
 *   recall dispatches are never charged and never open a slot.
 */
import { describe, expect, it } from 'vitest';
import {
  RECOVERY_ALLOWANCE,
  RecoverySlotMachine,
  isRunCodeTrueSuccess,
  type DispatchEventInput,
} from '../cap_recovery_slot_49';

function ev(partial: Partial<DispatchEventInput>): DispatchEventInput {
  return {
    toolName: 'run_code',
    isRecall: false,
    outcome: 'non_success',
    ...partial,
  };
}

function openSlotOnRunCode(machine: RecoverySlotMachine): void {
  const d = machine.dispatch(ev({ toolName: 'run_code', outcome: 'non_success' }));
  expect(d.slotOpened).toBe(true);
  expect(machine.snapshot().slot?.toolName).toBe('run_code');
}

describe('recovery-slot spec-gap rule (cap_recovery_slot_49)', () => {
  it('(b) a non-success from a different tool never opens a second slot', () => {
    const m = new RecoverySlotMachine();
    openSlotOnRunCode(m);

    // A non-success on an unrelated tool while the slot is open.
    const d = m.dispatch(ev({ toolName: 'search', outcome: 'non_success' }));
    expect(d.slotOpened).toBe(false);
    // The original slot is untouched: still open, still bound to run_code.
    expect(m.snapshot().slot?.toolName).toBe('run_code');

    // And again with a third tool — still no second slot.
    const d2 = m.dispatch(ev({ toolName: 'file_write', outcome: 'unknown' }));
    expect(d2.slotOpened).toBe(false);
    expect(m.snapshot().slot?.toolName).toBe('run_code');
  });

  it('(c) a success on a different tool is evidence only — the slot stays open', () => {
    const m = new RecoverySlotMachine();
    openSlotOnRunCode(m);

    // Even a clean success on another tool must not close the run_code slot.
    const d = m.dispatch(ev({ toolName: 'search', outcome: 'success' }));
    expect(d.slotOpened).toBe(false);
    expect(m.snapshot().slot?.toolName).toBe('run_code');

    // A success on the bound tool that fails run_code's true-success criteria
    // (status=ok but exit_code!=0) is a non-success: slot stays open.
    const d2 = m.dispatch(
      ev({
        toolName: 'run_code',
        outcome: 'success',
        runCode: { status: 'ok', exit_code: 3, termination_confirmed: true },
      }),
    );
    expect(d2.slotOpened).toBe(false);
    expect(m.snapshot().slot?.toolName).toBe('run_code');
  });

  it('(c) only a true success of the bound tool closes the slot', () => {
    const m = new RecoverySlotMachine();
    openSlotOnRunCode(m);

    m.dispatch(
      ev({
        toolName: 'run_code',
        outcome: 'success',
        runCode: { status: 'ok', exit_code: 0, termination_confirmed: true },
      }),
    );
    // True success on the bound tool: the slot is closed / no longer bound.
    expect(m.snapshot().slot?.toolName).toBeUndefined();
  });

  it('(e) exhaustion: no new slot is minted once the allowance is spent', () => {
    const m = new RecoverySlotMachine();
    openSlotOnRunCode(m);

    // Drain the shared allowance with non-recall dispatches (rule (a)).
    for (let i = 0; i < RECOVERY_ALLOWANCE; i++) {
      m.dispatch(ev({ toolName: 'search', outcome: 'non_success' }));
    }

    // Allowance is now 0: further recovery dispatches are refused — no new
    // slot may be opened, whatever the tool or outcome.
    const d = m.dispatch(ev({ toolName: 'run_code', outcome: 'non_success' }));
    expect(d.slotOpened).toBe(false);
    const d2 = m.dispatch(ev({ toolName: 'search', outcome: 'success' }));
    expect(d2.slotOpened).toBe(false);
  });

  it('recall dispatches are never charged and never open a slot', () => {
    const m = new RecoverySlotMachine();

    // A recall before any slot exists must not mint one.
    const d = m.dispatch(ev({ toolName: 'search', isRecall: true, outcome: 'non_success' }));
    expect(d.slotOpened).toBe(false);
    expect(m.snapshot().slot?.toolName).toBeUndefined();

    // Recalls while a slot is open are read-only: no second slot, and the
    // bound slot is unchanged.
    openSlotOnRunCode(m);
    const d2 = m.dispatch(ev({ toolName: 'search', isRecall: true, outcome: 'success' }));
    expect(d2.slotOpened).toBe(false);
    expect(m.snapshot().slot?.toolName).toBe('run_code');
  });

  it('run_code true-success criteria pin the status=ok / exit_code!=0 ambiguity', () => {
    // The exact candidate ambiguity from the spec gap: status=ok alone is
    // not a success.
    expect(isRunCodeTrueSuccess({ status: 'ok', exit_code: 1, termination_confirmed: true })).toBe(false);
    expect(isRunCodeTrueSuccess({ status: 'ok', exit_code: 0, termination_confirmed: false })).toBe(false);
    expect(isRunCodeTrueSuccess({ status: 'error', exit_code: 0, termination_confirmed: true })).toBe(false);
    expect(isRunCodeTrueSuccess({ status: 'ok', exit_code: 0, termination_confirmed: true })).toBe(true);
    expect(isRunCodeTrueSuccess(undefined)).toBe(false);
  });
});
