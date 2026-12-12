import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

/**
 * Repository-backed, opt-in, host-authorized repository-to-patch delivery.
 *
 * This is a single vertical slice on the existing AgentRuntime. It does not add
 * a second executor or agent loop: materialization, read-only inspection,
 * export, and acceptance verification are helper-built git invocations with a
 * frozen argv grammar, and all mutations happen through the normal worktree.
 */

export const CAP_REPO_PATCH_DELIVERY_119 = {
  id: 'cap_repo_patch_delivery_119',
  status: 'active',
  added_epoch: 119,
  description:
    'Repository-backed, opt-in, host-authorized repository-to-patch delivery on the existing AgentRuntime, one vertical slice.',
} as const;

export type RepoPatchOutcome = 'ok' | 'blocked' | 'refused' | 'fail' | 'unknown';

export type RepoPatchRefusalCode =
  | 'repo_transport_refused'
  | 'repo_command_refused'
  | 'path_escape_refused'
  | 'symlink_escape_refused'
  | 'secret_bearing_export_refused'
  | 'oversized_bundle_refused'
  | 'wrong_base_refused'
  | 'missing_prerequisite'
  | 'size_policy_refused';

export interface RepoPatchBaseResult {
  outcome: RepoPatchOutcome;
  started: boolean;
  slotExempt: boolean;
  refusalCode?: RepoPatchRefusalCode;
  detail?: string;
}

export interface MaterializeResult extends RepoPatchBaseResult {
  worktreePath?: string;
  objectDir?: string;
  baseCommit?: string;
}

export interface InspectResult extends RepoPatchBaseResult {
  output?: string;
}

export interface PatchReceipt {
  artifact_id: string;
  sha256: string;
  bytes: number;
  base_commit: string;
  tree_sha: string;
  source_path: string;
  call_id: string;
}

export interface ExportResult extends RepoPatchBaseResult {
  receipt?: PatchReceipt;
}

export interface AcceptanceResult extends RepoPatchBaseResult {
  matched?: boolean;
  treeSha?: string;
}

export interface RunCommandGuardResult {
  allowed: boolean;
  started: boolean;
  slotExempt: boolean;
  outcome: RepoPatchOutcome;
  refusalCode?: RepoPatchRefusalCode;
}

export interface GitRunResult {
  status: number | null;
  stdout: Buffer;
  stderr: Buffer;
  timedOut: boolean;
  error?: Error;
}

export interface GitRunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: Buffer;
  timeoutMs?: number;
}

export interface GitRunner {
  run(args: string[], opts?: GitRunOptions): GitRunResult;
}

export interface PatchArtifactStore {
  commit(input: {
    bytes: Buffer;
    sha256: string;
    baseCommit: string;
    treeSha: string;
    sourcePath: string;
    callId: string;
    authority: string;
  }): Promise<{ artifactId: string; sha256: string }>;
}

export type SecretScanner = (bytes: Buffer) => boolean | Promise<boolean>;

export interface RepoPatchDeliveryDeps {
  gitRunner: GitRunner;
  artifactStore: PatchArtifactStore;
  workspaceRoot: string;
  repoWorktree: string;
  authoritativeObjectDir: string;
  inputsDir: string;
  sizePolicy?: {
    maxBundleBytes?: number;
    maxPatchBytes?: number;
  };
  secretScanner?: SecretScanner;
  timeoutMs?: number;
  quarantineWorkspace?: () => void | Promise<void>;
  logger?: (message: string) => void;
}

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const SAFE_REVISION_RE =
  /^(HEAD|@|[0-9a-f]{7,40}(?:\^[0-9]*)?|HEAD~[0-9]+|refs\/[A-Za-z0-9_.\/-]+)$/;
const SAFE_PATH_RE = /^[A-Za-z0-9_.\/-]+$/;

const ALLOWED_INSPECT_SUBCOMMANDS = new Set([
  'log',
  'show',
  'diff',
  'status',
  'cat-file',
  'ls-files',
]);

const TRANSPORT_SUBCOMMANDS = new Set([
  'fetch',
  'push',
  'pull',
  'clone',
  'remote',
  'submodule',
  'upload-pack',
  'receive-pack',
  'worktree',
  'credential',
  'daemon',
  'http-push',
  'send-pack',
  'bundle',
]);

const COMMAND_REFUSED_SUBCOMMANDS = new Set(['config', 'exec', 'hook']);

