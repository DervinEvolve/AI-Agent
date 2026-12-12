/**
 * Attempts the existing rootless preflight (cap_isolated_python_mount_28) against
 * the real docker CLI and reports a recorded reason. Nothing here assumes Docker
 * is absent: the probe is always tried and only its actual failure is a skip reason.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { probeIsolatedPython, type DockerCli } from './isolated_python_mount.js';
import { isErrnoLike } from './repo_patch_delivery.js';

export interface RootlessPreflightAttempt {
  ok: boolean;
  reason: string;
}

function dockerExec(argv: string[], timeoutMs: number): { exitCode: number; stdout: string; stderr: string } {
  const r = spawnSync('docker', argv, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
  if (r.error !== undefined) {
    const code = isErrnoLike(r.error) ? r.error.code : undefined;
    throw new Error(`docker_unavailable: ${code ?? r.error.message}`);
  }
  return {
    exitCode: typeof r.status === 'number' ? r.status : -1,
    stdout: typeof r.stdout === 'string' ? r.stdout : '',
    stderr: typeof r.stderr === 'string' ? r.stderr : '',
  };
}

function field(obj: unknown, key: string): unknown {
  return typeof obj === 'object' && obj !== null ? Reflect.get(obj, key) : undefined;
}

function delegatedControllers(): string[] {
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (uid === undefined) return [];
  try {
    const text = readFileSync(
      `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/cgroup.controllers`,
      'utf8',
    );
    return text.split(/\s+/).filter((s) => s.length > 0);
  } catch {
    return [];
  }
}

function firstString(args: unknown[]): string | undefined {
  for (const a of args) if (typeof a === 'string') return a;
  return undefined;
}

/** DockerCli backed by the real `docker` binary on the host. */
export function createHostDockerCli(): DockerCli {
  return {
    async info() {
      const r = dockerExec(['info', '--format', '{{json .}}'], 15_000);
      if (r.exitCode !== 0) {
        throw new Error(`docker_info_failed: exit ${r.exitCode}: ${r.stderr.trim().slice(0, 500)}`);
      }
      const parsed: unknown = JSON.parse(r.stdout);
      const rawSec = field(parsed, 'SecurityOptions');
      const sec: string[] = [];
      if (Array.isArray(rawSec)) {
        for (const s of rawSec) if (typeof s === 'string') sec.push(s);
      }
      const rawCg = String(field(parsed, 'CgroupVersion'));
      const cg = rawCg === '1' ? '1' : rawCg === '2' ? '2' : undefined;
      if (cg === undefined) throw new Error(`docker_info_failed: unrecognised CgroupVersion ${rawCg}`);
      return { SecurityOptions: sec, CgroupVersion: cg, DelegatedControllers: delegatedControllers() };
    },
    async run(argv: string[]) {
      return dockerExec(argv, 30_000);
    },
    async kill(...args: unknown[]) {
      const name = firstString(args);
      if (name !== undefined) dockerExec(['kill', name], 15_000);
    },
    async inspect(...args: unknown[]) {
      const name = firstString(args);
      if (name !== undefined && dockerExec(['inspect', name], 15_000).exitCode === 0) {
        // The existing-container state shape was not visible when this adapter was
        // written, so it fails closed instead of guessing fields.
        throw new Error(`docker_inspect: container ${name} still exists`);
      }
      return { exists: false };
    },
    async rm(...args: unknown[]) {
      const name = firstString(args);
      if (name !== undefined) dockerExec(['rm', '-f', name], 15_000);
    },
  };
}

export async function attemptRootlessPreflight(
  docker: DockerCli = createHostDockerCli(),
): Promise<RootlessPreflightAttempt> {
  try {
    const report: { ok: boolean; code?: string } = await probeIsolatedPython(docker);
    if (report.ok) return { ok: true, reason: 'rootless preflight passed' };
    return { ok: false, reason: `rootless preflight failed: ${report.code ?? 'unknown'}` };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}
