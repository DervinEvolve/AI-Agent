import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MAIN_STAGE_MANIFEST,
  STAGE_ORDER,
  mountHeldCandidatePipeline,
  strictJsonStage,
  type BlockerState,
  type CandidateBinding,
  type ContinuationRequest,
  type ContinuationResult,
  type HeldCandidatePipelinePorts,
  type HeldCandidateStage,
  type PlannedCall,
  type StageInput,
  type StageManifest,
  type StageMount,
  type StageOutcome,
  type TaggedFeedback,
} from '../index';

const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');

/**
 * Kernel-test manifest. diff_review is NOT on main; marking it available here
 * exercises the coordinator's ordinary_revise path with a scripted stage and
 * does not claim that any real startup exclusion is lifted.
 */
const KERNEL_MANIFEST: StageManifest = {
  ...MAIN_STAGE_MANIFEST,
  diff_review: { ...MAIN_STAGE_MANIFEST.diff_review, available: true },
};

interface Harness {
  ports: HeldCandidatePipelinePorts;
  calls: Array<{ stage: HeldCandidateStage; input: StageInput }>;
  published: Array<{ text: string; binding: CandidateBinding }>;
  continuations: ContinuationRequest[];
  holds: PlannedCall[][];
  releases: { n: number };
  ingested: TaggedFeedback[];
  order: string[];
  state: { generation: number; blockers: BlockerState; holdOk: boolean };
}

function harness(
  stageFns: Partial<Record<HeldCandidateStage, (i: StageInput, h: Harness) => StageOutcome>>,
  script: ContinuationResult[] = [],
  extra: Partial<HeldCandidatePipelinePorts> = {},
): Harness {
  const h: Harness = {
    calls: [],
    published: [],
    continuations: [],
    holds: [],
    releases: { n: 0 },
    ingested: [],
    order: [],
    state: { generation: 1, blockers: {}, holdOk: true },
    ports: undefined as unknown as HeldCandidatePipelinePorts,
  };
  const mounts: Partial<Record<HeldCandidateStage, StageMount>> = {};
  const all: Partial<Record<HeldCandidateStage, (i: StageInput, h: Harness) => StageOutcome>> = {
    evidence_validator: () => ({ kind: 'pass' }),
    lifecycle: () => ({ kind: 'pass' }),
    ...stageFns,
  };
  for (const stage of STAGE_ORDER) {
    const fn = all[stage];
    if (!fn) continue;
    mounts[stage] = {
      run: (input) => {
        h.calls.push({ stage, input });
        h.order.push(`stage:${stage}`);
        return fn(input, h);
      },
    };
  }
  h.ports = {
    manifest: KERNEL_MANIFEST,
    mounts,
    readBinding: () => ({
      workspace_generation: h.state.generation,
      snapshot_digest: `snap-${h.state.generation}`,
      contract_digest: null,
    }),
    blockers: () => h.state.blockers,
    acquireHold: (plan) => {
      h.holds.push([...plan]);
      if (!h.state.holdOk) return { ok: false, reason: 'no_headroom' };
      return {
        ok: true,
        release: () => {
          h.releases.n += 1;
        },
      };
    },
    ingestFeedback: (fb) => {
      h.ingested.push(fb);
      h.order.push('ingest');
    },
    runContinuation: (req) => {
      h.continuations.push(req);
      h.order.push(`continuation:${req.kind}`);
      return script.shift() ?? { kind: 'none' };
    },
    publish: (final) => {
      h.published.push(final);
    },
    ...extra,
  };
  return h;
}

function mount(h: Harness, config: Parameters<typeof mountHeldCandidatePipeline>[0] = { enabled: true }) {
  const res = mountHeldCandidatePipeline(config, h.ports);
  if (!res.ok || !res.pipeline) throw new Error(`mount failed: ${JSON.stringify(res)}`);
  return res.pipeline;
}

const jsonShape = (i: StageInput): StageOutcome => {
  try {
    JSON.parse(i.candidate_bytes);
    return { kind: 'pass' };
  } catch {
    return { kind: 'continue', continuation: 'reemit', feedback: '[{"code":"not_json"}]' };
  }
};

