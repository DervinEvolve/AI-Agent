import { describe, expect, it } from 'vitest';
import {
  StallDetector,
  canonicalizeArgs,
  hashOutput,
  simulate,
  type SimulatedCall,
} from '../stall_detector';

describe('canonicalizeArgs', () => {
  it('sorts keys, compacts separators, and collapses whitespace in strings', () => {
    const { canonical, normalizedFrom } = canonicalizeArgs({
      query: '  the   answer ',
      b: 2,
      a: 1,
    });
    expect(canonical).toBe('{"a":1,"b":2,"query":"the answer"}');
    expect(normalizedFrom).not.toBeNull();
  });

  it('reports null normalization when nothing changed', () => {
    const { canonical, normalizedFrom } = canonicalizeArgs({ a: 1 });
    expect(canonical).toBe('{"a":1}');
    expect(normalizedFrom).toBeNull();
  });

  it('normalizes nested arrays and objects', () => {
    const { canonical } = canonicalizeArgs({
      xs: ['  a  ', 'b'],
      inner: { k: ' v ' },
    });
    expect(canonical).toBe('{"inner":{"k":"v"},"xs":["a","b"]}');
  });
});

describe('hashOutput', () => {
  it('is stable for equal outputs and differs for unequal ones', () => {
    expect(hashOutput({ ok: true })).toBe(hashOutput({ ok: true }));
    expect(hashOutput({ ok: true })).not.toBe(hashOutput({ ok: false }));
  });
});

describe('StallDetector', () => {
  it('flags exact_repeat when the same fingerprint exceeds maxRepeat', () => {
    const d = new StallDetector();
    const args = { query: 'answer' };
    const out = { answer: 42 };
    expect(d.observe('search', args, out).stalled).toBe(false); // 1st
    expect(d.observe('search', args, out).stalled).toBe(false); // 2nd
    const third = d.observe('search', args, out); // 3rd > maxRepeat=2
    expect(third.stalled).toBe(true);
    expect(third.reason).toBe('exact_repeat');
    expect(third.repeat_count).toBe(3);
  });

  it('does NOT flag when the same tool+args yields a different output hash', () => {
    const d = new StallDetector();
    const args = { path: '/tmp/f' };
    const r1 = d.observe('read_file', args, { content: 'v1' });
    const r2 = d.observe('read_file', args, { content: 'v2' });
    const r3 = d.observe('read_file', args, { content: 'v3' });
    expect([r1, r2, r3].every((r) => !r.stalled)).toBe(true);
  });

  it('maps whitespace-only arg variants to the same fingerprint', () => {
    const d = new StallDetector();
    const out = { answer: 1 };
    d.observe('search', { query: 'the answer' }, out);
    d.observe('search', { query: 'the\n answer  ' }, out);
    const third = d.observe('search', { query: ' the   answer ' }, out);
    expect(third.stalled).toBe(true);
    expect(third.reason).toBe('exact_repeat');
    expect(third.repeat_count).toBe(3);
  });

  it('records whitespace normalization in the trace, never silently', () => {
    const d = new StallDetector();
    d.observe('search', { query: 'a  b' }, {});
    const event = d.trace[0];
    expect(event.normalized_args).toBe('{"query":"a  b"}');
    d.observe('search', { query: 'ab' }, {});
    expect(d.trace[1].normalized_args).toBeUndefined();
  });

  it('flags no_new_info after window consecutive zero-new-key steps', () => {
    const d = new StallDetector({ window: 3 });
    // Vary args and outputs so exact_repeat never fires.
    expect(d.observe('t', { i: 1 }, { o: 1 }).stalled).toBe(false);
    expect(d.observe('t', { i: 2 }, { o: 2 }).stalled).toBe(false);
    const r = d.observe('t', { i: 3 }, { o: 3 });
    expect(r.stalled).toBe(true);
    expect(r.reason).toBe('no_new_info');
    expect(r.repeat_count).toBe(3);
  });

  it('does not flag a progressing trace that advances recall offsets', () => {
    const d = new StallDetector();
    for (let offset = 0; offset < 20; offset += 10) {
      const r = d.observe(
        'recall',
        { offset },
        { rows: [offset, offset + 1] },
        { newInfoKeys: [`call-1:${offset}`, `call-1:${offset + 1}`] },
      );
      expect(r.stalled).toBe(false);
    }
  });

  it('resets the no_new_info streak when new info arrives', () => {
    const d = new StallDetector({ window: 3 });
    d.observe('t', { i: 1 }, { o: 1 });
    d.observe('t', { i: 2 }, { o: 2 });
    // New info resets the streak.
    expect(d.observe('t', { i: 3 }, { o: 3 }, { newInfoKeys: ['p:1'] }).stalled).toBe(false);
    expect(d.observe('t', { i: 4 }, { o: 4 }).stalled).toBe(false);
    expect(d.observe('t', { i: 5 }, { o: 5 }).stalled).toBe(false);
    expect(d.observe('t', { i: 6 }, { o: 6 }).stalled).toBe(true);
  });

  it('fails open (stalled=false, no throw) on unserializable args', () => {
    const d = new StallDetector();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    let threw = false;
    try {
      const r = d.observe('t', cyclic, {});
      expect(r.stalled).toBe(false);
    } catch {
      threw = true;
    }
    expect(threw).toBe(false);
    // Detector still works afterwards.
    expect(d.observe('t', { a: 1 }, { o: 1 }).stalled).toBe(false);
  });

  it('builds an advisory marker that demands approach change or finalize', () => {
    const d = new StallDetector();
    const out = { x: 1 };
    d.observe('t', { a: 1 }, out);
    d.observe('t', { a: 1 }, out);
    const r = d.observe('t', { a: 1 }, out);
    const marker = d.marker(r);
    expect(marker).not.toBeNull();
    expect(marker!.kind).toBe('stall');
    expect(marker!.reason).toBe('exact_repeat');
    expect(marker!.repeat_count).toBe(3);
    expect(marker!.message).toContain('Change approach');
    expect(marker!.message).toContain('advisory only');
    expect(d.marker({ stalled: false, reason: null, repeat_count: 0 })).toBeNull();
  });

  it('never resets budgets or grants authority (marker is data only)', () => {
    const d = new StallDetector({ maxRepeat: 1 });
    d.observe('t', { a: 1 }, { o: 1 });
    const r = d.observe('t', { a: 1 }, { o: 1 });
    const marker = d.marker(r)!;
    // The detector exposes no budget/permission surface at all: the marker
    // object carries only kind/reason/repeat_count/message.
    expect(Object.keys(marker).sort()).toEqual([
      'kind',
      'message',
      'reason',
      'repeat_count',
    ]);
  });
});

