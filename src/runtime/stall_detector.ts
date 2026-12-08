/**
 * stall_detector — runtime-owned, advisory-only stall detection.
 *
 * Fires after every tool call that completes WITHOUT failure (failures belong
 * to the recovery slot). Fingerprints each non-failing call as
 *   (tool, canonical-JSON args, sha256(output))
 * and raises an advisory 'stall' marker when either:
 *   (a) exact_repeat: the same fingerprint has been seen more than
 *       `maxRepeat` (default 2) times; or
 *   (b) no_new_info: `window` (default 4) consecutive observations each
 *       contribute zero previously-unseen info keys (passage_ids,
 *       (call_id, offset) pairs, path+mtime, ...).
 *
 * The same tool+args with a DIFFERENT output hash is not a repeat — a file
 * changed by edit_file or a reconciliation status moving pending->recorded
 * stays legitimate progress.
 *
 * Guarantees:
 *  - advisory only: never resets budgets (max_steps), never mutates
 *    recovery-slot state, never grants authority or permissions;
 *  - fails open: any internal exception is swallowed and reported as
 *    stalled=false;
 *  - whitespace collapsing in string args is recorded in the trace, never
 *    applied silently.
 */

import { createHash } from 'node:crypto';

export type StallReason = 'exact_repeat' | 'no_new_info';

export interface StallResult {
  stalled: boolean;
  reason: StallReason | null;
  /** occurrences of the current fingerprint (exact_repeat) or the length of
   *  the current zero-new-info streak (no_new_info); 0 when not stalled. */
  repeat_count: number;
}

export interface StallTraceEvent {
  type: 'stall.observe';
  tool: string;
  fingerprint: string;
  new_info_keys: number;
  stalled: boolean;
  reason: StallReason | null;
  /** present when whitespace normalization altered a string arg */
  normalized_args?: string;
}

export interface StallMarker {
  kind: 'stall';
  reason: StallReason;
  repeat_count: number;
  message: string;
}

export interface StallDetectorOptions {
  /** max allowed occurrences of an identical fingerprint (default 2). */
  maxRepeat?: number;
  /** consecutive zero-new-info observations before no_new_info (default 4). */
  window?: number;
}

export interface ObserveOptions {
  /** Info keys extracted from the output by the caller (passage ids,
   * call_id+offset pairs, path+mtime, ...). Empty/undefined = no new info. */
  newInfoKeys?: readonly string[];
}

/** Collapse runs of whitespace in a string to single spaces, trimmed. */
function collapseWhitespace(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/**
 * Canonicalize tool args: JSON with sorted keys and compact separators,
 * after collapsing whitespace inside string values. Returns the canonical
 * string plus the original arg string IF normalization changed something
 * (so the runtime can record it in the trace; never silent).
 */
export function canonicalizeArgs(
  args: unknown,
): { canonical: string; normalizedFrom: string | null } {
  const transform = (value: unknown): unknown => {
    if (typeof value === 'string') return collapseWhitespace(value);
    if (Array.isArray(value)) return value.map(transform);
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(value as Record<string, unknown>).sort()) {
        out[key] = transform((value as Record<string, unknown>)[key]);
      }
      return out;
    }
    return value;
  };
  const canonical = JSON.stringify(transform(args));
  const original = JSON.stringify(args);
  return { canonical, normalizedFrom: canonical === original ? null : original };
}

/** Stable sha256 hex digest of the serialized output. */
export function hashOutput(output: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(output ?? null))
    .digest('hex');
}

export class StallDetector {
  private readonly maxRepeat: number;
  private readonly window: number;
  private fingerprints = new Map<string, number>();
  private seenInfoKeys = new Set<string>();
  private zeroNewInfoStreak = 0;
  readonly trace: StallTraceEvent[] = [];

  constructor(options: StallDetectorOptions = {}) {
    this.maxRepeat = Math.max(1, options.maxRepeat ?? 2);
    this.window = Math.max(1, options.window ?? 4);
  }