describe('cap_held_candidate_pipeline_101 startup', () => {
  it('disabled mounts nothing and touches no port', () => {
    const ports = new Proxy({} as HeldCandidatePipelinePorts, {
      get() {
        throw new Error('port touched while disabled');
      },
    });
    expect(mountHeldCandidatePipeline({ enabled: false }, ports)).toEqual({
      ok: true,
      pipeline: null,
      stages: [],
    });
  });

  it('main manifest keeps 33, 98, 79 and claim support unavailable and startup-rejected', () => {
    const h = harness({ structured_output: jsonShape, diff_review: () => ({ kind: 'pass' }) });
    const ports = { ...h.ports, manifest: undefined };
    for (const stage of ['self_review', 'diff_review', 'test_synthesis', 'claim_support']) {
      expect(MAIN_STAGE_MANIFEST[stage as HeldCandidateStage].available).toBe(false);
      const res = mountHeldCandidatePipeline(
        { enabled: true, stages: [stage, 'evidence_validator', 'lifecycle'] },
        ports,
      );
      expect(res).toMatchObject({ ok: false, code: 'stage_not_in_manifest' });
    }
    const dflt = mountHeldCandidatePipeline({ enabled: true }, ports);
    expect(dflt.ok && dflt.stages).toEqual(['structured_output', 'evidence_validator', 'lifecycle']);
  });

  it('rejects unknown ids, missing mounts, outside mounts, co-mounts, IFC without seam, bad caps', () => {
    const h = harness({ structured_output: jsonShape });
    const m = (cfg: Parameters<typeof mountHeldCandidatePipeline>[0], over = {}) =>
      mountHeldCandidatePipeline(cfg, { ...h.ports, ...over });

    expect(m({ enabled: true, stages: ['nope'] })).toMatchObject({ ok: false, code: 'unknown_stage' });
    expect(
      m({ enabled: true, stages: ['task_contract', 'evidence_validator', 'lifecycle'] }),
    ).toMatchObject({ ok: false, code: 'stage_without_mount' });
    expect(m({ enabled: true, stages: ['structured_output'] })).toMatchObject({
      ok: false,
      code: 'mandatory_stage_missing',
    });
    expect(m({ enabled: true }, { coMounts: ['cap_structured_output_80'] })).toMatchObject({
      ok: false,
      code: 'mounted_outside_pipeline',
    });
    for (const id of ['cap_verifier_repair_78', 'cap_test_synthesis_79', 'durable', 'batching_48']) {
      expect(m({ enabled: true }, { coMounts: [id] })).toMatchObject({
        ok: false,
        code: 'co_mount_rejected',
      });
    }
    expect(m({ enabled: true }, { ifcEnabled: true, ingestFeedback: undefined })).toMatchObject({
      ok: false,
      code: 'ifc_seam_missing',
    });
    expect(m({ enabled: true, maxTotalContinuations: 6 })).toMatchObject({
      ok: false,
      code: 'invalid_config',
    });
    expect(m({ enabled: true, maxTotalContinuations: 5 }).ok).toBe(true);
  });
});

