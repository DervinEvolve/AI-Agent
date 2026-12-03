/** Metadata-only provenance storage. This is not an authorization gate. */
export type OversightPhase = 'proposed' | 'refused' | 'started' | 'settled' | 'unknown';
export type OversightOutcome = 'success' | 'failure' | 'unknown';

export interface OversightTraceInput {
  seq: number;
  turn: number;
  callId: string;
  toolName: string;
  argumentDigest: string;
  phase: OversightPhase;
  outcome?: OversightOutcome;
}

export interface OversightTraceRecord extends OversightTraceInput {
  taskDigest: string;
  policyDigest: string;
}

export interface OversightTraceSnapshot {
  records: OversightTraceRecord[];
  total: number;
  omitted: number;
  traceComplete: boolean;
  detectorCoverageComplete: boolean;
  unavailable: boolean;
  attempted: number;
  dispatched: number;
  refused: number;
  unresolved: Array<{ callId: string; disposition: 'started' | 'unknown' }>;
  unresolvedOmitted: number;
}

const DIGEST = /^[a-f0-9]{64}$/;
const PHASES = new Set(['proposed', 'refused', 'started', 'settled', 'unknown']);
const OUTCOMES = new Set(['success', 'failure', 'unknown']);
const increment = (n: number): number => Math.min(Number.MAX_SAFE_INTEGER, n + 1);
const identifier = (s: unknown): s is string =>
  typeof s === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(s);

/**
 * Sequential, runtime-owned trace accumulator with first-N retention.
 * Call identifiers must be runtime-generated opaque identifiers, never user text.
 * Inputs are projected onto an explicit allowlist; extra properties are not retained.
 * Invalid lifecycle events invalidate coverage rather than inventing executions.
 * Unknown operations remain unresolved after subsequent proposals.
 */
export class OversightTrace {
  private readonly records: OversightTraceRecord[] = [];
  private total = 0;
  private omitted = 0;
  private attempted = 0;
  private dispatched = 0;
  private refused = 0;
  private lastSequence = 0;
  private lastTurn = 0;
  private complete = true;
  private active?: { callId: string; toolName: string; digest: string; phase: 'proposed' | 'started' };
  private readonly unknown: Array<{ callId: string; disposition: 'unknown' }> = [];
  private unknownOmitted = 0;

  constructor(
    private readonly taskDigest: string,
    private readonly policyDigest: string,
    private readonly mode: 'observe' | 'enforce' = 'observe',
    private readonly maxRecords = 256,
    private readonly maxUnresolved = 64,
  ) {
    if (!DIGEST.test(taskDigest) || !DIGEST.test(policyDigest)) throw new Error('oversight_invalid_digest');
    if (mode !== 'observe' && mode !== 'enforce') throw new Error('oversight_invalid_mode');
    for (const [value, maximum] of [[maxRecords, 2048], [maxUnresolved, 128]]) {
      if (!Number.isInteger(value) || value < 1 || value > maximum) throw new Error('oversight_invalid_bound');
    }
  }

  /** Explicitly record an internal tap failure; never use this for retention overflow. */
  markUnavailable(): void {
    this.complete = false;
  }

  /** Returns false on invalid internal input. No exception or input text enters the trace. */
  append(input: OversightTraceInput): boolean {
    try {
      if (!this.complete) return false;
      // Read once: accessors on an invalid caller object cannot change validation vs storage.
      const { seq, turn, callId, toolName, argumentDigest, phase, outcome } = input;
      if (!Number.isSafeInteger(seq) || seq !== this.lastSequence + 1 ||
          !Number.isSafeInteger(turn) || turn < this.lastTurn || turn < 0 ||
          !identifier(callId) || !identifier(toolName) || !DIGEST.test(argumentDigest) ||
          !PHASES.has(phase) || (outcome !== undefined && !OUTCOMES.has(outcome))) {
        throw new Error('invalid_record');
      }
      if ((phase === 'settled' && outcome === undefined) ||
          (phase !== 'settled' && phase !== 'unknown' && outcome !== undefined) ||
          (phase === 'unknown' && outcome !== undefined && outcome !== 'unknown')) {
        throw new Error('invalid_outcome');
      }
      if (phase === 'proposed') {
        if (this.active) throw new Error('overlapping_proposal');
      } else {
        const a = this.active;
        if (!a || a.callId !== callId || a.toolName !== toolName || a.digest !== argumentDigest ||
            ((phase === 'refused' || phase === 'started') ? a.phase !== 'proposed' : a.phase !== 'started')) {
          throw new Error('invalid_transition');
        }
      }
      const record: OversightTraceRecord = {
        seq, turn, callId, toolName, argumentDigest, phase,
        taskDigest: this.taskDigest, policyDigest: this.policyDigest,
        ...(outcome === undefined ? {} : { outcome }),
      };
      this.lastSequence = seq;
      this.lastTurn = turn;
      this.total = increment(this.total);
      if (phase === 'proposed') {
        this.attempted = increment(this.attempted);
        this.active = { callId, toolName, digest: argumentDigest, phase };
      } else if (phase === 'started') {
        this.dispatched = increment(this.dispatched);
        this.active = { callId, toolName, digest: argumentDigest, phase };
      } else {
        if (phase === 'refused') this.refused = increment(this.refused);
        if (phase === 'unknown') {
          if (this.unknown.length < this.maxUnresolved) this.unknown.push({ callId, disposition: 'unknown' });
          else this.unknownOmitted = increment(this.unknownOmitted);
        }
        this.active = undefined;
      }
      if (this.records.length < this.maxRecords) this.records.push(record);
      else this.omitted = increment(this.omitted);
      return true;
    } catch {
      this.markUnavailable();
      return false;
    }
  }

  snapshot(): OversightTraceSnapshot {
    const unresolved: OversightTraceSnapshot['unresolved'] = this.unknown.map((r) => ({ ...r }));
    // One reserved slot for the currently started sequential operation.
    if (this.active?.phase === 'started') unresolved.push({ callId: this.active.callId, disposition: 'started' });
    return {
      records: this.records.map((r) => ({ ...r })),
      total: this.total, omitted: this.omitted,
      traceComplete: this.complete && this.omitted === 0,
      detectorCoverageComplete: this.complete,
      unavailable: !this.complete && this.mode === 'enforce',
      attempted: this.attempted, dispatched: this.dispatched, refused: this.refused,
      unresolved, unresolvedOmitted: this.unknownOmitted,
    };
  }
}
