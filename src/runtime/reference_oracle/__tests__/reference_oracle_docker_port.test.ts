import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { createDockerOracleExecPort, type OracleDockerCli } from '../index';

const IMAGE = 'python@sha256:' + 'a'.repeat(64);
const enc = (s: string) => new TextEncoder().encode(s);

interface FakeState {
  calls: string[];
  runArgv: string[][];
  runOpts: Array<{ stdin: Uint8Array; timeoutMs: number; maxStdoutBytes: number }>;
}

function makeDocker(
  over: Partial<OracleDockerCli> = {},
  onRun?: (argv: string[]) => void,
): { docker: OracleDockerCli; state: FakeState } {
  const state: FakeState = { calls: [], runArgv: [], runOpts: [] };
  const base: OracleDockerCli = {
    async run(argv, opts) {
      onRun?.(argv);
      return { exitCode: 0, stdout: enc('out'), timedOut: false, stdoutTruncated: false };
    },
    async kill() {},
    async inspect() {
      return { exists: false };
    },
    async rm() {},
  };
  const impl = { ...base, ...over };
  const docker: OracleDockerCli = {
    async run(argv, opts) {
      state.calls.push('run');
      state.runArgv.push(argv);
      state.runOpts.push(opts);
      return impl.run(argv, opts);
    },
    async kill(name) {
      state.calls.push(`kill:${name}`);
      return impl.kill(name);
    },
    async inspect(name) {
      state.calls.push(`inspect:${name}`);
      return impl.inspect(name);
    },
    async rm(name) {
      state.calls.push(`rm:${name}`);
      return impl.rm(name);
    },
  };
  return { docker, state };
}

const COMMON = (name: string, role: string) => [
  'run',
  '--name',
  name,
  '--rm',
  '-i',
  '--network',
  'none',
  '--read-only',
  '--cap-drop',
  'ALL',
  '--security-opt',
  'no-new-privileges',
  '--user',
  '65534:65534',
  '--memory',
  '256m',
  '--memory-swap',
  '256m',
  '--pids-limit',
  '64',
  '--cpus',
  '0.5',
  '--tmpfs',
  '/tmp:rw,noexec,nosuid,size=16m',
  '--env',
  'PYTHONDONTWRITEBYTECODE=1',
  '--env',
  'PYTHONUNBUFFERED=1',
  '--label',
  `ai_agent.oracle_role=${role}`,
];