const FORBIDDEN_EXACT_ARGS = new Set([
  '--ext-diff',
  '--upload-pack',
  '--receive-pack',
  '--exec',
  '--config',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--bare',
  '--separate-git-dir',
  '--no-replace-objects',
  '--textconv',
  '--submodule',
  '--ignore-submodules',
]);

const FORBIDDEN_ARG_FRAGMENTS = [
  'upload-pack',
  'receive-pack',
  'exec',
  'config',
  'submodule',
  'textconv',
  'git-dir',
  'work-tree',
  'namespace',
  'separate-git-dir',
  'no-replace-objects',
];

const ALLOWED_INSPECT_FLAGS = new Set([
  '--name-only',
  '--name-status',
  '--stat',
  '--patch',
  '--no-patch',
  '--oneline',
  '--decorate',
  '--all',
  '--cached',
  '--binary',
  '--full-index',
  '--no-ext-diff',
  '--no-renames',
  '--find-renames',
  '--find-copies',
  '--raw',
  '--abbrev-commit',
  '--no-abbrev-commit',
  '--relative',
  '--no-relative',
  '--ignore-all-space',
  '--ignore-space-change',
  '--ignore-space-at-eol',
  '--word-diff',
  '--color',
  '--no-color',
]);

const NUMERIC_INSPECT_FLAGS = new Set(['-n', '--max-count', '--max-depth', '--abbrev', '--skip']);

const DIFF_LIKE_SUBCOMMANDS = new Set(['diff', 'log', 'show']);

class SymlinkEscapeError extends Error {
  constructor(
    public readonly linkPath: string,
    public readonly resolvedTarget: string,
  ) {
    super(`symlink escape refused: ${linkPath} -> ${resolvedTarget}`);
    this.name = 'SymlinkEscapeError';
  }
}

class RepoPatchOperationError extends Error {
  constructor(
    public readonly code: 'timeout' | 'git_failed' | 'symlink_escape',
    message: string,
  ) {
    super(message);
    this.name = 'RepoPatchOperationError';
  }
}

function isPathInside(child: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function baseGitEnv(): NodeJS.ProcessEnv {
  return {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  };
}

function baseGitArgs(): string[] {
  return ['--no-pager', '-c', 'core.hooksPath=/dev/null'];
}

function hasForbiddenArg(argv: string[]): boolean {
  return argv.some(
    (arg) =>
      FORBIDDEN_EXACT_ARGS.has(arg) ||
      FORBIDDEN_ARG_FRAGMENTS.some((fragment) => arg.includes(fragment)),
  );
}

function isSafeRevisionOrPath(arg: string): boolean {
  if (arg.length === 0 || arg.includes('\0') || arg.includes('..') || arg.includes(':')) {
    return false;
  }
  if (path.isAbsolute(arg)) {
    return false;
  }
  if (arg.split('/').includes('..')) {
    return false;
  }
  return SAFE_REVISION_RE.test(arg) || SAFE_PATH_RE.test(arg);
}

function validateInspectArgs(
  subcommand: string,
  args: string[],
): { allowed: boolean; refusalCode?: RepoPatchRefusalCode; detail?: string } {
  if (!ALLOWED_INSPECT_SUBCOMMANDS.has(subcommand)) {
    return {
      allowed: false,
      refusalCode: TRANSPORT_SUBCOMMANDS.has(subcommand)
        ? 'repo_transport_refused'
        : 'repo_command_refused',
      detail: `repo_inspect subcommand not allowed: ${subcommand}`,
    };
  }

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') {
      continue;
    }
    if (arg.startsWith('-')) {
      if (ALLOWED_INSPECT_FLAGS.has(arg)) {
        continue;
      }
      if (NUMERIC_INSPECT_FLAGS.has(arg)) {
        const next = args[i + 1];
        if (next !== undefined && /^\d{1,4}$/.test(next) && Number(next) <= 1000) {
          i += 1;
          continue;
        }
        return {
          allowed: false,
          refusalCode: 'repo_command_refused',
          detail: `invalid numeric limit for ${arg}`,
        };
      }
      if (FORBIDDEN_EXACT_ARGS.has(arg) || FORBIDDEN_ARG_FRAGMENTS.some((f) => arg.includes(f))) {
        return {
          allowed: false,
          refusalCode: 'repo_command_refused',
          detail: `forbidden git argument: ${arg}`,
        };
      }
      return {
        allowed: false,
        refusalCode: 'repo_command_refused',
        detail: `unsupported git argument: ${arg}`,
      };
    }

    if (!isSafeRevisionOrPath(arg)) {
      return {
        allowed: false,
        refusalCode: 'repo_command_refused',
        detail: `unsafe revision or path: ${arg}`,
      };
    }
  }

  return { allowed: true };
}

