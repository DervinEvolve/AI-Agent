import { describe, it, expect } from 'vitest';
import {
  ObservationStore,
  RECALL_TOOL_NAME,
  FORBIDDEN_ALIAS,
  codePointLength,
  codePoints,
} from '../cap_need_driven_recall';

describe('need-driven recall: tool naming and code-point accounting', () => {
  it('registers the recall tool under its real name, not the spec alias', () => {
    expect(RECALL_TOOL_NAME).toBe('recall');
    expect(FORBIDDEN_ALIAS).toBe('read_offloaded');
    expect(RECALL_TOOL_NAME).not.toBe(FORBIDDEN_ALIAS);
  });

  it('counts astral-plane characters as single code points', () => {
    // 2 BMP chars + 1 emoji (surrogate pair) + 1 BMP char = 4 code points,
    // 5 UTF-16 code units.
    const s = 'a😀z';
    expect(codePointLength(s)).toBe(3);
    expect(codePoints(s)).toEqual(['a', '😀', 'z']);
    expect(s.length).toBe(4); // sanity: UTF-16 units differ from code points
  });
});

describe('ObservationStore recall: tiling, clamping, and boundaries', () => {
  it('tiles the whole observation with fixed windows: no gaps, no overlaps', () => {
    const store = new ObservationStore();
    const text = 'abcdefghijklmnopqrstuvwxyz'; // 26 code points
    store.store('tile', text);
    let offset = 0;
    let collected = '';
    let windows = 0;
    for (;;) {
      const slice = store.recall('tile', offset, 5);
      expect(slice.offset).toBe(offset);
      // each window is contiguous with the previous one
      collected += slice.text;
      offset += slice.length;
      windows += 1;
      if (!slice.has_more) break;
      expect(windows).toBeLessThan(20); // guard against infinite loop
    }
    expect(offset).toBe(26);
    expect(collected).toBe(text);
    // 26 / 5 -> 5 full windows + 1 final window of 1
    expect(windows).toBe(6);
  });

  it('clamps windows that run past the end of the observation', () => {
    const store = new ObservationStore();
    store.store('c', '12345678');
    const slice = store.recall('c', 6, 100);
    expect(slice.text).toBe('78');
    expect(slice.length).toBe(2);
    expect(slice.has_more).toBe(false);
  });

  it('returns an empty window for offsets at or past the end', () => {
    const store = new ObservationStore();
    store.store('c', '12345678');
    for (const offset of [8, 9, 100]) {
      const slice = store.recall('c', offset, 4);
      expect(slice.text).toBe('');
      expect(slice.length).toBe(0);
      expect(slice.has_more).toBe(false);
    }
  });

  it('slices never split surrogate pairs at any offset/limit combination', () => {
    const store = new ObservationStore();
    // 6 emoji = 6 code points, 12 UTF-16 units
    const emoji = '😀😀😀😀😀😀';
    store.store('e', emoji);
    for (let offset = 0; offset < 6; offset++) {
      for (let limit = 1; limit <= 6; limit++) {
        const slice = store.recall('e', offset, limit);
        // every returned slice must be a whole number of emoji
        expect(slice.length).toBe(Math.min(limit, 6 - offset));
        expect(slice.text).toBe(emoji.slice(offset * 2, (offset + slice.length) * 2));
        expect(slice.text.length % 2).toBe(0);
      }
    }
  });

  it('keeps observations isolated per call_id', () => {
    const store = new ObservationStore();
    store.store('a', 'AAAA');
    store.store('b', 'BBBBBBBB');
    expect(store.recall('a', 0, 4).text).toBe('AAAA');
    expect(store.recall('b', 4, 4).text).toBe('BBBB');
    expect(store.recall('a', 2, 2).text).toBe('AA');
    expect(store.recall('b', 0, 4).total).toBe(8);
    expect(store.recall('a', 0, 4).total).toBe(4);
  });

  it('reconstructs mixed text exactly by walking windows of varying size', () => {
    const store = new ObservationStore();
    // mix BMP, astral, and combining sequences
    const parts = ['ab', '😀', 'cd', '😀', 'é'.normalize('NFC'), '😀😀'];
    const text = parts.join('');
    store.store('mix', text);
    const total = codePointLength(text);
    let offset = 0;
    let collected = '';
    let step = 0;
    const limits = [3, 1, 7, 2];
    for (;;) {
      const limit = limits[step % limits.length];
      const slice = store.recall('mix', offset, limit);
      collected = collected + slice.text;
      offset += slice.length;
      step += 1;
      if (!slice.has_more) break;
      expect(step).toBeLessThan(50);
    }
    expect(offset).toBe(total);
    expect(codePoints(collected)).toEqual(codePoints(text));
  });
});
