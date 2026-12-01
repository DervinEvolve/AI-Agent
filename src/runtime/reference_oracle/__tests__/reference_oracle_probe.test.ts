import { createHash } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import * as runtimeModule from '../../agent_runtime';
import {
  ORACLE_REQUIRED_RUNTIME_SEAMS,
  OracleStartupError,
  createProbeReferenceTool,
  referenceOracleMountStatus,
  type OracleExecPort,
  type OracleExecRequest,
  type OracleExecResult,
  type OracleHostSeams,
  type ProbeReport,
  type ReferenceBundle,
  type ReferenceOracleConfig,
} from '../index';

const SENTINEL = 'SEALED_SENTINEL_7f3a';
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

function makeBundle(over: Partial<ReferenceBundle> = {}): ReferenceBundle {
  const bytes = enc(`# ${SENTINEL}\nimport sys\nprint(sys.stdin.read())\n`);
  return {
    reference_id: 'ref-1',
    bytes,
    sha256: sha(bytes),
    language: 'python',
    protocol: 'stdin_stdout',
    trusted_description: 'echo',
    stdoutDisclosureAck: true,
    ...over,
  };
}

type Behaviour = (req: OracleExecRequest) => Partial<OracleExecResult> | Promise<Partial<OracleExecResult>>;

// Reference echoes stdin; candidate echoes stdin unless the input starts with 'bad'.
const echo: Behaviour = (req) => {
  const input = dec(req.stdin);
  if (req.role === 'candidate' && input.startsWith('bad')) return { stdout: enc('WRONG') };
  return { stdout: req.stdin };
};

function makePort(behaviour: Behaviour = echo) {
  const calls: OracleExecRequest[] = [];
  const port: OracleExecPort = {
    async run(req) {
      calls.push(req);
      const r = await behaviour(req);
      return {
        started: true,
        outcome: 'completed',
        exit_code: 0,
        stdout: new Uint8Array(0),
        termination_confirmed: true,
        cleanup_confirmed: true,
        ...r,
      };
    },
  };
  return { port, calls };
}

function makeSeams(over: { blocked?: () => boolean; signal?: AbortSignal; deadlineAt?: number; now?: () => number } = {}) {
  const state = { generation: 1, lockHeld: false, lockCount: 0 };
  const seams: OracleHostSeams = {
    workspace: {
      generation: () => state.generation,
      async resolveCandidate(p) {
        if (p === 'link.py') return { ok: false, code: 'oracle_path_refused' };
        if (p === 'missing.py') return { ok: false, code: 'oracle_candidate_not_found' };
        return { ok: true, path: p, sha256: 'c'.repeat(64) };
      },
      async withLock(fn) {
        state.lockHeld = true;
        state.lockCount += 1;
        try {
          return await fn();
        } finally {
          state.lockHeld = false;
        }
      },
    },
    gate: {
      blocked: over.blocked ?? (() => false),
      signal: over.signal,
      deadlineAt: over.deadlineAt,
      now: over.now,
    },
  };
  return { seams, state };
}

function build(cfg: Partial<ReferenceOracleConfig> = {}, behaviour?: Behaviour, seamOver = {}) {
  const p = makePort(behaviour);
  const s = makeSeams(seamOver);
  const tool = createProbeReferenceTool({ enabled: true, bundle: makeBundle(), port: p.port, ...cfg }, s.seams);
  if (!tool) throw new Error('tool expected');
  return { tool, calls: p.calls, state: s.state };
}

