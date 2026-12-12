/**
 * Repo patch delivery (cap_repo_patch_delivery_119, delivery_retry_120).
 *
 * Host-side export helper and verifier that drive real git:
 *  - exportRepoPatch: temp index + temp object directory, add -A (never follows
 *    symlinks), write-tree, then exactly
 *    git diff --binary --full-index --no-ext-diff --no-textconv <base> <tree>.
 *  - verifyRepoPatch: fresh clone, temp index at base, git apply --binary --cached
 *    (index only, the worktree is never read or written), cat-file -e for required
 *    blobs in the verifier's own temp object directory, write-tree, compare.
 *
 * Refusals raised before any git process starts are started=false, slot_exempt=true.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ZERO_OID_RE = /^0+$/;

/** Type guard for errors carrying an errno-style string code (the e119 TS2339 repair). */
export function isErrnoLike(e: unknown): e is Error & { code?: string } {
  if (!(e instanceof Error)) return false;
  const code: unknown = Reflect.get(e, 'code');
  return code === undefined || typeof code === 'string';
}

export function isOid(value: unknown): value is string {
  return typeof value === 'string' && OID_RE.test(value);
}

export class RepoPatchArgvError extends Error {
  readonly code: 'invalid_oid' | 'invalid_log_request';
  constructor(code: 'invalid_oid' | 'invalid_log_request', message: string) {
    super(message);
    this.name = 'RepoPatchArgvError';
    this.code = code;
  }
}

function requireOid(value: string, what: string): string {
  if (!isOid(value)) {
    throw new RepoPatchArgvError('invalid_oid', `${what} must be a full lowercase hex object id`);
  }
  return value;
}

/** Config pinned on every git invocation made by this module. */
export const PINNED_GIT_CONFIG: readonly string[] = [
  '-c', 'core.fileMode=true',
  '-c', 'core.autocrlf=false',
  '-c', 'core.symlinks=true',
  '-c', 'core.quotePath=true',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'gc.auto=0',
  '-c', 'commit.gpgSign=false',
];

export const DIFF_SAFETY_FLAGS: readonly string[] = ['--no-ext-diff', '--no-textconv'];

/** The export diff. Exactly: git diff --binary --full-index --no-ext-diff --no-textconv <base> <tree>. */
export function buildExportDiffArgv(baseCommit: string, treeSha: string): string[] {
  return [
    'diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv',
    requireOid(baseCommit, 'base_commit'),
    requireOid(treeSha, 'tree_sha'),
  ];
}

export function buildRawDiffArgv(baseCommit: string, treeSha: string): string[] {
  return [
    'diff', '--raw', '--no-abbrev', '-z', '--no-renames', '--no-ext-diff', '--no-textconv',
    requireOid(baseCommit, 'base_commit'),
    requireOid(treeSha, 'tree_sha'),
  ];
}

export function buildShowArgv(oid: string): string[] {
  return ['show', '--no-ext-diff', '--no-textconv', requireOid(oid, 'oid')];
}

export function buildLogArgv(opts: { rev: string; maxCount: number; patch: boolean }): string[] {
  if (!Number.isInteger(opts.maxCount) || opts.maxCount < 1 || opts.maxCount > 1000) {
    throw new RepoPatchArgvError('invalid_log_request', 'maxCount must be an integer in 1..1000');
  }
  const rev = requireOid(opts.rev, 'rev');
  const patchFlags = opts.patch ? ['-p', '--no-ext-diff', '--no-textconv'] : [];
  return ['log', `--max-count=${opts.maxCount}`, ...patchFlags, rev];
}

export function buildStatusArgv(): string[] {
  return ['status', '--porcelain=v1', '-z'];
}

export function buildCatFileExistsArgv(oid: string): string[] {
  return ['cat-file', '-e', requireOid(oid, 'oid')];
}

export function buildLsFilesArgv(): string[] {
  return ['ls-files', '-z', '--stage'];
}

/**
 * diff_flags_amendment_120 as a checkable predicate: diff, show and patch-emitting
 * log argvs must carry both flags; everything else must carry neither.
 */