async function assertNoSymlinkEscape(root: string): Promise<void> {
  const entries = await fs.readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isSymbolicLink()) {
      const target = await fs.readlink(full);
      const resolved = path.resolve(path.dirname(full), target);
      if (!isPathInside(resolved, root)) {
        throw new SymlinkEscapeError(full, resolved);
      }
    } else if (entry.isDirectory()) {
      await assertNoSymlinkEscape(full);
    }
  }
}

function defaultSecretScanner(bytes: Buffer): boolean {
  const text = bytes.toString('utf8');
  const patterns = [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    /AKIA[0-9A-Z]{16}/,
    /ghp_[A-Za-z0-9]{36}/,
    /xox[baprs]-[A-Za-z0-9-]{10,}/,
    /sk-[A-Za-z0-9]{20,}/,
    /AIza[0-9A-Za-z_-]{35}/,
    /Bearer [A-Za-z0-9._-]{20,}/i,
  ];
  return patterns.some((pattern) => pattern.test(text));
}

export function createSpawnGitRunner(timeoutMs = 30_000): GitRunner {
  return {
    run(args, opts) {
      const env = {
        ...process.env,
        ...baseGitEnv(),
        ...opts?.env,
      };
      const result = spawnSync('git', args, {
        cwd: opts?.cwd,
        env,
        input: opts?.input,
        timeout: opts?.timeoutMs ?? timeoutMs,
        encoding: 'buffer',
        maxBuffer: 64 * 1024 * 1024,
      });
      const timedOut = result.error?.code === 'ETIMEDOUT' || result.signal === 'SIGTERM';
      return {
        status: result.status,
        stdout: result.stdout ?? Buffer.alloc(0),
        stderr: result.stderr ?? Buffer.alloc(0),
        timedOut,
        error: result.error ? new Error(result.error.message) : undefined,
      };
    },
  };
}

export class InMemoryPatchArtifactStore implements PatchArtifactStore {
  readonly artifacts = new Map<string, Buffer>();

  async commit(input: {
    bytes: Buffer;
    sha256: string;
    baseCommit: string;
    treeSha: string;
    sourcePath: string;
    callId: string;
    authority: string;
  }): Promise<{ artifactId: string; sha256: string }> {
    const artifactId = crypto.randomUUID();
    this.artifacts.set(artifactId, input.bytes);
    return { artifactId, sha256: input.sha256 };
  }
}

export class RepoPatchDelivery {
  constructor(private readonly deps: RepoPatchDeliveryDeps) {}

  async materialize(
    bundlePath: string,
    baseCommit: string,
    callId: string,
  ): Promise<MaterializeResult> {
    return this.materializeTo(
      bundlePath,
      baseCommit,
      this.deps.repoWorktree,
      this.deps.authoritativeObjectDir,
      callId,
    );
  }

  async inspect(
    subcommand: string,
    args: string[],
    _callId: string,
  ): Promise<InspectResult> {
    const validation = validateInspectArgs(subcommand, args);
    if (!validation.allowed) {
      return {
        outcome: 'refused',
        started: false,
        slotExempt: true,
        refusalCode: validation.refusalCode ?? 'repo_command_refused',
        detail: validation.detail,
      };
    }

    const gitArgs = [
      ...baseGitArgs(),
      `--git-dir=${this.deps.authoritativeObjectDir}`,
      `--work-tree=${this.deps.repoWorktree}`,
      subcommand,
    ];
    if (DIFF_LIKE_SUBCOMMANDS.has(subcommand)) {
      gitArgs.push('--no-ext-diff');
    }
    gitArgs.push(...args);

    const result = this.deps.gitRunner.run(gitArgs, {
      cwd: this.deps.repoWorktree,
      env: baseGitEnv(),
      timeoutMs: this.deps.timeoutMs,
    });

    if (result.timedOut) {
      await this.deps.quarantineWorkspace?.();
      return {
        outcome: 'unknown',
        started: true,
        slotExempt: false,
        detail: 'repo_inspect timed out; not auto-retried',
      };
    }

    if (result.status !== 0) {
      return {
        outcome: 'fail',
        started: true,
        slotExempt: false,
        detail: result.stderr.toString('utf8') || result.error?.message,
      };
    }

    return {
      outcome: 'ok',
      started: true,
      slotExempt: false,
      output: result.stdout.toString('utf8'),
    };
  }

