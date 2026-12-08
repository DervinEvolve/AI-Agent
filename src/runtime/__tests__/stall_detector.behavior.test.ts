import { describe, expect, it } from 'vitest';
import { StallDetector, simulate, type SimulatedCall } from '../stall_detector';

describe('StallDetector behavioral guarantees', () => {
  it('flags no_new_info after window consecutive zero-new-info steps', () => {
    const d = new StallDetector();
    // distinct tool+args each time => no exact repeat; but each call
    // contributes zero new info keys (empty newInfoKeys set).
    for (let i = 0; i < 3; i++) {
      const r = d.observe('tool_' + i, { n: i }, { ok: true }, new Set());
      expect(r.stalled).toBe(false);
    }
    const fourth = d.observe('tool_3', { n: 3 }, { ok: true }, new Set());
    expect(fourth.stalled).toBe(true);
    expect(fourth.reason).toBe('no_new_info');
    expect(fourth.repeat_count).toBe(4);
  });

  it('resets the no_new_info streak when a step contributes new info keys', () => {
    const d = new StallDetector();
    for (let i = 0; i < 3; i++) {
      expect(d.observe('t' + i, { n: i }, { ok: true }, new Set()).stalled).toBe(false);
    }
    // progressing step: contributes a brand-new passage id
    expect(
      d.observe('search', { q: 'x' }, { ok: true }, new Set(['passage:9'])).stalled
    ).toBe(false);
    // streak restarts: three more zero-info steps are not yet a stall
    for (let i = 0; i < 3; i++) {
      expect(d.observe('u' + i, { n: i }, { ok: true }, new Set()).stalled).toBe(false);
    }
    // fourth consecutive zero-info step after the reset => stall
    expect(d.observe('u3', { n: 3 }, { ok: true }, new Set()).stalled).toBe(true);
  });

  it('does not flag advancing recall offsets (legitimate progress)', () => {
    const d = new StallDetector();
    for (let off = 0; off < 12; off += 4) {
      const r = d.observe(
        'recall',
        { call_id: 'c1', offset: off },
        { text: 'chunk' + off },
        new Set(['c1@' + off])
      );
      expect(r.stalled).toBe(false);
      expect(r.reason).toBeNull();
    }
  });

  it('is advisory only: repeated stalls never change the detector state shape', () => {
    const d = new StallDetector();
    const args = { q: 'same' };
    const out = { same: true };
    d.observe('search', args, out);
    d.observe('search', args, out);
    const r = d.observe('search', args, out);
    expect(r.stalled).toBe(true);
    // detector keeps answering without throwing, and continues to report
    // the growing repeat count on subsequent identical calls
    const r4 = d.observe('search', args, out);
    expect(r4.stalled).toBe(true);
    expect(r4.repeat_count).toBe(4);
  });

  it('treats whitespace-only variants of args as the same fingerprint', () => {
    const d = new StallDetector();
    const out = { ok: true };
    d.observe('search', { query: '  answer  ' }, out);
    d.observe('search', { query: ' answer ' }, out);
    const third = d.observe('search', { query: 'answer' }, out);
    expect(third.stalled).toBe(true);
    expect(third.reason).toBe('exact_repeat');
  });

  it('does not flag a file whose content hash changes between reads', () => {
    const d = new StallDetector();
    const args = { path: '/tmp/f' };
    d.observe('read_file', args, { bytes: 'v1' });
    d.observe('read_file', args, { bytes: 'v2' });
    const r = d.observe('read_file', args, { bytes: 'v3' });
    expect(r.stalled).toBe(false);
  });
});

describe('simulate', () => {
  it('cuts wasted steps by more than half on a looping trace', () => {
    const looping: SimulatedCall[] = [];
    // agent repeats the exact same search 10 times, no new info
    for (let i = 0; i < 10; i++) {
      looping.push({
        tool: 'search_knowledge',
        args: { query: 'loop' },
        output: { hits: [] },
        newInfoKeys: [],
      });
    }
    const result = simulate(looping);
    // a naive run would consume all 10 steps; the stalled run should stop
    // after the 3rd repeat (maxRepeat=2) plus one advisory turn
    expect(result.stepsUsed).toBeLessThan(5);
    expect(result.stepsUsed).toBeLessThanOrEqual(10);
    expect(result.stallMarkers.length).toBeGreaterThan(0);
    expect(
      result.stallMarkers.every((m) => m.kind === 'stall')
    ).toBe(true);
  });

  it('produces zero stall markers on a progressing trace', () => {
    const progressing: SimulatedCall[] = [];
    for (let off = 0; off < 16; off += 4) {
      progressing.push({
        tool: 'recall',
        args: { call_id: 'c1', offset: off },
        output: { text: 'chunk-' + off },
        newInfoKeys: ['c1@' + off],
      });
    }
    const result = simulate(progressing);
    expect(result.stallMarkers.length).toBe(0);
    expect(result.stepsUsed).toBe(progressing.length);
  });
});
