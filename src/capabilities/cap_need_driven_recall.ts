/**
 * cap_need_driven_recall — need-driven recovery of middle-snipped tool output.
 *
 * Replaces the spec rule "automatically revise the plan to insert a recall step
 * fetching the missing tail via read_offloaded", which (a) names a tool that is
 * not registered (the registered tool is `recall`), (b) assumes the omitted
 * region is the tail even though truncation is middle-snipping (head + marker
 * + tail), and (c) always fetches, contradicting the recall semantics of
 * fetching only what is needed.
 *
 * This module provides, purely and deterministically:
 *  - middle-snipping truncation with a marker carrying the omitted code-point
 *    span [snipped_start, snipped_end),
 *  - an ObservationStore with `recall(call_id, offset, limit)` using
 *    code-point offsets (so slices never split surrogate pairs),
 *  - two policies: the literal spec rule (auto_tail) and the need-driven
 *    rule, plus a 200-task synthetic benchmark comparing them.
 *
 * Offsets are CODE-POINT offsets (not byte offsets): every slice boundary
 * lands on a code-point boundary by construction, which is the boundary-
 * snapping guarantee the reference implementation achieves for byte offsets.
 */

export const RECALL_TOOL_NAME = 'recall';
/** Unregistered alias the spec rule names; never emitted by our policies. */
export const FORBIDDEN_ALIAS = 'read_offloaded';

export const DEFAULT_HEAD_CP = 400;
export const DEFAULT_TAIL_CP = 300;
export const RECALL_WINDOW_CP = 500;
export const BENCHMARK_MAX_STEPS = 6;

/* ------------------------------------------------------------------ */
/* Code-point helpers                                                  */
/* ------------------------------------------------------------------ */

export function codePoints(s: string): string[] {
  return Array.from(s);
}

export function codePointLength(s: string): number {
  return codePoints(s).length;
}

/* ------------------------------------------------------------------ */
/* Truncation: middle-snip with a self-describing marker               */
/* ------------------------------------------------------------------ */

export interface TruncationInfo {
  /** Inclusive code-point start of the omitted span. */
  snippedStart: number;
  /** Exclusive code-point end of the omitted span. */
  snippedEnd: number;
}

export interface TruncatedObservation {
  text: string;
  snipped: TruncationInfo | null;
}

export function formatTruncationMarker(info: TruncationInfo): string {
  return `<<snip start=${info.snippedStart} end=${info.snippedEnd}>>`;
}

const MARKER_RE = /<<snip start=(\d+) end=(\d+)>>/;

/** Parse the snipped span from a truncated observation. Null if untruncated. */
export function parseTruncationMarker(text: string): TruncationInfo | null {
  const m = MARKER_RE.exec(text);
  if (!m) return null;
  const snippedStart = Number(m[1]);
  const snippedEnd = Number(m[2]);
  if (snippedEnd <= snippedStart) return null;
  return { snippedStart, snippedEnd };
}

/**
 * Middle-snip: keep the first headCp and last tailCp code points, replace the
 * middle with a marker carrying the omitted code-point span. Content shorter
 * than head+tail is returned untruncated with snipped=null.
 */
export function truncateMiddle(
  content: string,
  headCp: number = DEFAULT_HEAD_CP,
  tailCp: number = DEFAULT_TAIL_CP,
): TruncatedObservation {
  if (
    !Number.isInteger(headCp) || headCp < 0 ||
    !Number.isInteger(tailCp) || tailCp < 0
  ) {
    throw new TypeError('headCp and tailCp must be non-negative integers');
  }
  const cps = codePoints(content);
  if (cps.length <= headCp + tailCp) return { text: content, snipped: null };
  const snippedStart = headCp;
  const snippedEnd = cps.length - tailCp;
  const text =
    cps.slice(0, snippedStart).join('') +
    formatTruncationMarker({ snippedStart, snippedEnd }) +
    cps.slice(snippedEnd).join('');
  return { text, snipped: { snippedStart, snippedEnd } };
}

/* ------------------------------------------------------------------ */
/* ObservationStore with recall(call_id, offset, limit)                */
/* ------------------------------------------------------------------ */

export interface RecallSlice {
  text: string;
  offset: number;
  /** Actual code points returned — advance the offset by THIS, not by limit. */
  length: number;
  has_more: boolean;
  total: number;
}

export interface ToolCallRecord {
  tool: string;
  args: { call_id: string; offset: number; limit: number };
}

export class ObservationStore {
  private readonly observations = new Map<string, string>();

  store(callId: string, content: string): void {
    this.observations.set(callId, content);
  }

  get(callId: string): string | undefined {
    return this.observations.get(callId);
  }