  async exportPatch(baseCommit: string, callId: string): Promise<ExportResult> {
    if (!FULL_SHA_RE.test(baseCommit)) {
      return {
        outcome: 'refused',
        started: false,
        slotExempt: true,
        refusalCode: 'wrong_base_refused',
        detail: `base commit is not a full SHA: ${baseCommit}`,
      };
    }

    try {
      await assertNoSymlinkEscape(this.deps.repoWorktree);
    } catch (error) {
      if (error instanceof SymlinkEscapeError) {
        return {
          outcome: 'refused',
          started: false,
          slotExempt: true,
          refusalCode: 'symlink_escape_refused',
          detail: error.message,
        };
      }
      throw error;
    }

    let tempDir: string | undefined;
    try {
      await fs.mkdir(this.deps.workspaceRoot, { recursive: true });
      tempDir = await fs.mkdtemp(path.join(this.deps.workspaceRoot, '.repo-patch-'));
      const tempIndex = path.join(tempDir, 'index');
      const tempObjectDir = path.join(tempDir, 'objects');
      const patchFile = path.join(tempDir, 'patch.diff');

      if (
        isPathInside(patchFile, this.deps.repoWorktree) ||
        isPathInside(patchFile, this.deps.inputsDir)
      ) {
        return {
          outcome: 'refused',
          started: false,
          slotExempt: true,
          refusalCode: 'path_escape_refused',
          detail: 'patch output path overlaps worktree or inputs',
        };
      }

      await fs.mkdir(tempObjectDir, { recursive: true });

      const treeSha = await this.computeWorktreeTree(
        this.deps.repoWorktree,
        this.deps.authoritativeObjectDir,
        tempIndex,
        tempObjectDir,
        callId,
      );

      const diffArgs = [
        ...baseGitArgs(),
        `--git-dir=${this.deps.authoritativeObjectDir}`,
        `--work-tree=${this.deps.repoWorktree}`,
        'diff',
        '--binary',
        '--full-index',
        '--no-ext-diff',
        baseCommit,
        treeSha,
      ];
      const diffResult = this.deps.gitRunner.run(diffArgs, {
        cwd: this.deps.repoWorktree,
        env: {
          ...baseGitEnv(),
          GIT_INDEX_FILE: tempIndex,
          GIT_OBJECT_DIRECTORY: tempObjectDir,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: this.deps.authoritativeObjectDir,
        },
        timeoutMs: this.deps.timeoutMs,
      });

      if (diffResult.timedOut) {
        await this.deps.quarantineWorkspace?.();
        return {
          outcome: 'unknown',
          started: true,
          slotExempt: false,
          detail: 'export diff timed out; workspace quarantined',
        };
      }
      if (diffResult.status !== 0) {
        return {
          outcome: 'fail',
          started: true,
          slotExempt: false,
          detail: diffResult.stderr.toString('utf8') || diffResult.error?.message,
        };
      }

      const patchBytes = diffResult.stdout;
      if (
        this.deps.sizePolicy?.maxPatchBytes !== undefined &&
        patchBytes.length > this.deps.sizePolicy.maxPatchBytes
      ) {
        return {
          outcome: 'refused',
          started: false,
          slotExempt: true,
          refusalCode: 'size_policy_refused',
          detail: `patch bytes ${patchBytes.length} exceed maxPatchBytes ${this.deps.sizePolicy.maxPatchBytes}`,
        };
      }

      await fs.writeFile(patchFile, patchBytes, { flag: 'wx', mode: 0o600 });
      const sha256 = crypto.createHash('sha256').update(patchBytes).digest('hex');

      const scanner = this.deps.secretScanner ?? defaultSecretScanner;
      const secretBearing = await scanner(patchBytes);
      if (secretBearing) {
        await fs.rm(patchFile, { force: true });
        return {
          outcome: 'refused',
          started: false,
          slotExempt: true,
          refusalCode: 'secret_bearing_export_refused',
          detail: 'patch contains secret-bearing content; nothing was written to ArtifactStore',
        };
      }

      const commitResult = await this.deps.artifactStore.commit({
        bytes: patchBytes,
        sha256,
        baseCommit,
        treeSha,
        sourcePath: patchFile,
        callId,
        authority: 'con_artifact_authority_53',
      });

      if (!commitResult.artifactId || commitResult.sha256 !== sha256) {
        return {
          outcome: 'fail',
          started: true,
          slotExempt: false,
          detail: 'ArtifactStore commit did not return the expected artifact id and sha256',
        };
      }

      await fs.rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;

      return {
        outcome: 'ok',
        started: true,
        slotExempt: false,
        receipt: {
          artifact_id: commitResult.artifactId,
          sha256,
          bytes: patchBytes.length,
          base_commit: baseCommit,
          tree_sha: treeSha,
          source_path: patchFile,
          call_id: callId,
        },
      };
    } catch (error) {
      if (tempDir) {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
      if (error instanceof RepoPatchOperationError && error.code === 'timeout') {
        await this.deps.quarantineWorkspace?.();
        return {
          outcome: 'unknown',
          started: true,
          slotExempt: false,
          detail: error.message,
        };
      }
      if (error instanceof SymlinkEscapeError) {
        return {
          outcome: 'refused',
          started: false,
          slotExempt: true,
          refusalCode: 'symlink_escape_refused',
          detail: error.message,
        };
      }
      return {
        outcome: 'fail',
        started: true,
        slotExempt: false,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async verifyAcceptance(request: {
    bundlePath: string;
    baseCommit: string;
    expectedTreeSha: string;
    patchBytes: Buffer;
    callId: string;
    freshWorktree?: string;
    freshObjectDir?: string;
  }): Promise<AcceptanceResult> {
    const freshWorktree =
      request.freshWorktree ?? path.join(this.deps.workspaceRoot, `repo-verify-${request.callId}`);
    const freshObjectDir =
      request.freshObjectDir ??
      path.join(this.deps.workspaceRoot, `repo-verify-objects-${request.callId}`);

    const materialized = await this.materializeTo(
      request.bundlePath,
      request.baseCommit,
      freshWorktree,
      freshObjectDir,
      request.callId,
    );

    if (materialized.outcome !== 'ok') {
      return {
        outcome: materialized.outcome === 'unknown' ? 'unknown' : 'fail',
        started: materialized.started,
        slotExempt: materialized.slotExempt,
        refusalCode: materialized.refusalCode,
        detail: materialized.detail,
      };
    }

    try {
      const applyArgs = [
        ...baseGitArgs(),
        `--git-dir=${freshObjectDir}`,
        `--work-tree=${freshWorktree}`,
        'apply',
        '--binary',
      ];
      const applyResult = this.deps.gitRunner.run(applyArgs, {
        cwd: freshWorktree,
        env: baseGitEnv(),
        input: request.patchBytes,
        timeoutMs: this.deps.timeoutMs,
      });

      if (applyResult.timedOut) {
        await this.deps.quarantineWorkspace?.();
        return {
          outcome: 'unknown',
          started: true,
          slotExempt: false,
          detail: 'acceptance apply timed out; not auto-retried',
        };
      }
      if (applyResult.status !== 0) {
        return {
          outcome: 'fail',
          started: true,
          slotExempt: false,
          detail: applyResult.stderr.toString('utf8') || applyResult.error?.message,
        };
      }

      const tempDir = await fs.mkdtemp(path.join(this.deps.workspaceRoot, '.repo-verify-tree-'));
      try {
        const tempIndex = path.join(tempDir, 'index');
        const tempObjectDir = path.join(tempDir, 'objects');
        await fs.mkdir(tempObjectDir, { recursive: true });
        const treeSha = await this.computeWorktreeTree(
          freshWorktree,
          freshObjectDir,
          tempIndex,
          tempObjectDir,
          request.callId,
        );
        return {
          outcome: 'ok',
          started: true,
          slotExempt: false,
          matched: treeSha === request.expectedTreeSha,
          treeSha,
        };
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
    } catch (error) {
      if (error instanceof RepoPatchOperationError && error.code === 'timeout') {
        await this.deps.quarantineWorkspace?.();
        return {
          outcome: 'unknown',
          started: true,
          slotExempt: false,
          detail: error.message,
        };
      }
      return {
        outcome: 'fail',
        started: true,
        slotExempt: false,
        detail: error instanceof Error ? error.message : String(error),
      };
    } finally {
      await fs.rm(freshWorktree, { recursive: true, force: true }).catch(() => undefined);
      await fs.rm(freshObjectDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  guardRunCommand(argv: string[]): RunCommandGuardResult {
    if (argv.length === 0) {
      return { allowed: true, started: false, slotExempt: false, outcome: 'ok' };
    }
    const basename = path.basename(argv[0]).toLowerCase();
    if (basename !== 'git' && basename !== 'git.exe') {
      return { allowed: true, started: false, slotExempt: false, outcome: 'ok' };
    }

    const subcommand = argv[1];
    if (TRANSPORT_SUBCOMMANDS.has(subcommand)) {
      return {
        allowed: false,
        started: false,
        slotExempt: true,
        outcome: 'refused',
        refusalCode: 'repo_transport_refused',
      };
    }
    if (COMMAND_REFUSED_SUBCOMMANDS.has(subcommand) || hasForbiddenArg(argv)) {
      return {
        allowed: false,
        started: false,
        slotExempt: true,
        outcome: 'refused',
        refusalCode: 'repo_command_refused',
      };
    }
    return {
      allowed: false,
      started: false,
      slotExempt: true,
      outcome: 'refused',
      refusalCode: 'repo_command_refused',
    };
  }

  private async materializeTo(
    bundlePath: string,
    baseCommit: string,
    worktree: string,
    objectDir: string,
    _callId: string,
  ): Promise<MaterializeResult> {
    if (!FULL_SHA_RE.test(baseCommit)) {
      return {
        outcome: 'refused',
        started: false,
        slotExempt: true,
        refusalCode: 'wrong_base_refused',
        detail: `base commit is not a full SHA: ${baseCommit}`,
      };
    }

    if (!isPathInside(worktree, this.deps.workspaceRoot)) {
      return {
        outcome: 'refused',
        started: false,
        slotExempt: true,
        refusalCode: 'path_escape_refused',
        detail: `worktree escapes workspace root: ${worktree}`,
      };
    }
    if (isPathInside(objectDir, worktree)) {
      return {
        outcome: 'refused',
        started: false,
        slotExempt: true,
        refusalCode: 'path_escape_refused',
        detail: `authoritative object dir must be outside worktree: ${objectDir}`,
      };
    }

    let bundleStat;
    try {
      bundleStat = await fs.stat(bundlePath);
    } catch {
      return {
        outcome: 'blocked',
        started: false,
        slotExempt: false,
        refusalCode: 'missing_prerequisite',
        detail: `bundle is missing or unreadable: ${bundlePath}`,
      };
    }
    if (!bundleStat.isFile()) {
      return {
        outcome: 'blocked',
        started: false,
        slotExempt: false,
        refusalCode: 'missing_prerequisite',
        detail: `bundle is not a regular file: ${bundlePath}`,
      };
    }
    if (
      this.deps.sizePolicy?.maxBundleBytes !== undefined &&
      bundleStat.size > this.deps.sizePolicy.maxBundleBytes
    ) {
      return {
        outcome: 'refused',
        started: false,
        slotExempt: true,
        refusalCode: 'oversized_bundle_refused',
        detail: `bundle size ${bundleStat.size} exceeds maxBundleBytes ${this.deps.sizePolicy.maxBundleBytes}`,
      };
    }

    try {
      await fs.lstat(path.join(worktree, '.git'));
      return {
        outcome: 'blocked',
        started: false,
        slotExempt: false,
        refusalCode: 'missing_prerequisite',
        detail: 'worktree already contains a .git entry; refusing to materialize over it',
      };
    } catch {
      // no in-tree .git is the expected state
    }

    try {
      await fs.mkdir(worktree, { recursive: true });
      await fs.mkdir(objectDir, { recursive: true });

      const commands: Array<{ args: string[]; cwd: string }> = [
        {
          args: [...baseGitArgs(), 'init', '--bare', objectDir],
          cwd: this.deps.workspaceRoot,
        },
        {
          args: [
            ...baseGitArgs(),
            `--git-dir=${objectDir}`,
            'bundle',
            'unbundle',
            bundlePath,
          ],
          cwd: this.deps.workspaceRoot,
        },
        {
          args: [
            ...baseGitArgs(),
            `--git-dir=${objectDir}`,
            'update-ref',
            'refs/heads/base',
            baseCommit,
          ],
          cwd: this.deps.workspaceRoot,
        },
        {
          args: [
            ...baseGitArgs(),
            `--git-dir=${objectDir}`,
            `--work-tree=${worktree}`,
            'checkout',
            '--detach',
            baseCommit,
          ],
          cwd: worktree,
        },
      ];

      for (const command of commands) {
        const result = this.deps.gitRunner.run(command.args, {
          cwd: command.cwd,
          env: baseGitEnv(),
          timeoutMs: this.deps.timeoutMs,
        });
        if (result.timedOut) {
          await this.deps.quarantineWorkspace?.();
          return {
            outcome: 'unknown',
            started: true,
            slotExempt: false,
            detail: 'materialization timed out; workspace quarantined',
          };
        }
        if (result.status !== 0) {
          return {
            outcome: 'blocked',
            started: false,
            slotExempt: false,
            refusalCode: 'missing_prerequisite',
            detail: result.stderr.toString('utf8') || result.error?.message,
          };
        }
      }

      await assertNoSymlinkEscape(worktree);

      return {
        outcome: 'ok',
        started: true,
        slotExempt: false,
        worktreePath: worktree,
        objectDir,
        baseCommit,
      };
    } catch (error) {
      if (error instanceof SymlinkEscapeError) {
        return {
          outcome: 'refused',
          started: false,
          slotExempt: true,
          refusalCode: 'symlink_escape_refused',
          detail: error.message,
        };
      }
      return {
        outcome: 'blocked',
        started: false,
        slotExempt: false,
        refusalCode: 'missing_prerequisite',
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async computeWorktreeTree(
    worktree: string,
    authoritativeObjectDir: string,
    tempIndex: string,
    tempObjectDir: string,
    _callId: string,
  ): Promise<string> {
    await assertNoSymlinkEscape(worktree);

    const env = {
      ...baseGitEnv(),
      GIT_INDEX_FILE: tempIndex,
      GIT_OBJECT_DIRECTORY: tempObjectDir,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: authoritativeObjectDir,
    };

    const readTreeArgs = [
      ...baseGitArgs(),
      `--git-dir=${authoritativeObjectDir}`,
      `--work-tree=${worktree}`,
      'read-tree',
      '--empty',
    ];
    const readTreeResult = this.deps.gitRunner.run(readTreeArgs, {
      cwd: worktree,
      env,
      timeoutMs: this.deps.timeoutMs,
    });
    if (readTreeResult.timedOut) {
      throw new RepoPatchOperationError('timeout', 'write-tree preparation timed out');
    }
    if (readTreeResult.status !== 0) {
      throw new RepoPatchOperationError(
        'git_failed',
        readTreeResult.stderr.toString('utf8') || readTreeResult.error?.message,
      );
    }

    const addArgs = [
      ...baseGitArgs(),
      `--git-dir=${authoritativeObjectDir}`,
      `--work-tree=${worktree}`,
      'add',
      '--all',
      '--no-ignore-removal',
      '--',
      '.',
    ];
    const addResult = this.deps.gitRunner.run(addArgs, {
      cwd: worktree,
      env,
      timeoutMs: this.deps.timeoutMs,
    });
    if (addResult.timedOut) {
      throw new RepoPatchOperationError('timeout', 'worktree index add timed out');
    }
    if (addResult.status !== 0) {
      throw new RepoPatchOperationError(
        'git_failed',
        addResult.stderr.toString('utf8') || addResult.error?.message,
      );
    }

    const writeTreeArgs = [
      ...baseGitArgs(),
      `--git-dir=${authoritativeObjectDir}`,
      `--work-tree=${worktree}`,
      'write-tree',
    ];
    const writeTreeResult = this.deps.gitRunner.run(writeTreeArgs, {
      cwd: worktree,
      env,
      timeoutMs: this.deps.timeoutMs,
    });
    if (writeTreeResult.timedOut) {
      throw new RepoPatchOperationError('timeout', 'write-tree timed out');
    }
    if (writeTreeResult.status !== 0) {
      throw new RepoPatchOperationError(
        'git_failed',
        writeTreeResult.stderr.toString('utf8') || writeTreeResult.error?.message,
      );
    }

    const treeSha = writeTreeResult.stdout.toString('utf8').trim();
    if (!FULL_SHA_RE.test(treeSha)) {
      throw new RepoPatchOperationError('git_failed', `write-tree returned invalid tree sha: ${treeSha}`);
    }
    return treeSha;
  }
}

export { defaultSecretScanner };