  /**
   * Observe one non-failing tool call. Pure bookkeeping, advisory output.
   * Never throws: internal errors fail open to stalled=false.
   */
  observe(tool: string, args: unknown, output: unknown, options: ObserveOptions = {}): StallResult {
    let result: StallResult = { stalled: false, reason: null, repeat_count: 0 };
    let fingerprint = '';
    let newInfoCount = 0;
    let normalizedFrom: string | null = null;

    try {
      const canon = canonicalizeArgs(args);
      normalizedFrom = canon.normalizedFrom;
      fingerprint = `${tool}::${canon.canonical}::${hashOutput(output)}`;

      const count = (this.fingerprints.get(fingerprint) ?? 0) + 1;
      this.fingerprints.set(fingerprint, count);

      const newKeys = options.newInfoKeys ?? [];
      let fresh = 0;
      for (const key of newKeys) {
        if (!this.seenInfoKeys.has(key)) {
          this.seenInfoKeys.add(key);
          fresh += 1;
        }
      }
      newInfoCount = fresh;
      this.zeroNewInfoStreak = fresh > 0 ? 0 : this.zeroNewInfoStreak + 1;

      if (count > this.maxRepeat) {
        result = { stalled: true, reason: 'exact_repeat', repeat_count: count };
      } else if (this.zeroNewInfoStreak >= this.window) {
        result = {
          stalled: true,
          reason: 'no_new_info',
          repeat_count: this.zeroNewInfoStreak,
        };
      }
    } catch {
      // Fail open: detector problems must never break the turn loop.
      result = { stalled: false, reason: null, repeat_count: 0 };
    }

    const event: StallTraceEvent = {
      type: 'stall.observe',
      tool,
      fingerprint,
      new_info_keys: newInfoCount,
      stalled: result.stalled,
      reason: result.reason,
    };
    if (normalizedFrom !== null) event.normalized_args = normalizedFrom;
    this.trace.push(event);

    return result;
  }

  /**
   * Build the advisory marker to inject into the next turn's context. The
   * next turn must change approach (different tool or materially different
   * args) or finalize with what it has. Carries no authority.
   */
  marker(result: StallResult): StallMarker | null {
    if (!result.stalled || !result.reason) return null;
    const detail =
      result.reason === 'exact_repeat'
        ? `the same tool call (tool, args, and output) has now repeated ${result.repeat_count} times`
        : `${result.repeat_count} consecutive steps added no new information`;
    return {
      kind: 'stall',
      reason: result.reason,
      repeat_count: result.repeat_count,
      message:
        `ADVISORY (stall): ${detail}. ` +
        'Change approach (different tool or materially different arguments) or finalize with the evidence you have. ' +
        'This marker is advisory only: it does not reset budgets or grant any authority.',
    };
  }

  /** Number of observations processed (for tests / metrics). */
  get observations(): number {
    return this.trace.length;
  }
}

export interface SimulatedCall {
  tool: string;
  args: unknown;
  output: unknown;
  newInfoKeys?: readonly string[];
}

export interface SimulateResult {
  /** index (0-based) of the first stalled observation, or -1. */
  stalledAt: number;
  stepsUsed: number;
  result: StallResult;
  trace: StallTraceEvent[];
}

/**
 * Run a trace of simulated calls through a fresh detector. Returns the step
 * at which the stall first fired (or -1) — used to measure wasted steps on
 * looping traces vs. false positives on progressing traces.
 */
export function simulate(
  calls: readonly SimulatedCall[],
  options: StallDetectorOptions = {},
): SimulateResult {
  const detector = new StallDetector(options);
  for (let i = 0; i < calls.length; i++) {
    const c = calls[i];
    const result = detector.observe(c.tool, c.args, c.output, {
      newInfoKeys: c.newInfoKeys,
    });
    if (result.stalled) {
      return { stalledAt: i, stepsUsed: i + 1, result, trace: detector.trace };
    }
  }
  return {
    stalledAt: -1,
    stepsUsed: calls.length,
    result: { stalled: false, reason: null, repeat_count: 0 },
    trace: detector.trace,
  };
}