describe('reference_oracle docker exec port (fake DockerCli)', () => {
  let stageRoot: string;
  beforeEach(() => {
    stageRoot = mkdtempSync(path.join(tmpdir(), 'oracle-test-'));
  });
  afterEach(() => {
    rmSync(stageRoot, { recursive: true, force: true });
  });

  const opts = () => ({
    image: IMAGE,
    workspaceVolume: 'ws_run_1',
    stageRoot,
    nameFor: (role: 'reference' | 'candidate') => `oracle-${role}-t`,
  });

  it('launches the candidate with /workspace read-only, no network and no bundle', async () => {
    const { docker, state } = makeDocker();
    const port = createDockerOracleExecPort(docker, opts());
    const res = await port.run({
      role: 'candidate',
      stdin: enc('in'),
      timeoutMs: 5000,
      maxOutputBytes: 65536,
      candidate: { path: 'src/solve.py' },
    });
    expect(res).toMatchObject({
      started: true,
      outcome: 'completed',
      exit_code: 0,
      termination_confirmed: true,
      cleanup_confirmed: true,
    });
    expect(new TextDecoder().decode(res.stdout)).toBe('out');
    expect(state.runArgv[0]).toEqual([
      ...COMMON('oracle-candidate-t', 'candidate'),
      '--mount',
      'type=volume,source=ws_run_1,target=/workspace,readonly',
      '--workdir',
      '/workspace',
      IMAGE,
      'python3',
      '-B',
      'src/solve.py',
    ]);
    expect(state.runArgv[0].join(' ')).not.toContain('/oracle');
    expect(state.runOpts[0]).toMatchObject({ timeoutMs: 5000, maxStdoutBytes: 65536 });
    expect(new TextDecoder().decode(state.runOpts[0].stdin)).toBe('in');
    expect(state.calls).toEqual(['run', 'inspect:oracle-candidate-t']);
    expect(readdirSync(stageRoot)).toEqual([]);
  });

  it('launches the reference with the bundle read-only, no workspace, and removes the stage', async () => {
    let stagedSource = '';
    let stagedContent = '';
    const { docker, state } = makeDocker({}, (argv) => {
      const mount = argv[argv.indexOf('--mount') + 1];
      stagedSource = /source=([^,]+)/.exec(mount)?.[1] ?? '';
      stagedContent = readFileSync(path.join(stagedSource, 'reference.py'), 'utf8');
    });
    const port = createDockerOracleExecPort(docker, opts());
    const res = await port.run({
      role: 'reference',
      stdin: enc('in'),
      timeoutMs: 1234,
      maxOutputBytes: 100,
      bundle: { reference_id: 'r', bytes: enc('print(1)\n') },
    });
    expect(res).toMatchObject({ started: true, outcome: 'completed', cleanup_confirmed: true });
    expect(stagedContent).toBe('print(1)\n');
    expect(stagedSource.startsWith(stageRoot + path.sep)).toBe(true);
    expect(state.runArgv[0]).toEqual([
      ...COMMON('oracle-reference-t', 'reference'),
      '--mount',
      `type=bind,source=${stagedSource},target=/oracle,readonly`,
      '--workdir',
      '/tmp',
      IMAGE,
      'python3',
      '-I',
      '-B',
      '/oracle/reference.py',
    ]);
    const joined = state.runArgv[0].join(' ');
    expect(joined).not.toContain('/workspace');
    expect(joined).not.toContain('ws_run_1');
    // Stage removal is part of cleanup.
    expect(existsSync(stagedSource)).toBe(false);
    expect(readdirSync(stageRoot)).toEqual([]);
  });

  it('kills on timeout, removes a lingering container and confirms cleanup', async () => {
    let inspects = 0;
    const { docker, state } = makeDocker({
      run: async () => ({ exitCode: null, stdout: enc('partial'), timedOut: true, stdoutTruncated: false }),
      inspect: async () => ({ exists: ++inspects === 1 }),
    });
    const port = createDockerOracleExecPort(docker, opts());
    const res = await port.run({
      role: 'candidate',
      stdin: enc(''),
      timeoutMs: 10,
      maxOutputBytes: 100,
      candidate: { path: 'a.py' },
    });
    expect(res).toMatchObject({
      started: true,
      outcome: 'timeout',
      exit_code: null,
      termination_confirmed: true,
      cleanup_confirmed: true,
    });
    expect(res.stdout.length).toBe(0);
    expect(state.calls).toEqual([
      'run',
      'kill:oracle-candidate-t',
      'inspect:oracle-candidate-t',
      'rm:oracle-candidate-t',
      'inspect:oracle-candidate-t',
    ]);
  });

  it('reports unconfirmed cleanup when the container cannot be removed, and still removes the stage', async () => {
    const { docker } = makeDocker({
      run: async () => {
        throw new Error('daemon gone');
      },
      inspect: async () => ({ exists: true }),
    });
    const port = createDockerOracleExecPort(docker, opts());
    const res = await port.run({
      role: 'reference',
      stdin: enc(''),
      timeoutMs: 10,
      maxOutputBytes: 100,
      bundle: { reference_id: 'r', bytes: enc('x') },
    });
    expect(res).toMatchObject({
      started: true,
      outcome: 'infrastructure_error',
      termination_confirmed: false,
      cleanup_confirmed: false,
    });
    expect(readdirSync(stageRoot)).toEqual([]);
  });

  it('treats truncated stdout as output_limit and returns no bytes', async () => {
    const { docker } = makeDocker({
      run: async () => ({ exitCode: 0, stdout: enc('x'.repeat(10)), timedOut: false, stdoutTruncated: true }),
    });
    const res = await createDockerOracleExecPort(docker, opts()).run({
      role: 'candidate',
      stdin: enc(''),
      timeoutMs: 10,
      maxOutputBytes: 10,
      candidate: { path: 'a.py' },
    });
    expect(res.outcome).toBe('output_limit');
    expect(res.stdout.length).toBe(0);
  });

  it('refuses cross-wired requests and unsafe paths without starting a container', async () => {
    const { docker, state } = makeDocker();
    const port = createDockerOracleExecPort(docker, opts());
    const base = { stdin: enc(''), timeoutMs: 10, maxOutputBytes: 10 };
    const bundle = { reference_id: 'r', bytes: enc('x') };
    const results = [
      await port.run({ ...base, role: 'candidate', candidate: { path: 'a.py' }, bundle }),
      await port.run({ ...base, role: 'reference', bundle, candidate: { path: 'a.py' } }),
      await port.run({ ...base, role: 'reference' }),
      await port.run({ ...base, role: 'candidate', candidate: { path: '../x.py' } }),
      await port.run({ ...base, role: 'candidate', candidate: { path: '-c' } }),
    ];
    for (const r of results) expect(r).toMatchObject({ started: false, outcome: 'infrastructure_error' });
    expect(state.calls).toEqual([]);
    expect(readdirSync(stageRoot)).toEqual([]);
  });

  it('rejects unpinned images, bad templates and a stage root inside a forbidden root', () => {
    const { docker } = makeDocker();
    expect(() => createDockerOracleExecPort(docker, { ...opts(), image: 'python:3.12-slim' })).toThrow('unpinned_image');
    expect(() => createDockerOracleExecPort(docker, { ...opts(), candidateArgv: ['python3'] })).toThrow(
      'invalid_candidate_argv_template',
    );
    expect(() => createDockerOracleExecPort(docker, { ...opts(), forbiddenRoots: [path.dirname(stageRoot)] })).toThrow(
      'stage_root_inside_forbidden_root',
    );
    expect(() => createDockerOracleExecPort(docker, { ...opts(), workspaceVolume: 'a,b' })).toThrow(
      'invalid_workspace_volume',
    );
  });
});