  /**
   * Read a code-point window of a stored observation. Offsets are code-point
   * offsets, so a slice never splits a surrogate pair. `length` is the number
   * of code points actually returned (shorter than `limit` at the end).
   */
  recall(callId: string, offset: number, limit: number): RecallSlice {
    if (!Number.isInteger(offset) || offset < 0) {
      throw new TypeError('offset must be an integer >= 0');
    }
    if (!Number.isInteger(limit) || limit < 1) {
      throw new TypeError('limit must be an integer >= 1');
    }
    const content = this.observations.get(callId);
    if (content === undefined) {
      throw new Error(`unknown call_id: ${callId}`);
    }
    const cps = codePoints(content);
    const slice = cps.slice(offset, offset + limit);
    return {
      text: slice.join(''),
      offset,
      length: slice.length,
      has_more: offset + limit < cps.length,
      total: cps.length,
    };
  }
}

/* ------------------------------------------------------------------ */
/* Needle extraction                                                   */
/* ------------------------------------------------------------------ */

/**
 * Facts are embedded as `<<KEY=VALUE>>`. The closing sentinel means a needle
 * straddling a snip boundary is NOT matched by a partial prefix — the policy
 * must recall to recover it, and cannot hallucinate a truncated value.
 */
export function formatNeedle(key: string, value: string): string {
  return `<<${key}=${value}>>`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function findNeedle(text: string, key: string): string | null {
  const re = new RegExp(`<<${escapeRegExp(key)}=([^>]+)>>`);
  const m = re.exec(text);
  return m ? m[1] : null;
}

/* ------------------------------------------------------------------ */
/* Policies                                                            */
/* ------------------------------------------------------------------ */

export interface PolicyInput {
  callId: string;
  truncatedText: string;
  store: ObservationStore;
  /** The fact the pending plan step depends on. */
  key: string;
  maxSteps: number;
}

export interface PolicyRunResult {
  answer: string | null;
  /** Every step counts, including the initial observation step. */
  steps: number;
  toolCalls: ToolCallRecord[];
}

/**
 * The spec rule, followed literally: on ANY truncation marker, insert recall
 * steps fetching the missing TAIL (from snippedEnd forward) via the alias it
 * names. It fetches even when nothing is needed, and never looks at the
 * snipped middle — so a middle needle is unrecoverable under this rule.
 * We route its fetches through the registered `recall` tool so the comparison
 * isolates the POLICY difference, not the nonexistent-tool difference.
 */
export function autoTailPolicy(input: PolicyInput): PolicyRunResult {
  const { callId, truncatedText, store, key, maxSteps } = input;
  let steps = 1; // initial observation
  const toolCalls: ToolCallRecord[] = [];
  let fetched = '';
  const marker = parseTruncationMarker(truncatedText);

  if (marker) {
    // "fetching the missing tail": start at the end of the snip, page forward.
    let offset = marker.snippedEnd;
    while (steps < maxSteps) {
      const slice = store.recall(callId, offset, RECALL_WINDOW_CP);
      toolCalls.push({ tool: RECALL_TOOL_NAME, args: { call_id: callId, offset, limit: RECALL_WINDOW_CP } });
      steps += 1;
      fetched += slice.text;
      offset += slice.length; // advance by returned length
      if (!slice.has_more) break;
    }
  }

  const answer = findNeedle(truncatedText, key) ?? findNeedle(fetched, key);
  return { answer, steps, toolCalls };
}

/**
 * Need-driven rule: no auto-fetch. If the needed fact is visible in the
 * retained head or tail, answer with zero recall calls. Only when the fact is
 * missing AND a truncation marker is present does it insert recall steps,
 * starting at snippedStart (the omitted MIDDLE), advancing by the returned
 * slice length, stopping as soon as the fact is found or the budget is hit.
 */
export function needDrivenPolicy(input: PolicyInput): PolicyRunResult {
  const { callId, truncatedText, store, key, maxSteps } = input;
  let steps = 1; // initial observation
  const toolCalls: ToolCallRecord[] = [];

  const visible = findNeedle(truncatedText, key);
  if (visible !== null) {
    return { answer: visible, steps, toolCalls };
  }

  const marker = parseTruncationMarker(truncatedText);
  if (!marker) return { answer: null, steps, toolCalls };

  let offset = marker.snippedStart;
  let fetched = '';
  let answer: string | null = null;
  while (steps < maxSteps) {
    const slice = store.recall(callId, offset, RECALL_WINDOW_CP);
    toolCalls.push({ tool: RECALL_TOOL_NAME, args: { call_id: callId, offset, limit: RECALL_WINDOW_CP } });
    steps += 1;
    fetched += slice.text;
    offset += slice.length; // advance by returned length
    const found = findNeedle(fetched, key);
    if (found !== null) {
      answer = found;
      break; // stop as soon as the needed fact is found
    }
    if (!slice.has_more) break;
  }
  return { answer, steps, toolCalls };
}

/* ------------------------------------------------------------------ */
/* Synthetic benchmark                                                 */
/* ------------------------------------------------------------------ */

export type NeedlePosition = 'head' | 'middle' | 'tail' | 'distractor';

export interface SimTask {
  id: number;
  key: string;
  value: string;
  position: NeedlePosition;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FILLER_WORDS = [
  'alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot',
  'golf', 'hotel', 'india', 'juliet', 'kilo', 'lima',
];

function makeFiller(cp: number, rng: () => number): string {
  const out: string[] = [];
  while (out.length < cp) {
    if (out.length > 0) out.push(' ');
    const w = FILLER_WORDS[Math.floor(rng() * FILLER_WORDS.length)];
    for (const ch of w) out.push(ch);
  }
  out.length = cp;
  return out.join('');
}

export const SIM_OUTPUT_CP = 3000;

/**
 * Build the full (untruncated) tool output for a task. The needle is placed
 * at the head (visible), the middle of the snipped span (omitted), the tail
 * (visible), or — for distractor tasks — in the tail while a decoy key sits in
 * the omitted middle (the task needs nothing from the omitted span).
 */
export function buildOutput(task: SimTask, rng: () => number, outputCp = SIM_OUTPUT_CP): string {
  const filler = makeFiller(outputCp, rng);
  const cps = codePoints(filler);
  const snippedStart = DEFAULT_HEAD_CP;
  const snippedEnd = cps.length - DEFAULT_TAIL_CP;

  let needlePos: number;
  let extra: string | null = null;
  switch (task.position) {
    case 'head':
      needlePos = 100;
      break;
    case 'middle':
      needlePos = Math.floor((snippedStart + snippedEnd) / 2);
      break;
    case 'tail':
      needlePos = snippedEnd + 50;
      break;
    case 'distractor':
      needlePos = snippedEnd + 50;
      extra = formatNeedle(`decoy_${task.key}`, `junk${task.id}`);
      break;
  }

  const needleCps = codePoints(formatNeedle(task.key, task.value));
  cps.splice(needlePos, 0, ...needleCps);
  if (extra) {
    cps.splice(Math.floor((snippedStart + snippedEnd) / 2), 0, ...codePoints(extra));
  }
  return cps.join('');
}

export function generateTasks(count = 200, seed = 1234): SimTask[] {
  const rng = mulberry32(seed);
  const tasks: SimTask[] = [];
  for (let i = 0; i < count; i++) {
    const roll = rng();
    let position: NeedlePosition;
    if (roll < 0.2) {
      position = 'distractor'; // 20% distractors
    } else {
      const r = rng();
      position = r < 1 / 3 ? 'head' : r < 2 / 3 ? 'middle' : 'tail';
    }
    const value = `v${i.toString(36)}${Math.floor(rng() * 1e6).toString(36)}`;
    tasks.push({ id: i, key: `key${i}`, value, position });
  }
  return tasks;
}

export interface PolicyScore {
  correct: number;
  total: number;
  avgSteps: number;
  recallCalls: number;
}

export interface BenchmarkResult {
  taskCount: number;
  maxSteps: number;
  autoTail: PolicyScore;
  needDriven: PolicyScore;
  /** Per-position correctness breakdown. */
  byPosition: Record<NeedlePosition, { autoTail: number; needDriven: number; count: number }>;
}

function scorePolicy(
  policy: (input: PolicyInput) => PolicyRunResult,
  tasks: SimTask[],
  seed: number,
  maxSteps: number,
): { score: PolicyScore; perTask: Map<number, boolean> } {
  const rng = mulberry32(seed);
  let correct = 0;
  let steps = 0;
  let recallCalls = 0;
  const perTask = new Map<number, boolean>();
  for (const task of tasks) {
    const store = new ObservationStore();
    const callId = `call_${task.id}`;
    const content = buildOutput(task, rng);
    store.store(callId, content);
    const { text } = truncateMiddle(content);
    const run = policy({ callId, truncatedText: text, store, key: task.key, maxSteps });
    const ok = run.answer === task.value;
    if (ok) correct += 1;
    steps += run.steps;
    recallCalls += run.toolCalls.length;
    perTask.set(task.id, ok);
  }
  return {
    score: {
      correct,
      total: tasks.length,
      avgSteps: steps / Math.max(tasks.length, 1),
      recallCalls,
    },
    perTask,
  };
}

/**
 * Run the 200-task benchmark (deterministic: fixed seed, fresh RNG per policy
 * so both policies see byte-identical observations). This is the harness the
 * contribution specifies; the results object is the `results.json` payload.
 */
export function runBenchmark(
  taskCount = 200,
  seed = 1234,
  maxSteps = BENCHMARK_MAX_STEPS,
): BenchmarkResult {
  const tasks = generateTasks(taskCount, seed);
  const auto = scorePolicy(autoTailPolicy, tasks, seed, maxSteps);
  const need = scorePolicy(needDrivenPolicy, tasks, seed, maxSteps);

  const positions: NeedlePosition[] = ['head', 'middle', 'tail', 'distractor'];
  const byPosition = {} as Record<NeedlePosition, { autoTail: number; needDriven: number; count: number }>;
  for (const pos of positions) {
    const subset = tasks.filter((t) => t.position === pos);
    byPosition[pos] = {
      count: subset.length,
      autoTail: subset.filter((t) => auto.perTask.get(t.id) === true).length,
      needDriven: subset.filter((t) => need.perTask.get(t.id) === true).length,
    };
  }

  return {
    taskCount,
    maxSteps,
    autoTail: auto.score,
    needDriven: need.score,
    byPosition,
  };
}
