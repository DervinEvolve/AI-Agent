import { randomBytes } from 'node:crypto';
import { existsSync, promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { OracleExecPort, OracleExecRequest, OracleExecResult, OracleExecRole } from './types';

/**
 * Minimal Docker CLI surface the oracle needs. It is structurally separate
 * from the run_code DockerCli because the oracle must pass stdin bytes and
 * must never receive stderr. An adapter over the real CLI discards stderr.
 */
export interface OracleDockerCli {
  run(
    argv: string[],
    opts: { stdin: Uint8Array; timeoutMs: number; maxStdoutBytes: number; signal?: AbortSignal },
  ): Promise<{
    exitCode: number | null;
    stdout: Uint8Array;
    timedOut: boolean;
    stdoutTruncated: boolean;
  }>;
  kill(name: string): Promise<void>;
  inspect(name: string): Promise<{ exists: boolean }>;
  rm(name: string): Promise<void>;
}

export interface DockerOracleOptions {
  /** Must be digest-pinned: name@sha256:<64 hex>. */
  image: string;
  /** Run-scoped workspace volume name. Mounted read-only, candidate containers only. */
  workspaceVolume: string;
  /** Host-frozen candidate argv; exactly one element must be '{candidate_path}'. */
  candidateArgv?: readonly string[];
  /** Host directory under which per-execution bundle stages are created. Default: os.tmpdir(). */
  stageRoot?: string;
  /** Workspace, checkpoint, artifact and trial-copy roots. The stage may not live under any of them. */
  forbiddenRoots?: readonly string[];
  memory?: string;
  pidsLimit?: number;
  cpus?: string;
  nameFor?: (role: OracleExecRole) => string;
}

export const ORACLE_BUNDLE_TARGET = '/oracle';
export const ORACLE_BUNDLE_FILE = 'reference.py';
const PLACEHOLDER = '{candidate_path}';

function isInside(child: string, root: string): boolean {
  const c = path.resolve(child);
  const r = path.resolve(root);
  return c === r || c.startsWith(r + path.sep);
}

function notStarted(): OracleExecResult {
  return {
    started: false,
    outcome: 'infrastructure_error',
    exit_code: null,
    stdout: new Uint8Array(0),
    termination_confirmed: true,
    cleanup_confirmed: true,
  };
}

/**
 * Docker-backed execution port. The reference runs with the bundle bind-mounted
 * read-only from a per-execution host stage and no workspace; the candidate runs
 * with /workspace read-only and no bundle. Both are network-less.
 */
export function createDockerOracleExecPort(docker: OracleDockerCli, options: DockerOracleOptions): OracleExecPort {
  if (!/@sha256:[0-9a-f]{64}$/.test(options.image)) {
    throw new Error('unpinned_image');
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(options.workspaceVolume)) {
    throw new Error('invalid_workspace_volume');
  }
  const template = options.candidateArgv ?? ['python3', '-B', PLACEHOLDER];
  if (template.filter((a) => a === PLACEHOLDER).length !== 1) {
    throw new Error('invalid_candidate_argv_template');
  }
  const stageRoot = path.resolve(options.stageRoot ?? tmpdir());
  for (const root of options.forbiddenRoots ?? []) {
    if (isInside(stageRoot, root)) throw new Error('stage_root_inside_forbidden_root');
  }
  const memory = options.memory ?? '256m';
  const pids = String(options.pidsLimit ?? 64);
  const cpus = options.cpus ?? '0.5';
  const nameFor =
    options.nameFor ?? ((role: OracleExecRole) => `oracle-${role}-${randomBytes(8).toString('hex')}`);

  const baseArgv = (name: string, role: OracleExecRole): string[] => [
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
    memory,
    '--memory-swap',
    memory,
    '--pids-limit',
    pids,
    '--cpus',
    cpus,
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,size=16m',
    '--env',
    'PYTHONDONTWRITEBYTECODE=1',
    '--env',
    'PYTHONUNBUFFERED=1',
    '--label',
    `ai_agent.oracle_role=${role}`,
  ];

  async function run(request: OracleExecRequest): Promise<OracleExecResult> {
    const role = request.role;
    const name = nameFor(role);
    let stageDir: string | undefined;
    let argv: string[];

    if (role === 'reference') {
      if (!request.bundle || request.candidate) return notStarted();
      try {
        stageDir = await fsp.mkdtemp(path.join(stageRoot, 'oracle-ref-'));
        // Traversable but not listable by others; the container user reads the file by name.
        await fsp.chmod(stageDir, 0o711);
        await fsp.writeFile(path.join(stageDir, ORACLE_BUNDLE_FILE), request.bundle.bytes, { mode: 0o444 });
      } catch {
        if (stageDir) await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {});
        const clean = !stageDir || !existsSync(stageDir);
        return { ...notStarted(), cleanup_confirmed: clean };
      }
      argv = [
        ...baseArgv(name, role),
        '--mount',
        `type=bind,source=${stageDir},target=${ORACLE_BUNDLE_TARGET},readonly`,
        '--workdir',
        '/tmp',
        options.image,
        'python3',
        '-I',
        '-B',
        `${ORACLE_BUNDLE_TARGET}/${ORACLE_BUNDLE_FILE}`,
      ];
    } else {
      if (!request.candidate || request.bundle) return notStarted();
      const p = request.candidate.path;
      if (p.length === 0 || p.startsWith('/') || p.startsWith('-') || p.split('/').includes('..')) {
        return notStarted();
      }
      argv = [
        ...baseArgv(name, role),
        '--mount',
        `type=volume,source=${options.workspaceVolume},target=/workspace,readonly`,
        '--workdir',
        '/workspace',
        options.image,
        ...template.map((a) => (a === PLACEHOLDER ? p : a)),
      ];
    }

    let res: Awaited<ReturnType<OracleDockerCli['run']>> | undefined;
    try {
      res = await docker.run(argv, {
        stdin: request.stdin,
        timeoutMs: request.timeoutMs,
        maxStdoutBytes: request.maxOutputBytes,
        signal: request.signal,
      });
    } catch {
      res = undefined;
    }

    if (!res || res.timedOut) {
      await docker.kill(name).catch(() => {});
    }

    let containerGone = false;
    try {
      let exists = (await docker.inspect(name)).exists;
      if (exists) {
        await docker.rm(name);
        exists = (await docker.inspect(name)).exists;
      }
      containerGone = !exists;
    } catch {
      containerGone = false;
    }

    let stageGone = true;
    if (stageDir) {
      await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {});
      stageGone = !existsSync(stageDir);
    }

    const exited = res !== undefined && !res.timedOut && res.exitCode !== null;
    const termination_confirmed = containerGone || exited;
    const cleanup_confirmed = containerGone && stageGone;

    if (!res) {
      return {
        started: true,
        outcome: 'infrastructure_error',
        exit_code: null,
        stdout: new Uint8Array(0),
        termination_confirmed,
        cleanup_confirmed,
      };
    }
    if (res.timedOut) {
      return {
        started: true,
        outcome: 'timeout',
        exit_code: null,
        stdout: new Uint8Array(0),
        termination_confirmed,
        cleanup_confirmed,
      };
    }
    if (res.stdoutTruncated || res.stdout.length > request.maxOutputBytes) {
      return {
        started: true,
        outcome: 'output_limit',
        exit_code: res.exitCode,
        stdout: new Uint8Array(0),
        termination_confirmed,
        cleanup_confirmed,
      };
    }
    return {
      started: true,
      outcome: 'completed',
      exit_code: res.exitCode,
      stdout: res.stdout,
      termination_confirmed,
      cleanup_confirmed,
    };
  }

  return { run };
}