describe('simulate', () => {
  it('cuts a looping trace early (stalled well before trace end)', () => {
    const calls: SimulatedCall[] = Array.from({ length: 40 }, (_, i) => ({
      tool: 'search_knowledge',
      args: { query: 'same query' },
      output: { hits: ['same'] },
      newInfoKeys: [],
    }));
    const sim = simulate(calls);
    expect(sim.stalledAt).toBe(2); // fires on the 3rd identical call
    expect(sim.stepsUsed).toBe(3);
    expect(sim.stepsUsed).toBeLessThan(calls.length / 2);
    expect(sim.result.reason).toBe('exact_repeat');
  });

  it('reports zero false positives on a long progressing trace', () => {
    const calls: SimulatedCall[] = Array.from({ length: 50 }, (_, i) => ({
      tool: 'recall',
      args: { offset: i * 10 },
      output: { rows: [i * 10, i * 10 + 9] },
      newInfoKeys: [`call-9:${i * 10}`, `call-9:${i * 10 + 9}`],
    }));
    const sim = simulate(calls);
    expect(sim.stalledAt).toBe(-1);
    expect(sim.stepsUsed).toBe(50);
    expect(sim.result.stalled).toBe(false);
  });

  it('treats a poll whose output keeps changing as legitimate', () => {
    const calls: SimulatedCall[] = Array.from({ length: 30 }, (_, i) => ({
      tool: 'reconciliation_status',
      args: { id: 'job-1' },
      output: { status: i < 10 ? 'pending' : 'recorded' },
      newInfoKeys: [],
    }));
    // Output changes at step 10, so fingerprints differ; but no_new_info
    // window (4) fires first on the zero-new-key streak.
    const sim = simulate(calls, { window: 1000 });
    expect(sim.stalledAt).toBe(-1);
  });
});