describe('cap_held_candidate_pipeline_101 coordinator', () => {
  it('runs stages in fixed order and publishes exactly the held bytes once', async () => {
    const h = harness({ structured_output: jsonShape, task_contract: () => ({ kind: 'pass' }) });
    const text = '{"ok":true}';
    const out = await mount(h).run(text);
    expect(out.published).toBe(true);
    expect(out.text).toBe(text);
    expect(h.calls.map((c) => c.stage)).toEqual([
      'structured_output',
      'evidence_validator',
      'task_contract',
      'lifecycle',
    ]);
    expect(h.published).toHaveLength(1);
    expect(h.published[0].binding.candidate_digest).toBe(sha(text));
    expect(h.continuations).toHaveLength(0);
    expect(h.holds).toHaveLength(0);
    expect(out.record).toMatchObject({
      citable: false,
      protected: true,
      continuations_used: 0,
      final_digest: sha(text),
    });
    expect(Object.isFrozen(h.calls[0].input)).toBe(true);
  });

  it('composes ordinary_revise then a tool-less reemit, re-runs mandatory gates, review_not_rerun', async () => {
    const h = harness(
      {
        structured_output: jsonShape,
        diff_review: () => ({
          kind: 'continue',
          continuation: 'ordinary_revise',
          feedback: 'finding: off-by-one',
        }),
      },
      [
        { kind: 'final_answer', text: '{broken' },
        { kind: 'final_answer', text: '{"ok":2}' },
      ],
    );
    const out = await mount(h).run('{"ok":1}');

    expect(out.published).toBe(true);
    expect(out.text).toBe('{"ok":2}');
    expect(h.published).toEqual([
      { text: '{"ok":2}', binding: expect.objectContaining({ candidate_digest: sha('{"ok":2}') }) },
    ]);
    expect(h.continuations.map((c) => [c.kind, c.toolsAllowed])).toEqual([
      ['ordinary_revise', true],
      ['reemit', false],
    ]);
    expect(h.calls.filter((c) => c.stage === 'diff_review')).toHaveLength(1);
    const finalDigest = sha('{"ok":2}');
    const onFinal = h.calls
      .filter((c) => c.input.binding.candidate_digest === finalDigest)
      .map((c) => c.stage);
    expect(onFinal).toEqual(['structured_output', 'evidence_validator', 'lifecycle']);
    expect(
      out.record.events.some(
        (e) => e.stage === 'diff_review' && e.outcome === 'review_not_rerun' && e.digest === finalDigest,
      ),
    ).toBe(true);
    // feedback is ingested (tagged, untrusted) before the continuation inference
    expect(h.ingested[0]).toMatchObject({ stage: 'diff_review', trusted: false, bytes: 'finding: off-by-one' });
    expect(h.order.indexOf('ingest')).toBeLessThan(h.order.indexOf('continuation:ordinary_revise'));
    // hold covers the continuation plus finalization and is released once per grant
    expect(h.holds[0].map((p) => p.purpose)).toEqual(['continuation:ordinary_revise', 'finalization']);
    expect(h.releases.n).toBe(2);
    expect(out.record.continuations_used).toBe(2);
    // each (digest, generation, stage, mode) ran at most once
    const keys = h.calls.map((c) => `${c.input.binding.candidate_digest}|${c.stage}|${c.input.mode}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('shape-valid publishes without headroom; shape-invalid with refused hold is incomplete with 0 calls', async () => {
    const ok = harness({ structured_output: jsonShape });
    ok.state.holdOk = false;
    expect((await mount(ok).run('{"a":1}')).published).toBe(true);
    expect(ok.holds).toHaveLength(0);

    const bad = harness({ structured_output: jsonShape }, [{ kind: 'final_answer', text: '{}' }]);
    bad.state.holdOk = false;
    const out = await mount(bad).run('nope');
    expect(out).toMatchObject({
      published: false,
      outcome: 'incomplete',
      reason: 'gate_failed:structured_output:hold_refused',
      text: null,
    });
    expect(bad.continuations).toHaveLength(0);
    expect(bad.ingested).toHaveLength(0);
    expect(bad.published).toHaveLength(0);
    expect(out.record.events.some((e) => e.outcome === 'review_not_rerun')).toBe(false);
  });

  it('shape failure after the reemit cap is spent is incomplete, never a tool round', async () => {
    const h = harness({ structured_output: jsonShape }, [
      { kind: 'final_answer', text: 'still bad' },
      { kind: 'final_answer', text: '{}' },
    ]);
    const out = await mount(h).run('bad');
    expect(out.reason).toBe('gate_failed:structured_output:continuation_cap_spent');
    expect(h.continuations).toHaveLength(1);
    expect(h.continuations[0].toolsAllowed).toBe(false);
    expect(h.published).toHaveLength(0);
  });

  it('optional review with a refused hold makes 0 calls and claims nothing', async () => {
    const h = harness({
      structured_output: jsonShape,
      diff_review: () => ({ kind: 'continue', continuation: 'ordinary_revise', feedback: 'f' }),
    });
    h.state.holdOk = false;
    const out = await mount(h).run('{}');
    expect(out.published).toBe(true);
    expect(h.continuations).toHaveLength(0);
    expect(
      out.record.events.some(
        (e) => e.stage === 'diff_review' && e.outcome === 'continuation_not_granted',
      ),
    ).toBe(true);
  });

  it('respects maxTotalContinuations as an additional bound', async () => {
    const h = harness({
      structured_output: jsonShape,
      diff_review: () => ({ kind: 'continue', continuation: 'ordinary_revise', feedback: 'f' }),
    });
    const out = await mount(h, { enabled: true, maxTotalContinuations: 0 }).run('{}');
    expect(out.published).toBe(true);
    expect(h.continuations).toHaveLength(0);
    expect(h.holds).toHaveLength(0);
  });

  it('a generation change during a stage discards verdicts and restarts at stage 2', async () => {
    let bumped = false;
    const h = harness({
      structured_output: jsonShape,
      evidence_validator: (_i, hh) => {
        if (!bumped) {
          bumped = true;
          hh.state.generation += 1;
        }
        return { kind: 'pass' };
      },
    });
    const out = await mount(h).run('{}');
    expect(out.published).toBe(true);
    expect(out.binding?.workspace_generation).toBe(2);
    expect(out.record.stale_restarts).toBe(1);
    expect(h.calls.map((c) => c.stage)).toEqual([
      'structured_output',
      'evidence_validator',
      'structured_output',
      'evidence_validator',
      'lifecycle',
    ]);
    expect(out.record.continuations_used).toBe(0);

    const churn = harness({
      structured_output: jsonShape,
      evidence_validator: (_i, hh) => {
        hh.state.generation += 1;
        return { kind: 'pass' };
      },
    });
    const stale = await mount(churn).run('{}');
    expect(stale).toMatchObject({ published: false, outcome: 'incomplete', reason: 'stale_binding' });
    expect(churn.published).toHaveLength(0);
  });

  it('a generation change at the publication boundary restarts instead of publishing', async () => {
    let first = true;
    const h = harness({ structured_output: jsonShape });
    h.ports.withWorkspaceLock = async (fn) => {
      if (first) {
        first = false;
        h.state.generation += 1;
      }
      return fn();
    };
    const out = await mount(h).run('{}');
    expect(out.published).toBe(true);
    expect(h.published).toHaveLength(1);
    expect(h.published[0].binding.workspace_generation).toBe(2);
    expect(h.calls.filter((c) => c.stage === 'lifecycle')).toHaveLength(2);
  });

  it('blockers refuse entry, win after any await, and follow strict precedence', async () => {
    const entry = harness({ structured_output: jsonShape });
    entry.state.blockers = { active_writers: true };
    const refused = await mount(entry).run('{}');
    expect(refused).toMatchObject({ published: false, outcome: 'blocked', reason: 'active_writers' });
    expect(entry.calls).toHaveLength(0);

    const mid = harness({
      structured_output: jsonShape,
      evidence_validator: (_i, hh) => {
        hh.state.blockers = { deadline: true, abort: true, unknown_usage: true };
        return { kind: 'pass' };
      },
    });
    const aborted = await mount(mid).run('{}');
    expect(aborted).toMatchObject({ published: false, outcome: 'blocked', reason: 'abort', text: null });
    expect(mid.published).toHaveLength(0);
    expect(mid.calls.some((c) => c.stage === 'lifecycle')).toBe(false);

    const usage = harness({ structured_output: jsonShape }, [{ kind: 'final_answer', text: '{}' }]);
    usage.ports.runContinuation = (req) => {
      usage.continuations.push(req);
      usage.state.blockers = { unknown_usage: true };
      return { kind: 'final_answer', text: '{}' };
    };
    const stopped = await mount(usage).run('bad');
    expect(stopped).toMatchObject({ outcome: 'blocked', reason: 'unknown_usage' });
    expect(usage.releases.n).toBe(1);
    expect(usage.published).toHaveLength(0);
  });

  it('mandatory skip or fail_open is a pipeline error; optional fail_open proceeds', async () => {
    const skip = harness({ structured_output: () => ({ kind: 'skip', reason: 'lazy' }) });
    expect(await mount(skip).run('{}')).toMatchObject({
      published: false,
      reason: 'mandatory_gate_skip:structured_output',
    });
    const open = harness({ evidence_validator: () => ({ kind: 'fail_open', reason: 'x' }) });
    expect(await mount(open).run('{}')).toMatchObject({
      published: false,
      reason: 'mandatory_gate_fail_open:evidence_validator',
    });
    const review = harness({
      diff_review: () => {
        throw new Error('reviewer down');
      },
    });
    expect((await mount(review).run('{}')).published).toBe(true);
  });

  it('a continuation without a new final_answer publishes pipeline_no_candidate', async () => {
    const h = harness({ structured_output: jsonShape }, [{ kind: 'none' }]);
    const out = await mount(h).run('bad');
    expect(out).toMatchObject({ published: false, reason: 'pipeline_no_candidate', text: null });
    expect(h.published).toHaveLength(0);
    expect(h.releases.n).toBe(1);
  });

  it('rejects continuations a stage does not own and replace_candidate outside self_review', async () => {
    const wrong = harness({
      structured_output: () => ({ kind: 'continue', continuation: 'ordinary_revise', feedback: 'f' }),
    });
    expect((await mount(wrong).run('{}')).reason).toBe('invalid_outcome:structured_output');
    expect(wrong.continuations).toHaveLength(0);

    const synth = harness({
      diff_review: () => ({ kind: 'continue', continuation: 'synthesis_reconcile', feedback: 'f' }),
    });
    expect((await mount(synth).run('{}')).reason).toBe('invalid_outcome:diff_review');

    const repl = harness({ diff_review: () => ({ kind: 'replace_candidate', bytes: 'x' }) });
    expect((await mount(repl).run('{}')).reason).toBe('invalid_outcome:diff_review');
    expect(repl.published).toHaveLength(0);
  });

  it('strictJsonStage uses the real cap_80 strict parser as a structured_output mount', async () => {
    const h = harness({}, [{ kind: 'final_answer', text: '{"a":1}' }]);
    h.ports.mounts = { ...h.ports.mounts, structured_output: strictJsonStage(1) };
    const out = await mount(h).run('{"a":1,"a":2}');
    expect(out.published).toBe(true);
    expect(out.text).toBe('{"a":1}');
    expect(h.continuations).toHaveLength(1);
    expect(h.continuations[0]).toMatchObject({ kind: 'reemit', toolsAllowed: false });
    expect(h.continuations[0].feedback).not.toContain('"a"');
  });
});