export function diffFlagsPolicyOk(argv: readonly string[]): boolean {
  const cmd = argv[0];
  const hasExt = argv.includes('--no-ext-diff');
  const hasTextconv = argv.includes('--no-textconv');
  const logWithPatch = cmd === 'log' && (argv.includes('-p') || argv.includes('--patch'));
  if (cmd === 'diff' || cmd === 'show' || logWithPatch) return hasExt && hasTextconv;
  return !hasExt && !hasTextconv;
}

export interface GitResult {
  exitCode: number;
  stdout: Buffer;
  stderr: string;
  spawnErrorCode?: string;
}

export function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: tmpdir(),
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'repo-patch',
    GIT_AUTHOR_EMAIL: 'repo-patch@invalid',
    GIT_COMMITTER_NAME: 'repo-patch',
    GIT_COMMITTER_EMAIL: 'repo-patch@invalid',
    ...extra,
  };
}

/** Runs real git with pinned config and a scrubbed environment. */
export function runGit(
  argv: readonly string[],
  opts: { cwd: string; env?: Record<string, string>; timeoutMs?: number },
): GitResult {
  const r = spawnSync('git', [...PINNED_GIT_CONFIG, ...argv], {
    cwd: opts.cwd,
    env: gitEnv(opts.env ?? {}),
    timeout: opts.timeoutMs ?? 30_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const stdout = Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.alloc(0);
  const stderr = Buffer.isBuffer(r.stderr) ? r.stderr.toString('utf8') : '';
  if (r.error !== undefined) {
    const code = isErrnoLike(r.error) ? r.error.code : undefined;
    const base: GitResult = { exitCode: -1, stdout, stderr: stderr || r.error.message };
    return code === undefined ? base : { ...base, spawnErrorCode: code };
  }
  return { exitCode: typeof r.status === 'number' ? r.status : -1, stdout, stderr };
}

export function gitAvailable(): { ok: boolean; reason: string } {
  const r = runGit(['--version'], { cwd: tmpdir(), timeoutMs: 10_000 });
  if (r.exitCode === 0) return { ok: true, reason: r.stdout.toString('utf8').trim() };
  return { ok: false, reason: `git unavailable: ${r.spawnErrorCode ?? r.stderr.trim()}` };
}

export type RepoPatchRefusalCode =
  | 'invalid_base_commit'
  | 'invalid_tree_sha'
  | 'invalid_oid'
  | 'invalid_repo_dir'
  | 'invalid_patch';

export interface RepoPatchRefusal {
  ok: false;
  status: 'error';
  started: false;
  slot_exempt: true;
  code: RepoPatchRefusalCode;
  message: string;
}

export type RepoPatchFailureCode =
  | 'git_unavailable'
  | 'base_commit_missing'
  | 'index_failed'
  | 'write_tree_failed'
  | 'diff_failed'
  | 'raw_diff_unparseable'
  | 'export_blob_missing'
  | 'materialize_failed'
  | 'apply_failed'
  | 'verifier_blob_missing'
  | 'tree_mismatch';

export interface RepoPatchFailure {
  ok: false;
  status: 'error';
  started: true;
  slot_exempt: false;
  code: RepoPatchFailureCode;
  message: string;
  verifier_tree_sha?: string;
}

function refuse(code: RepoPatchRefusalCode, message: string): RepoPatchRefusal {
  return { ok: false, status: 'error', started: false, slot_exempt: true, code, message };
}

function fail(code: RepoPatchFailureCode, message: string): RepoPatchFailure {
  return { ok: false, status: 'error', started: true, slot_exempt: false, code, message };
}

function gitFail(code: RepoPatchFailureCode, what: string, r: GitResult): RepoPatchFailure {
  if (r.spawnErrorCode === 'ENOENT') return fail('git_unavailable', 'git executable not found');
  return fail(code, `${what} exited ${r.exitCode}: ${r.stderr.trim().slice(0, 2000)}`);
}

function isRepoDir(dir: unknown): dir is string {
  return typeof dir === 'string' && dir.length > 0 && existsSync(join(dir, '.git', 'objects'));
}

export interface RepoPatchEntry {
  path: string;
  status: string;
  old_mode: string;
  new_mode: string;
  old_oid: string;
  new_oid: string;
  /** True when the new blob was written into the export helper's own temp object directory. */
  new_blob_in_export_object_dir: boolean;
}

export interface RepoPatchExport {
  ok: true;
  status: 'ok';
  started: true;
  base_commit: string;
  tree_sha: string;
  patch: Buffer;
  patch_sha256: string;
  diff_argv: string[];
  entries: RepoPatchEntry[];
}

export type ExportRepoPatchResult = RepoPatchExport | RepoPatchRefusal | RepoPatchFailure;

export function exportRepoPatch(req: { repoDir: string; baseCommit: string }): ExportRepoPatchResult {
  if (!isOid(req.baseCommit)) {
    return refuse('invalid_base_commit', 'base_commit must be a full lowercase hex commit id');
  }
  if (!isRepoDir(req.repoDir)) {
    return refuse('invalid_repo_dir', 'repo_dir is not a git working tree with a .git directory');
  }
  const repoDir = resolve(req.repoDir);
  const base = req.baseCommit;

  const baseCheck = runGit(['cat-file', '-e', `${base}^{commit}`], { cwd: repoDir });
  if (baseCheck.exitCode !== 0) return gitFail('base_commit_missing', 'git cat-file -e base', baseCheck);

  const tmp = mkdtempSync(join(tmpdir(), 'repo-patch-export-'));
  try {
    const objDir = join(tmp, 'objects');
    mkdirSync(objDir);
    const env = {
      GIT_INDEX_FILE: join(tmp, 'index'),
      GIT_OBJECT_DIRECTORY: objDir,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: join(repoDir, '.git', 'objects'),
    };

    const readTree = runGit(['read-tree', base], { cwd: repoDir, env });
    if (readTree.exitCode !== 0) return gitFail('index_failed', 'git read-tree', readTree);

    // add never follows symlinks; new blobs (binary included) land in objDir.
    const add = runGit(['add', '-A', '--', '.'], { cwd: repoDir, env });
    if (add.exitCode !== 0) return gitFail('index_failed', 'git add', add);

    const writeTree = runGit(['write-tree'], { cwd: repoDir, env });
    const treeSha = writeTree.stdout.toString('utf8').trim();
    if (writeTree.exitCode !== 0 || !isOid(treeSha)) {
      return gitFail('write_tree_failed', 'git write-tree', writeTree);
    }

    const diffArgv = buildExportDiffArgv(base, treeSha);
    const diff = runGit(diffArgv, { cwd: repoDir, env });
    if (diff.exitCode !== 0) return gitFail('diff_failed', 'git diff', diff);

    const raw = runGit(buildRawDiffArgv(base, treeSha), { cwd: repoDir, env });
    if (raw.exitCode !== 0) return gitFail('diff_failed', 'git diff --raw', raw);

    const entries: RepoPatchEntry[] = [];
    const tokens = raw.stdout.toString('utf8').split('\0');
    for (let i = 0; i < tokens.length; i += 2) {
      const meta = tokens[i];
      if (meta === undefined || meta === '') break;
      const path = tokens[i + 1];
      const [oldModeRaw, newMode, oldOid, newOid, status] = meta.split(' ');
      if (
        path === undefined || path === '' ||
        oldModeRaw === undefined || !oldModeRaw.startsWith(':') ||
        newMode === undefined || oldOid === undefined || newOid === undefined || status === undefined
      ) {
        return fail('raw_diff_unparseable', 'could not parse git diff --raw output');
      }
      let inExportDir = false;
      if (!ZERO_OID_RE.test(newOid) && newMode !== '160000') {
        const existsArgv = buildCatFileExistsArgv(newOid);
        inExportDir =
          runGit(existsArgv, { cwd: repoDir, env: { GIT_OBJECT_DIRECTORY: objDir } }).exitCode === 0;
        if (!inExportDir && runGit(existsArgv, { cwd: repoDir }).exitCode !== 0) {
          return fail('export_blob_missing', `blob ${newOid} for ${path} was not written`);
        }
      }
      entries.push({
        path,
        status,
        old_mode: oldModeRaw.slice(1),
        new_mode: newMode,
        old_oid: oldOid,
        new_oid: newOid,
        new_blob_in_export_object_dir: inExportDir,
      });
    }

    return {
      ok: true,
      status: 'ok',
      started: true,
      base_commit: base,
      tree_sha: treeSha,
      patch: diff.stdout,
      patch_sha256: createHash('sha256').update(diff.stdout).digest('hex'),
      diff_argv: diffArgv,
      entries,
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export interface RepoPatchVerification {
  ok: true;
  status: 'ok';
  started: true;
  verifier_tree_sha: string;
  tree_sha: string;
  /** Each required oid was confirmed with git cat-file -e in the verifier's temp object directory. */
  blob_checks: { oid: string; present_in_verifier_object_dir: true }[];
}

export type VerifyRepoPatchResult = RepoPatchVerification | RepoPatchRefusal | RepoPatchFailure;

export function verifyRepoPatch(req: {
  sourceRepoDir: string;
  baseCommit: string;
  treeSha: string;
  patch: Buffer;
  requiredBlobOids?: readonly string[];
}): VerifyRepoPatchResult {
  if (!isOid(req.baseCommit)) {
    return refuse('invalid_base_commit', 'base_commit must be a full lowercase hex commit id');
  }
  if (!isOid(req.treeSha)) {
    return refuse('invalid_tree_sha', 'tree_sha must be a full lowercase hex tree id');
  }
  if (!Buffer.isBuffer(req.patch)) return refuse('invalid_patch', 'patch must be a Buffer');
  const required = req.requiredBlobOids ?? [];
  for (const oid of required) {
    if (!isOid(oid)) return refuse('invalid_oid', 'required blob ids must be full lowercase hex');
  }
  if (!isRepoDir(req.sourceRepoDir)) {
    return refuse('invalid_repo_dir', 'source repo is not a git working tree with a .git directory');
  }
  const source = resolve(req.sourceRepoDir);

  const tmp = mkdtempSync(join(tmpdir(), 'repo-patch-verify-'));
  try {
    const work = join(tmp, 'work');
    const clone = runGit(['clone', '-q', '--no-checkout', '--no-hardlinks', source, work], {
      cwd: tmp,
      timeoutMs: 60_000,
    });
    if (clone.exitCode !== 0) return gitFail('materialize_failed', 'git clone', clone);

    const baseCheck = runGit(['cat-file', '-e', `${req.baseCommit}^{commit}`], { cwd: work });
    if (baseCheck.exitCode !== 0) return gitFail('base_commit_missing', 'git cat-file -e base', baseCheck);

    const objDir = join(tmp, 'objects');
    mkdirSync(objDir);
    const env = {
      GIT_INDEX_FILE: join(tmp, 'index'),
      GIT_OBJECT_DIRECTORY: objDir,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: join(work, '.git', 'objects'),
    };

    const readTree = runGit(['read-tree', req.baseCommit], { cwd: work, env });
    if (readTree.exitCode !== 0) return gitFail('index_failed', 'git read-tree', readTree);

    if (req.patch.length > 0) {
      const patchFile = join(tmp, 'delivery.patch');
      writeFileSync(patchFile, req.patch);
      // --cached: index only. The worktree is never read or written, so nothing is followed.
      const apply = runGit(['apply', '--binary', '--cached', '--whitespace=nowarn', patchFile], {
        cwd: work,
        env,
      });
      if (apply.exitCode !== 0) return gitFail('apply_failed', 'git apply --binary', apply);
    }

    const blobChecks: { oid: string; present_in_verifier_object_dir: true }[] = [];
    for (const oid of required) {
      const r = runGit(buildCatFileExistsArgv(oid), { cwd: work, env: { GIT_OBJECT_DIRECTORY: objDir } });
      if (r.exitCode !== 0) {
        return fail('verifier_blob_missing', `blob ${oid} is absent from the verifier object directory`);
      }
      blobChecks.push({ oid, present_in_verifier_object_dir: true });
    }

    const writeTree = runGit(['write-tree'], { cwd: work, env });
    const verifierTree = writeTree.stdout.toString('utf8').trim();
    if (writeTree.exitCode !== 0 || !isOid(verifierTree)) {
      return gitFail('write_tree_failed', 'git write-tree', writeTree);
    }
    if (verifierTree !== req.treeSha) {
      return {
        ...fail('tree_mismatch', `verifier tree ${verifierTree} != recorded tree_sha ${req.treeSha}`),
        verifier_tree_sha: verifierTree,
      };
    }
    return {
      ok: true,
      status: 'ok',
      started: true,
      verifier_tree_sha: verifierTree,
      tree_sha: req.treeSha,
      blob_checks: blobChecks,
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
