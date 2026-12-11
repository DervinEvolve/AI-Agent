import { describe, it, expect } from 'vitest';
import {
  ObservationStore,
  RECALL_TOOL_NAME,
  FORBIDDEN_ALIAS,
  RECALL_WINDOW_CP,
  truncateMiddle,
  parseTruncationMarker,
  codePointLength,
  codePoints,
  formatNeedle,
  findNeedle,
  autoTailPolicy,
  needDrivenPolicy,
  runBenchmark,
  buildOutput,
  generateTasks,
  DEFAULT_HEAD_CP,
  DEFAULT_TAIL_CP,
  SIM_OUTPUT_CP,
} from '../cap_need_driven_recall';

describe('ObservationStore recall: slice offsets and boundaries', () => {
  it('returns exact windows and reports has_more correctly', () => {
    const store = new ObservationStore();
    store.store('c1', 'abcdefghij'); // 10 code points
    const first = store.recall('c1', 0, 4);
    expect(first).toMatchObject({ text: 'abcd', offset: 0, length: 4, has_more: true, total: 10 });
    const second = store.recall('c1', first.offset + first.length, 4);
    expect(second.text).toBe('efgh');
    const last = store.recall('c1', 8, 4);
    expect(last).toMatchObject({ text: 'ij', length: 2, has_more: false });
  });

  it('advances by returned length, not requested limit, at the end', () => {
    const store = new ObservationStore();
    store.store('c1', 'x'.repeat(7));
    let offset = 0;
    let total = '';
    for (;;) {
      const slice = store.recall('c1', offset, 5);
      total += slice.text;
      offset += slice.length;
      if (!slice.has_more) break;
    }
    expect(offset).toBe(7);
    expect(total).toBe('x'.repeat(7));
  });

  it('code-point offsets never split surrogate pairs (boundary snapping)', () => {
    const store = new ObservationStore();
    const emoji = '😀😀😀😀'; // 4 code points, 8 UTF-16 units, 16 bytes
    store.store('e1', emoji);
    expect(codePointLength(emoji)).toBe(4);
    // offset 1 lands between the first and second emoji — a valid boundary.
    const slice = store.recall('e1', 1, 2);
    expect(slice.text).toBe('😀😀');
    expect(slice.length).toBe(2);
    // every possible window re-joins to a substring of code points
    const cps = codePoints(emoji);
    for (let off = 0; off < 4; off++) {
      for (let len = 1; off + len <= 4; len++) {
        const s = store.recall('e1', off, len);
        expect(s.text).toBe(cps.slice(off, off + len).join(''));
      }
    }
  });

  it('rejects invalid offsets/limits and unknown call_ids', () => {
    const store = new ObservationStore();
    store.store('c1', 'abc');
    expect(() => store.recall('c1', -1, 2)).toThrow(TypeError);
    expect(() => store.recall('c1', 0, 0)).toThrow(TypeError);
    expect(() => store.recall('c1', 1.5, 2)).toThrow(TypeError);
    expect(() => store.recall('nope', 0, 2)).toThrow(/unknown call_id/);
  });
});

describe('middle-snipping truncation', () => {
  it('snips the middle and emits a marker with the omitted span', () => {
    const content = 'a'.repeat(1000);
    const { text, snipped } = truncateMiddle(content, 100, 50);
    expect(snipped).not.toBeNull();
    expect(snipped!.snippedStart).toBe(100);
    expect(snipped!.snippedEnd).toBe(950);
    expect(text.startsWith('a'.repeat(100))).toBe(true);
    expect(text.endsWith('a'.repeat(50))).toBe(true);
    expect(parseTruncationMarker(text)).toEqual(snipped);
  });

  it('returns short content untruncated', () => {
    const { text, snipped } = truncateMiddle('short', 400, 300);
    expect(text).toBe('short');
    expect(snipped).toBeNull();
    expect(parseTruncationMarker(text)).toBeNull();
  });

  it('marker offsets round-trip: recalling [start,end) recovers the omitted text', () => {
    const content = 'H'.repeat(500) + 'M'.repeat(500) + 'T'.repeat(100);
    const { text, snipped } = truncateMiddle(content);
    const store = new ObservationStore();
    store.store('c1', content);
    const info = parseTruncationMarker(text)!;
    const span = store.recall('c1', info.snippedStart, info.snippedEnd - info.snippedStart);
    expect(span.text).toBe('M'.repeat(500));
    expect(span.length).toBe(500);
    expect(span.has_more).toBe(false);
  });
});

describe('needle straddling a snip boundary', () => {
  it('a needle straddling the head boundary is not partially matched, and is recovered by recall', () => {
    const needle = formatNeedle('key1', 'secret42');
    // place the needle so it crosses the head/middle boundary at cp 400
    const needleStart = DEFAULT_HEAD_CP - Math.floor(codePointLength(needle) / 2);
    const cps = codePoints('f'.repeat(SIM_OUTPUT_CP));
    cps.splice(needleStart, 0, ...codePoints(needle));
    const content = cps.join('');

    const { text } = truncateMiddle(content);
    // partial needle visible in the head — must NOT yield a bogus value
    expect(findNeedle(text, 'key1')).toBeNull();

    const store = new ObservationStore();
    store.store('c1', content);
    const run = needDrivenPolicy({
      callId: 'c1',
      truncatedText: text,
      store,
      key: 'key1',
      maxSteps: 6,
    });
    expect(run.answer).toBe('secret42');
    expect(run.toolCalls.length).toBeGreaterThanOrEqual(1);
    expect(run.steps).toBeLessThanOrEqual(6);
  });

  it('a needle fully inside the snipped middle is invisible and recovered from snippedStart', () => {
    const needle = formatNeedle('key2', 'midval');
    const pos = DEFAULT_HEAD_CP + 10;
    const cps = codePoints('f'.repeat(SIM_OUTPUT_CP));
    cps.splice(pos, 0, ...codePoints(needle));
    const content = cps.join('');
    const { text } = truncateMiddle(content);
    expect(findNeedle(text, 'key2')).toBeNull();

    const store = new ObservationStore();
    store.store('c1', content);
    const run = needDrivenPolicy({
      callId: 'c1',
      truncatedText: text,
      store,
      key: 'key2',
      maxSteps: 6,
    });
    expect(run.answer).toBe('midval');
    // first recall starts at the snipped span start, not at the tail
    expect(run.toolCalls[0].args.offset).toBe(DEFAULT_HEAD_CP);
  });
});

