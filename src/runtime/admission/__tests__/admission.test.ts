import { describe, expect, it } from 'vitest';
import { createAdmissionOwner, type AdmissionOwner } from '../index';
import { AgentRuntime, type ModelAdapter, type ToolRegistryLike } from '../../agent_runtime';

const mk = (o: Partial<{ maxTokens: number; maxCost: number }> = {}): AdmissionOwner => {
  const x = createAdmissionOwner({ enabled: true }, { maxSteps: 10, maxTurns: 10, reserveMs: 50, ...o });
  if (!x) throw new Error('disabled');
  return x;
};

describe('AdmissionOwner', () => {
  it('disabled config constructs nothing', () => {
    expect(createAdmissionOwner(undefined, { maxSteps: 1, maxTurns: 1, reserveMs: 0 })).toBeUndefined();
    expect(createAdmissionOwner({ enabled: false }, { maxSteps: 1, maxTurns: 1, reserveMs: 0 })).toBeUndefined();
  });

  it('hold is all-or-none and non-oversubscribing', () => {
    const o = mk({ maxTokens: 100 });
    const bad = o.hold([{ purpose: 'inference', tokens: 60 }, { purpose: 'dispatch', tokens: 60 }]);
    expect(bad.ok).toBe(false);
    expect(o.snapshot().held.tokens).toBe(0);
    expect(o.hold([{ purpose: 'inference', tokens: 60 }]).ok).toBe(true);
    expect(o.hold([{ purpose: 'inference', tokens: 60 }]).ok).toBe(false);
    expect(o.hold([{ purpose: 'inference', tokens: Number.NaN }]).ok).toBe(false);
  });

  it('protected capacity, bound excess, no start of hold', () => {
    const o = mk({ maxTokens: 600 });
    const h = o.hold([{ purpose: 'finalization', tokens: 500 }]);
    if (!h.ok) throw new Error('hold');
    const a = o.tryAcquire('inference', { tokens: 100 });
    if (!a.ok) throw new Error('acquire');
    expect(o.tryAcquire('inference', { tokens: 200 }).ok).toBe(false);
    o.settle(a.handle, { tokens: 300 });
    o.settle(a.handle, { tokens: 300 });
    expect(o.snapshot().known.tokens).toBe(300);
    expect(o.snapshot().boundExceeded).toBe(true);
    expect(o.start(h.handles[0])).not.toBeNull();
    expect(o.releaseUnstarted(h.handles[0])).toBe(true);
  });

  it('started member cannot be released; fail latches unknown usage', () => {
    const o = mk({ maxTokens: 100 });
    const a = o.tryAcquire('inference');
    if (!a.ok) throw new Error('acquire');
    expect(o.releaseUnstarted(a.handle)).toBe(false);
    o.fail(a.handle);
    expect(o.snapshot().inflight.tokens).toBe(100);
    expect(o.snapshot().known.tokens).toBe(0);
    const n = o.tryAcquire('inference');
    expect(n.ok ? '' : n.reason).toBe('unknown_usage');
  });

  it('rejects zero inference bound under active cap at startup', () => {
    expect(() =>
      createAdmissionOwner({ enabled: true, maxInferenceTokens: 0 }, { maxSteps: 1, maxTurns: 1, maxTokens: 5, reserveMs: 0 }),
    ).toThrow();
  });
});

const registry: ToolRegistryLike = {
  listSchemas: () => [{ name: 'noop', inputSchema: { type: 'object', properties: {} } }],
  isIdempotent: () => true,
  call: async () => ({ status: 'ok', output: {} }),
};

class Scripted implements ModelAdapter {
  calls = 0;
  constructor(private readonly s: Array<{ response: unknown; usage?: { tokens?: number; cost?: number } }>) {}
  async complete() {
    const i = this.calls++;
    if (!this.s[i]) throw new Error('exhausted');
    return this.s[i];
  }
}

const plan = { kind: 'plan_revision', plan: 'p' };

describe('AgentRuntime with admission', () => {
  it('stops on token cap without another complete call', async () => {
    const ad = new Scripted([{ response: plan, usage: { tokens: 100 } }, { response: plan, usage: { tokens: 1 } }]);
    const r = await new AgentRuntime().run('t', ad, { registry, max_tokens: 50, admission: { enabled: true } });
    expect(ad.calls).toBe(1);
    expect(r.reasons).toContain('token_cap_exhausted');
    expect(r.usage.knownTokens).toBe(100);
  });

  it('missing usage under cap stops next inference', async () => {
    const ad = new Scripted([{ response: plan }, { response: plan }]);
    const r = await new AgentRuntime().run('t', ad, { registry, max_tokens: 50, admission: { enabled: true } });
    expect(ad.calls).toBe(1);
    expect(r.reasons).toContain('unknown_usage_under_cap');
  });

  it('thrown complete does not fabricate usage', async () => {
    const ad = new Scripted([]);
    const r = await new AgentRuntime().run('t', ad, { registry, max_tokens: 50, admission: { enabled: true } });
    expect(r.reasons).toContain('complete_timeout_or_error');
    expect(r.usage.knownTokens).toBe(0);
  });

  it('enabled and disabled reach max_steps_reached on same trace', async () => {
    const script = () => [
      { response: { kind: 'tool_call', toolName: 'noop', arguments: {} } },
      { response: { kind: 'tool_call', toolName: 'noop', arguments: {} } },
      { response: { kind: 'tool_call', toolName: 'noop', arguments: {} } },
    ];
    const a = new Scripted(script());
    const b = new Scripted(script());
    const ra = await new AgentRuntime().run('t', a, { registry, max_steps: 2 });
    const rb = await new AgentRuntime().run('t', b, { registry, max_steps: 2, admission: { enabled: true } });
    expect(rb.reasons).toEqual(ra.reasons);
    expect(rb.reasons).toContain('max_steps_reached');
    expect(b.calls).toBe(a.calls);
    expect(rb.steps).toBe(ra.steps);
  });

  it('deadline refusal', async () => {
    const ad = new Scripted([{ response: plan }]);
    const r = await new AgentRuntime().run('t', ad, { registry, deadline_ms: 10, admission: { enabled: true } });
    expect(r.reasons).toContain('deadline_exceeded');
    expect(ad.calls).toBe(0);
  });
});
