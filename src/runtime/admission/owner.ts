export type AdmissionPurpose = 'inference' | 'dispatch' | 'finalization';
export type Dim = 'steps' | 'turns' | 'tokens' | 'cost';
const DIMS: Dim[] = ['steps', 'turns', 'tokens', 'cost'];

export interface AdmissionConfig {
  enabled?: boolean;
  maxInferenceTokens?: number;
  maxInferenceCost?: number;
}

export interface AdmissionLimits {
  maxSteps: number;
  maxTurns: number;
  maxTokens?: number;
  maxCost?: number;
  deadlineMs?: number;
  reserveMs: number;
  now?: () => number;
}

export interface ReservationMember {
  purpose: AdmissionPurpose;
  steps?: number;
  turns?: number;
  tokens?: number;
  cost?: number;
}

export interface ReservationHandle {
  readonly id: number;
  readonly purpose: AdmissionPurpose;
}

export interface AdmissionRefusal {
  ok: false;
  reason: string;
}

export interface AdmissionSnapshot {
  known: Record<Dim, number>;
  inflight: Record<Dim, number>;
  held: Record<Dim, number>;
  unknownUsage: boolean;
  boundExceeded: boolean;
}

interface Member {
  bounds: Record<Dim, number>;
  started: boolean;
  settled: boolean;
  released: boolean;
  unknown: boolean;
}

const zero = (): Record<Dim, number> => ({ steps: 0, turns: 0, tokens: 0, cost: 0 });
const valid = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;

export class AdmissionOwner {
  private readonly caps: Record<Dim, number | undefined>;
  private readonly known = zero();
  private readonly inflight = zero();
  private readonly held = zero();
  private readonly members = new Map<ReservationHandle, Member>();
  private nextId = 1;
  private unknownUsage = false;
  private boundExceeded = false;
  private readonly now: () => number;
  private readonly startedAt: number;

  constructor(private readonly config: AdmissionConfig, private readonly limits: AdmissionLimits) {
    this.caps = {
      steps: limits.maxSteps,
      turns: limits.maxTurns,
      tokens: limits.maxTokens,
      cost: limits.maxCost,
    };
    if (this.caps.tokens !== undefined && config.maxInferenceTokens === 0) {
      throw new Error('admission: maxInferenceTokens must not be 0 under an active token cap');
    }
    if (this.caps.cost !== undefined && config.maxInferenceCost === 0) {
      throw new Error('admission: maxInferenceCost must not be 0 under an active cost cap');
    }
    for (const v of [config.maxInferenceTokens, config.maxInferenceCost]) {
      if (v !== undefined && !valid(v)) throw new Error('admission: invalid inference bound');
    }
    this.now = limits.now ?? Date.now;
    this.startedAt = this.now();
  }

  private unreserved(d: Dim): number {
    const cap = this.caps[d];
    if (cap === undefined) return Infinity;
    return cap - this.known[d] - this.inflight[d] - this.held[d];
  }

  /** Synchronous all-or-none hold. */
  hold(members: ReservationMember[]): { ok: true; handles: ReservationHandle[] } | AdmissionRefusal {
    const total = zero();
    const bs: Record<Dim, number>[] = [];
    for (const m of members) {
      const b = zero();
      for (const d of DIMS) {
        const v = m[d] ?? 0;
        if (!valid(v)) return { ok: false, reason: 'invalid_bound' };
        b[d] = v;
        total[d] += v;
        if (!Number.isFinite(total[d])) return { ok: false, reason: 'invalid_bound' };
      }
      bs.push(b);
    }
    for (const d of DIMS) {
      if (this.caps[d] !== undefined && total[d] > this.unreserved(d)) {
        return { ok: false, reason: 'protected_capacity' };
      }
    }
    const handles: ReservationHandle[] = [];
    members.forEach((m, i) => {
      const h: ReservationHandle = { id: this.nextId++, purpose: m.purpose };
      this.members.set(h, { bounds: bs[i], started: false, settled: false, released: false, unknown: false });
      handles.push(h);
    });
    for (const d of DIMS) this.held[d] += total[d];
    return { ok: true, handles };
  }

  start(handle: ReservationHandle): AdmissionRefusal | null {
    const m = this.members.get(handle);
    if (!m || m.released) return { ok: false, reason: 'unknown_handle' };
    if (m.started) return null;
    if (this.unknownUsage) return { ok: false, reason: 'unknown_usage' };
    if (this.boundExceeded) return { ok: false, reason: 'admission_bound_exceeded' };
    for (const d of DIMS) {
      const cap = this.caps[d];
      if (cap !== undefined && this.known[d] + this.inflight[d] + m.bounds[d] > cap) {
        return { ok: false, reason: 'protected_capacity' };
      }
    }
    for (const d of DIMS) {
      this.held[d] -= m.bounds[d];
      this.inflight[d] += m.bounds[d];
    }
    m.started = true;
    return null;
  }