describe('reference_oracle startup', () => {
  it('disabled config typechecks with only `enabled` and mounts nothing', () => {
    const cfg: ReferenceOracleConfig = { enabled: false };
    expect(createProbeReferenceTool(cfg)).toBeNull();
  });

  it('fails startup on digest mismatch, missing ack, missing port, missing bundle', () => {
    const { port } = makePort();
    const { seams } = makeSeams();
    const code = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        return e instanceof OracleStartupError ? e.code : 'other';
      }
      return 'no_throw';
    };
    expect(code(() => createProbeReferenceTool({ enabled: true, port }, seams))).toBe('oracle_bundle_missing');
    expect(
      code(() => createProbeReferenceTool({ enabled: true, port, bundle: makeBundle({ sha256: 'f'.repeat(64) }) }, seams)),
    ).toBe('oracle_digest_mismatch');
    const noAck = { ...makeBundle(), stdoutDisclosureAck: false } as unknown as ReferenceBundle;
    expect(code(() => createProbeReferenceTool({ enabled: true, port, bundle: noAck }, seams))).toBe('oracle_ack_missing');
    expect(code(() => createProbeReferenceTool({ enabled: true, bundle: makeBundle() }, seams))).toBe('oracle_port_missing');
    expect(code(() => createProbeReferenceTool({ enabled: true, bundle: makeBundle(), port }))).toBe('oracle_seam_missing');
    expect(
      code(() => createProbeReferenceTool({ enabled: true, bundle: makeBundle(), port, maxProbesPerRun: 33 }, seams)),
    ).toBe('oracle_config_invalid');
  });

  it('startup-rejects listed co-mounts; scored evaluation needs host opt-in', () => {
    const { port } = makePort();
    const { seams } = makeSeams();
    const base = { enabled: true, bundle: makeBundle(), port } as const;
    for (const co of ['workspace_trials', 'edit_alternatives', 'durable_runs', 'sessions', 'composed_runtime', 'sandbox_egress'] as const) {
      expect(() => createProbeReferenceTool({ ...base, coMounts: [co] }, seams)).toThrow('oracle_comount_rejected');
    }
    expect(() => createProbeReferenceTool({ ...base, coMounts: ['scored_evaluation'] }, seams)).toThrow(
      'oracle_comount_rejected',
    );
    expect(
      createProbeReferenceTool({ ...base, coMounts: ['scored_evaluation'], allowScoredEvaluation: true }, seams),
    ).not.toBeNull();
  });

  it('reports AgentRuntime mounting as blocked while runtime seams are absent', () => {
    const status = referenceOracleMountStatus(runtimeModule);
    expect([...status.present, ...status.missing].sort()).toEqual([...ORACLE_REQUIRED_RUNTIME_SEAMS].sort());
    expect(status.status).toBe(status.missing.length === 0 ? 'mountable' : 'blocked');
    const all = referenceOracleMountStatus({
      registerRecoveryNeutralTool() {},
      registerEvidenceRule() {},
      withWorkspaceLock() {},
      abortRun() {},
      registerLifecycleGate() {},
    });
    expect(all).toMatchObject({ status: 'mountable', missing: [] });
  });
});