describe('policies', () => {
  function setup(position: 'head' | 'middle' | 'tail' | 'distractor', id = 0) {
    const task = { id, key: `key${id}`, value: `val${id}`, position };
    const rng = () => 0.42; // deterministic filler
    const content = buildOutput(task, rng);
    const store = new ObservationStore();
    store.store(`call_${id}`, content);
    const { text } = truncateMiddle(content);
    return { task, store, text, callId: `call_${id}` };
  }

  it('need-driven makes zero recall calls when the fact is visible in the head', () => {
    const { task, store, text, callId } = setup('head');
    const run = needDrivenPolicy({ callId, truncatedText: text, store, key: task.key, maxSteps: 6 });
    expect(run.answer).toBe(task.value);
    expect(run.toolCalls).toHaveLength(0);
    expect(run.steps).toBe(1);
  });

  it('need-driven makes zero recall calls for a distractor (fact visible in tail, decoy omitted)', () => {
    const { task, store, text, callId } = setup('distractor');
    const run = needDrivenPolicy({ callId, truncatedText: text, store, key: task.key, maxSteps: 6 });
    expect(run.answer).toBe(task.value);
    expect(run.toolCalls).toHaveLength(0);
  });

  it('auto-tail wastes recall calls even when the fact is already visible', () => {
    const { task, store, text, callId } = setup('head');
    const run = autoTailPolicy({ callId, truncatedText: text, store, key: task.key, maxSteps: 6 });
    expect(run.answer).toBe(task.value);
    expect(run.toolCalls.length).toBeGreaterThanOrEqual(1);
    expect(run.steps).toBeGreaterThan(1);
  });

  it('auto-tail cannot recover a middle needle (fetches the wrong region)', () => {
    const { task, store, text, callId } = setup('middle');
    const run = autoTailPolicy({ callId, truncatedText: text, store, key: task.key, maxSteps: 6 });
    expect(run.answer).toBeNull();
    // it paged the tail: first offset is at/after snippedEnd
    expect(run.toolCalls[0].args.offset).toBeGreaterThanOrEqual(
      SIM_OUTPUT_CP - DEFAULT_TAIL_CP,
    );
  });

  it('need-driven recovers a middle needle within the step budget', () => {
    const { task, store, text, callId } = setup('middle');
    const run = needDrivenPolicy({ callId, truncatedText: text, store, key: task.key, maxSteps: 6 });
    expect(run.answer).toBe(task.value);
    expect(run.steps).toBeLessThanOrEqual(6);
  });

  it('both policies only ever call the registered recall tool, never read_offloaded', () => {
    for (const policy of [autoTailPolicy, needDrivenPolicy]) {
      for (const position of ['head', 'middle', 'tail', 'distractor'] as const) {
        const { task, store, text, callId } = setup(position);
        const run = policy({ callId, truncatedText: text, store, key: task.key, maxSteps: 6 });
        for (const call of run.toolCalls) {
          expect(call.tool).toBe(RECALL_TOOL_NAME);
          expect(call.tool).not.toBe(FORBIDDEN_ALIAS);
          expect(call.args.limit).toBe(RECALL_WINDOW_CP);
        }
      }
    }
  });
});

describe('benchmark: 200 synthetic tasks, needle at head/middle/tail, 20% distractors', () => {
  const result = runBenchmark(200, 1234, 6);

  it('runs the full task set deterministically', () => {
    expect(result.taskCount).toBe(200);
    expect(result.autoTail.total).toBe(200);
    expect(result.needDriven.total).toBe(200);
    // deterministic: same seed, same results
    const again = runBenchmark(200, 1234, 6);
    expect(again).toEqual(result);
  });

  it('covers all positions including distractors', () => {
    const counts = Object.values(result.byPosition).reduce((s, p) => s + p.count, 0);
    expect(counts).toBe(200);
    expect(result.byPosition.distractor.count).toBeGreaterThanOrEqual(30); // ~20%
    expect(result.byPosition.middle.count).toBeGreaterThan(0);
  });

  it('need-driven reaches equal or higher correctness than auto-tail', () => {
    expect(result.needDriven.correct).toBeGreaterThanOrEqual(result.autoTail.correct);
  });

  it('need-driven recovers every middle needle; auto-tail recovers none', () => {
    const mid = result.byPosition.middle;
    expect(mid.needDriven).toBe(mid.count);
    expect(mid.autoTail).toBe(0);
  });

  it('need-driven uses strictly fewer average steps than auto-tail', () => {
    expect(result.needDriven.avgSteps).toBeLessThan(result.autoTail.avgSteps);
  });

  it('need-driven issues fewer recall calls overall', () => {
    expect(result.needDriven.recallCalls).toBeLessThan(result.autoTail.recallCalls);
  });
});

describe('task generation sanity', () => {
  it('generates the requested number of tasks with unique keys', () => {
    const tasks = generateTasks(50, 99);
    expect(tasks).toHaveLength(50);
    expect(new Set(tasks.map((t) => t.key)).size).toBe(50);
  });
});