  /** Atomically acquire and start one inference/dispatch member. */
  tryAcquire(
    purpose: AdmissionPurpose,
    bounds: { tokens?: number; cost?: number } = {},
  ): { ok: true; handle: ReservationHandle } | AdmissionRefusal {
    if (this.unknownUsage) return { ok: false, reason: 'unknown_usage' };
    if (this.boundExceeded) return { ok: false, reason: 'admission_bound_exceeded' };
    const b: ReservationMember = { purpose };
    for (const d of ['tokens', 'cost'] as const) {
      if (this.caps[d] === undefined) continue;
      const free = this.unreserved(d);
      const want = bounds[d] ?? free;
      if (!valid(want)) return { ok: false, reason: 'invalid_bound' };
      if (want <= 0) return { ok: false, reason: d === 'tokens' ? 'token_cap_exhausted' : 'cost_cap_exhausted' };
      if (want > free) {
        const cap = this.caps[d] as number;
        const fits = this.known[d] + this.inflight[d] + want <= cap;
        return { ok: false, reason: fits ? 'protected_capacity' : d === 'tokens' ? 'token_cap_exhausted' : 'cost_cap_exhausted' };
      }
      b[d] = want;
    }
    const h = this.hold([b]);
    if (!h.ok) return h;
    const handle = h.handles[0];
    const s = this.start(handle);
    if (s) {
      this.releaseUnstarted(handle);
      return s;
    }
    return { ok: true, handle };
  }

  settle(handle: ReservationHandle, usage?: { tokens?: number; cost?: number }): void {
    const m = this.members.get(handle);
    if (!m || !m.started || m.settled) return;
    m.settled = true;
    for (const d of ['tokens', 'cost'] as const) {
      const actual = usage?.[d];
      if (valid(actual)) {
        this.known[d] += actual;
        this.inflight[d] -= m.bounds[d];
        if (this.caps[d] !== undefined && actual > m.bounds[d]) this.boundExceeded = true;
      } else if (this.caps[d] !== undefined) {
        this.unknownUsage = true;
        m.unknown = true; // stays in flight, no refund
      }
    }
  }

  /** Thrown or timed-out inference: no refund, no invented usage. */
  fail(handle: ReservationHandle): void {
    const m = this.members.get(handle);
    if (!m || !m.started || m.settled) return;
    m.settled = true;
    m.unknown = true;
    if (this.caps.tokens !== undefined || this.caps.cost !== undefined) this.unknownUsage = true;
  }

  releaseUnstarted(handle: ReservationHandle): boolean {
    const m = this.members.get(handle);
    if (!m || m.started || m.released) return false;
    m.released = true;
    for (const d of DIMS) this.held[d] -= m.bounds[d];
    return true;
  }

  record(d: 'steps' | 'turns'): void {
    this.known[d] += 1;
  }

  /** Pre-inference cap exits, same order and strings as the legacy locals. */
  precheck(): string | null {
    if (this.caps.tokens !== undefined) {
      if (this.unknownUsage) return 'unknown_usage';
      if (this.known.tokens >= this.caps.tokens) return 'token_cap_exhausted';
    }
    if (this.caps.cost !== undefined) {
      if (this.unknownUsage) return 'unknown_usage';
      if (this.known.cost >= this.caps.cost) return 'cost_cap_exhausted';
    }
    if (this.boundExceeded) return 'admission_bound_exceeded';
    return null;
  }

  /** Deadline feasibility; finalization reserve counted once. */
  remainingWaitMs(): number | undefined {
    if (this.limits.deadlineMs === undefined) return undefined;
    return this.limits.deadlineMs - (this.now() - this.startedAt) - this.limits.reserveMs;
  }

  inferenceBounds(): { tokens?: number; cost?: number } {
    return { tokens: this.config.maxInferenceTokens, cost: this.config.maxInferenceCost };
  }

  snapshot(): AdmissionSnapshot {
    return {
      known: { ...this.known },
      inflight: { ...this.inflight },
      held: { ...this.held },
      unknownUsage: this.unknownUsage,
      boundExceeded: this.boundExceeded,
    };
  }
}

export function createAdmissionOwner(config: AdmissionConfig | undefined, limits: AdmissionLimits): AdmissionOwner | undefined {
  if (!config || config.enabled !== true) return undefined;
  return new AdmissionOwner(config, limits);
}