describe('reference_oracle probe_reference', () => {
  it('runs reference and candidate separately per input and builds the report', async () => {
    const { tool, calls, state } = build();
    const res = await tool.handler({ candidate_path: 'src/solve.py', inputs: ['one', 'bad two'] });
    expect(res.status).toBe('ok');
    expect(res.started).toBe(true);
    expect(tool.classify(res)).toBe('success');
    const report = res.output as ProbeReport;
    expect(report.header).toMatchObject({
      reference_id: 'ref-1',
      reference_sha256: makeBundle().sha256,
      candidate_path: 'src/solve.py',
      candidate_sha256: 'c'.repeat(64),
      workspace_generation: 1,
      compare: 'trim_trailing_whitespace',
    });
    expect(report.header.counts).toMatchObject({ match: 1, mismatch: 1, total: 2 });
    expect(report.results[0]).toMatchObject({ index: 0, verdict: 'match', first_diff_offset: null, input_sha256: sha(enc('one')) });
    expect(report.results[1]).toMatchObject({ verdict: 'mismatch', candidate_stdout: 'WRONG', expected_stdout: 'bad two', first_diff_offset: 0 });
    expect(report.lifecycle.containers_started).toBe(4);
    expect(state.lockCount).toBe(1);

    // Strictly alternating, and each side only receives its own material.
    expect(calls.map((c) => c.role)).toEqual(['reference', 'candidate', 'reference', 'candidate']);
    for (const c of calls) {
      if (c.role === 'reference') {
        expect(c.candidate).toBeUndefined();
        expect(c.bundle?.reference_id).toBe('ref-1');
      } else {
        expect(c.bundle).toBeUndefined();
        expect(c.candidate).toEqual({ path: 'src/solve.py' });
        expect(JSON.stringify({ ...c, stdin: dec(c.stdin) })).not.toContain(SENTINEL);
      }
    }
    // The report never carries reference source.
    expect(JSON.stringify(res)).not.toContain(SENTINEL);
  });

  it('compares full captures: identical display prefix with a differing tail is a mismatch', async () => {
    const { tool } = build({}, (req) => ({
      stdout: enc('a'.repeat(3000) + (req.role === 'reference' ? 'x' : 'y')),
    }));
    const res = await tool.handler({ candidate_path: 'a.py', inputs: ['i'] });
    const e = (res.output as ProbeReport).results[0];
    expect(e.verdict).toBe('mismatch');
    expect(e.first_diff_offset).toBe(3000);
    expect(e.candidate_stdout).toBe(e.expected_stdout);
    expect(e.candidate_stdout?.length).toBe(2048);
    expect(e.candidate_stdout_truncated).toBe(true);
  });

  it('marks invalid UTF-8 output displayed with replacement characters', async () => {
    const { tool } = build({ bundle: makeBundle({ compare: 'exact' }) }, (req) => ({
      stdout: Uint8Array.from([0xff, req.role === 'reference' ? 0x41 : 0x42]),
    }));
    const e = ((await tool.handler({ candidate_path: 'a.py', inputs: ['i'] })).output as ProbeReport).results[0];
    expect(e).toMatchObject({ verdict: 'mismatch', first_diff_offset: 1, invalid_utf8_replaced: true });
    expect(e.candidate_stdout).toContain('\uFFFD');
  });

  it('reference failures are comparison_unavailable and skip the candidate; over-limit is never match', async () => {
    const { tool, calls } = build({ maxCompareBytesPerSide: 16 }, (req) => {
      const input = dec(req.stdin);
      if (req.role === 'reference') {
        if (input === 'err') return { exit_code: 3 };
        if (input === 'slow') return { outcome: 'timeout', exit_code: null };
        if (input === 'big') return { outcome: 'output_limit' };
        if (input === 'big2') return { stdout: enc('z'.repeat(17)) };
      }
      if (req.role === 'candidate' && input === 'cbig') return { stdout: enc('q'.repeat(17)) };
      return { stdout: enc('ok') };
    });
    const res = await tool.handler({ candidate_path: 'a.py', inputs: ['err', 'slow', 'big', 'big2', 'cbig'] });
    const r = (res.output as ProbeReport).results;
    expect(r.map((x) => [x.verdict, x.reason])).toEqual([
      ['comparison_unavailable', 'reference_error'],
      ['comparison_unavailable', 'reference_timeout'],
      ['comparison_unavailable', 'reference_output_limit'],
      ['comparison_unavailable', 'reference_output_limit'],
      ['candidate_output_limit', undefined],
    ]);
    expect(calls.filter((c) => c.role === 'candidate')).toHaveLength(1);
    expect(calls.every((c) => c.maxOutputBytes === 16)).toBe(true);
    expect(tool.classify(res)).toBe('success');
  });

  it('reports candidate timeout and non-zero exit per input', async () => {
    const { tool } = build({}, (req) => {
      const input = dec(req.stdin);
      if (req.role === 'candidate' && input === 'slow') return { outcome: 'timeout', exit_code: null };
      if (req.role === 'candidate' && input === 'crash') return { exit_code: 1, stdout: enc('partial') };
      return { stdout: enc('ok') };
    });
    const r = ((await tool.handler({ candidate_path: 'a.py', inputs: ['slow', 'crash', 'fine'] })).output as ProbeReport).results;
    expect(r[0]).toMatchObject({ verdict: 'candidate_timeout', candidate_exit_code: null });
    expect(r[1]).toMatchObject({ verdict: 'candidate_error', candidate_exit_code: 1 });
    expect(r[1].candidate_stdout).toBeUndefined();
    expect(r[2].verdict).toBe('match');
  });

  it('verdict_only carries no expected text, offset, length or preview', async () => {
    const { tool } = build({ reveal: 'verdict_only' }, (req) => ({
      stdout: enc(req.role === 'reference' ? `EXPECTED_${SENTINEL}` : 'other'),
    }));
    const res = await tool.handler({ candidate_path: 'a.py', inputs: ['x', 'y'] });
    const report = res.output as ProbeReport;
    const allowed = ['index', 'input_sha256', 'verdict', 'reason', 'candidate_exit_code'];
    for (const e of report.results) {
      expect(e.verdict).toBe('mismatch');
      for (const k of Object.keys(e)) expect(allowed).toContain(k);
    }
    expect(report.untrusted_fields).toEqual([]);
    expect(JSON.stringify(res)).not.toContain(SENTINEL);
    expect(JSON.stringify(res)).not.toContain('other');
  });

  it('a throwing port never leaks its message and leaves the lifecycle unconfirmed', async () => {
    const { tool, calls } = build({}, () => {
      throw new Error(`boom ${SENTINEL}`);
    });
    const res = await tool.handler({ candidate_path: 'a.py', inputs: ['a', 'b'] });
    expect(JSON.stringify(res)).not.toContain(SENTINEL);
    expect(res.status).toBe('error');
    expect(res.error).toBe('oracle_lifecycle_unconfirmed');
    expect(res.cleanup_confirmed).toBe(false);
    expect(tool.classify(res)).toBe('unknown');
    expect((res.output as ProbeReport).results.map((x) => [x.verdict, x.reason])).toEqual([
      ['not_run', 'infrastructure'],
      ['not_run', 'infrastructure'],
    ]);
    expect(calls).toHaveLength(1);
    expect(tool.completionBlocked()).toBe(true);
    // Redispatch is blocked with zero further port calls.
    const again = await tool.handler({ candidate_path: 'a.py', inputs: ['a'] });
    expect(again).toMatchObject({ status: 'refused', started: false, error: 'oracle_blocked' });
    expect(calls).toHaveLength(1);
  });

  it('unconfirmed cleanup is non-success whatever the verdicts', async () => {
    const { tool } = build({}, (req) => ({ stdout: req.stdin, cleanup_confirmed: req.role === 'reference' }));
    const res = await tool.handler({ candidate_path: 'a.py', inputs: ['a'] });
    expect((res.output as ProbeReport).results[0].verdict).toBe('match');
    expect((res.output as ProbeReport).ok).toBe(false);
    expect(res.status).toBe('error');
    expect(tool.classify(res)).toBe('unknown');
    expect(tool.completionBlocked()).toBe(true);
  });

  it('confirmed infrastructure failure stops further starts and is a known failure', async () => {
    const { tool, calls } = build({}, (req) =>
      req.role === 'candidate' ? { started: false, outcome: 'infrastructure_error', exit_code: null } : { stdout: req.stdin },
    );
    const res = await tool.handler({ candidate_path: 'a.py', inputs: ['a', 'b', 'c'] });
    expect(calls).toHaveLength(2);
    expect(res).toMatchObject({ status: 'error', error: 'oracle_infrastructure', cleanup_confirmed: true });
    expect(tool.classify(res)).toBe('known_failure');
    expect(tool.quota()).toEqual({ probesUsed: 1, inputsUsed: 0 });
    expect(tool.completionBlocked()).toBe(false);
  });

  it('abort between inputs: no further start, remaining not_run, quota released', async () => {
    const ac = new AbortController();
    let candidateRuns = 0;
    const { tool, calls } = build(
      {},
      (req) => {
        if (req.role === 'candidate') {
          candidateRuns += 1;
          if (candidateRuns === 1) ac.abort();
        }
        return { stdout: req.stdin };
      },
      { signal: ac.signal },
    );
    const res = await tool.handler({ candidate_path: 'a.py', inputs: ['a', 'b', 'c'] });
    const report = res.output as ProbeReport;
    expect(report.results.map((x) => [x.verdict, x.reason])).toEqual([
      ['match', undefined],
      ['not_run', 'aborted'],
      ['not_run', 'aborted'],
    ]);
    expect(calls).toHaveLength(2);
    expect(report.lifecycle).toEqual({ containers_started: 2, termination_confirmed: true, cleanup_confirmed: true });
    expect(res.status).toBe('ok');
    expect(tool.quota()).toEqual({ probesUsed: 1, inputsUsed: 1 });
  });

  it('probe wall limit and run deadline are rechecked before every container start', async () => {
    let clock = 0;
    const wall = build({}, (req) => {
      clock += 40000;
      return { stdout: req.stdin };
    }, { now: () => clock });
    const r1 = (await wall.tool.handler({ candidate_path: 'a.py', inputs: ['a', 'b'] })).output as ProbeReport;
    expect(r1.results.map((x) => [x.verdict, x.reason])).toEqual([
      ['match', undefined],
      ['not_run', 'probe_wall_limit'],
    ]);
    expect(wall.calls).toHaveLength(2);

    let clock2 = 0;
    const dl = build({}, (req) => {
      clock2 += 1000;
      return { stdout: req.stdin };
    }, { now: () => clock2, deadlineAt: 500 });
    const r2 = (await dl.tool.handler({ candidate_path: 'a.py', inputs: ['a', 'b'] })).output as ProbeReport;
    // The reference for input 0 had started; the candidate must not start after the deadline.
    expect(r2.results.map((x) => x.reason)).toEqual(['deadline', 'deadline']);
    expect(dl.calls.map((c) => c.role)).toEqual(['reference']);
    expect(r2.lifecycle.containers_started).toBe(1);
    expect(dl.tool.quota().inputsUsed).toBe(0);
  });

  it('refuses with oracle_blocked and zero port calls while recovery is unresolved', async () => {
    const { tool, calls, state } = build({}, echo, { blocked: () => true });
    const res = await tool.handler({ candidate_path: 'a.py', inputs: ['a'] });
    expect(res).toMatchObject({ status: 'refused', started: false, error: 'oracle_blocked' });
    expect(calls).toHaveLength(0);
    expect(state.lockCount).toBe(0);
    expect(tool.quota()).toEqual({ probesUsed: 0, inputsUsed: 0 });
  });

  it('limit and path refusals are started=false with zero port calls', async () => {
    const { tool, calls } = build({ maxProbesPerRun: 2, maxInputsPerProbe: 2, maxTotalInputsPerRun: 3, maxInputBytes: 4 });
    const refuse = async (args: unknown) => {
      const r = await tool.handler(args);
      expect(r.started).toBe(false);
      expect(r.output).toBeUndefined();
      return r.error;
    };
    expect(await refuse({ candidate_path: 'a.py', inputs: ['a', 'b', 'c'] })).toBe('oracle_input_limit');
    expect(await refuse({ candidate_path: 'a.py', inputs: ['12345'] })).toBe('oracle_input_too_large');
    expect(await refuse({ candidate_path: 'a.py', inputs: ['éé1'] })).toBe('oracle_input_too_large');
    for (const p of ['../x.py', '/etc/passwd', 'a/../../b.py', '-c', 'a\\b.py', 'a//b.py', 'link.py']) {
      expect(await refuse({ candidate_path: p, inputs: ['a'] })).toBe('oracle_path_refused');
    }
    expect(await refuse({ candidate_path: 'missing.py', inputs: ['a'] })).toBe('oracle_candidate_not_found');
    expect(await refuse({ candidate_path: 'a.py', inputs: [] })).toBe('invalid_args');
    expect(await refuse({ candidate_path: 'a.py', inputs: ['a'], extra: 1 })).toBe('invalid_args');
    expect(calls).toHaveLength(0);
    expect(tool.quota()).toEqual({ probesUsed: 0, inputsUsed: 0 });

    expect((await tool.handler({ candidate_path: 'a.py', inputs: ['a', 'b'] })).status).toBe('ok');
    expect(await refuse({ candidate_path: 'a.py', inputs: ['a', 'b'] })).toBe('oracle_input_limit');
    expect((await tool.handler({ candidate_path: 'a.py', inputs: ['a'] })).status).toBe('ok');
    expect(await refuse({ candidate_path: 'a.py', inputs: ['a'] })).toBe('oracle_probe_limit');
    expect(calls).toHaveLength(6);
  });

  it('a citation supports one bounded claim and goes stale when the generation changes', async () => {
    const { tool, state } = build();
    const res = await tool.handler({ candidate_path: 'a.py', inputs: ['x', 'bad', 'y'] });
    const report = res.output as ProbeReport;
    const fresh = tool.checkCitation(report, state.generation);
    expect(fresh.status).toBe('supported');
    expect(fresh.claim).toBe(
      `the workspace at generation 1, candidate a.py, matched reference ${makeBundle().sha256} on 2 of 3 probed inputs`,
    );
    expect(fresh).toMatchObject({
      satisfies_task_contract: false,
      satisfies_run_check: false,
      settles_unknown_outcome: false,
      closes_recovery_slot: false,
    });
    // Any workspace mutation, including a helper file only, bumps the generation.
    state.generation += 1;
    expect(tool.checkCitation(report, state.generation).status).toBe('stale_candidate');
  });

  it('declares the tool as idempotent, non-concurrent, never retried and recovery-neutral', () => {
    const { tool } = build();
    expect(tool).toMatchObject({
      name: 'probe_reference',
      idempotent: true,
      concurrentSafe: false,
      autoRetry: false,
      recoveryPolicy: 'neutral',
    });
    expect(tool.inputSchema).toMatchObject({ required: ['candidate_path', 'inputs'], additionalProperties: false });
  });
});
