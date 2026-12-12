import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import {
  RepoPatchDelivery,
  InMemoryPatchArtifactStore,
  type GitRunOptions,
  type GitRunResult,
  type RepoPatchDeliveryDeps,
} from '../cap_repo_patch_delivery_119';

function makeFakeGitRunner(
  handler: (args: string[], opts?: GitRunOptions) => GitRunResult,
): { run: (args: string[], opts?: GitRunOptions) => GitRunResult; calls: Array<{ args: string[]; opts?: GitRunOptions }> } {
  const calls: Array<{ args: string[]; opts?: GitRunOptions }> = [];
  return {
    run(args, opts) {
      calls.push({ args, opts });
      return handler(args, opts);
    },
    calls,
  };
}

function okRun(stdout = ''): GitRunResult {
  return { status: 0, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0), timedOut: false };
}

function failRun(stderr = 'git failed'): GitRunResult {
  return { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.from(stderr), timedOut: false };
}

const TREE_SHA = 'a'.repeat(40);
const BASE_SHA = 'b'.repeat(40);

async function writeBundle(dir: string, name = 'bundle.git', content = 'bundle-bytes'): Promise<string> {
  const bundlePath = path.join(dir, name);
  await fs.writeFile(bundlePath, content);
  return bundlePath;
}

function makeDeps(
  overrides: Partial<RepoPatchDeliveryDeps> & {
    gitRunner: RepoPatchDeliveryDeps['gitRunner'];
    artifactStore: RepoPatchDeliveryDeps['artifactStore'];
  },
): RepoPatchDeliveryDeps {
  return {
    workspaceRoot: overrides.workspaceRoot,
    repoWorktree: overrides.repoWorktree,
    authoritativeObjectDir: overrides.authoritativeObjectDir,
    inputsDir: overrides.inputsDir,
    gitRunner: overrides.gitRunner,
    artifactStore: overrides.artifactStore,
    sizePolicy: overrides.sizePolicy,
    secretScanner: overrides.secretScanner,
    timeoutMs: overrides.timeoutMs,
    quarantineWorkspace: overrides.quarantineWorkspace,
  };
}

let root: string;
let worktree: string;
let objectDir: string;
let inputsDir: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'repo-patch-test-'));
  worktree = path.join(root, 'workspace', 'repo');
  objectDir = path.join(root, 'objects');
  inputsDir = path.join(root, 'inputs');
  await fs.mkdir(inputsDir, { recursive: true });
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('cap_repo_patch_delivery_119', () => {
  it('materializes a bundle at the pinned base with helper-built argv', async () => {
    const bundlePath = await writeBundle(root);
    const runner = makeFakeGitRunner(() => okRun());
    const store = new InMemoryPatchArtifactStore();
    const delivery = new RepoPatchDelivery(
      makeDeps({
        workspaceRoot: root,
        repoWorktree: worktree,
        authoritativeObjectDir: objectDir,
        inputsDir,
        gitRunner: runner,
        artifactStore: store,
      }),
    );

    const result = await delivery.materialize(bundlePath, BASE_SHA, 'call-1');
    expect(result.outcome).toBe('ok');
    expect(result.started).toBe(true);
    expect(result.worktreePath).toBe(worktree);
    expect(runner.calls.some((call) => call.args.includes('init'))).toBe(true);
    expect(runner.calls.some((call) => call.args.includes('bundle'))).toBe(true);
    expect(runner.calls.some((call) => call.args.includes('checkout'))).toBe(true);
  });

  it('refuses a wrong base before starting any git command', async () => {
    const bundlePath = await writeBundle(root);
    const runner = makeFakeGitRunner(() => okRun());
    const store = new InMemoryPatchArtifactStore();
    const delivery = new RepoPatchDelivery(
      makeDeps({
        workspaceRoot: root,
        repoWorktree: worktree,
        authoritativeObjectDir: objectDir,
        inputsDir,
        gitRunner: runner,
        artifactStore: store,
      }),
    );

    const result = await delivery.materialize(bundlePath, 'not-a-sha', 'call-1');
    expect(result.outcome).toBe('refused');
    expect(result.started).toBe(false);
    expect(result.slotExempt).toBe(true);
    expect(result.refusalCode).toBe('wrong_base_refused');
    expect(runner.calls).toHaveLength(0);
  });

  it('reports blocked when the bundle is missing', async () => {
    const runner = makeFakeGitRunner(() => okRun());
    const store = new InMemoryPatchArtifactStore();
    const delivery = new RepoPatchDelivery(
      makeDeps({
        workspaceRoot: root,
        repoWorktree: worktree,
        authoritativeObjectDir: objectDir,
        inputsDir,
        gitRunner: runner,
        artifactStore: store,
      }),
    );

    const result = await delivery.materialize(path.join(root, 'missing.git'), BASE_SHA, 'call-1');
    expect(result.outcome).toBe('blocked');
    expect(result.started).toBe(false);
    expect(result.refusalCode).toBe('missing_prerequisite');
    expect(runner.calls).toHaveLength(0);
  });

  it('refuses an oversized bundle before starting', async () => {
    const bundlePath = await writeBundle(root, 'bundle.git', 'x'.repeat(128));
    const runner = makeFakeGitRunner(() => okRun());
    const store = new InMemoryPatchArtifactStore();
    const delivery = new RepoPatchDelivery(
      makeDeps({
        workspaceRoot: root,
        repoWorktree: worktree,
        authoritativeObjectDir: objectDir,
        inputsDir,
        gitRunner: runner,
        artifactStore: store,
        sizePolicy: { maxBundleBytes: 64 },
      }),
    );

    const result = await delivery.materialize(bundlePath, BASE_SHA, 'call-1');
    expect(result.outcome).toBe('refused');
    expect(result.started).toBe(false);
    expect(result.slotExempt).toBe(true);
    expect(result.refusalCode).toBe('oversized_bundle_refused');
    expect(runner.calls).toHaveLength(0);
  });

  it('refuses a worktree path escape', async () => {
    const bundlePath = await writeBundle(root);
    const escapedWorktree = path.join(root, '..', 'escaped-repo');
    const runner = makeFakeGitRunner(() => okRun());
    const store = new InMemoryPatchArtifactStore();
    const delivery = new RepoPatchDelivery(
      makeDeps({
        workspaceRoot: root,
        repoWorktree: escapedWorktree,
        authoritativeObjectDir: objectDir,
        inputsDir,
        gitRunner: runner,
        artifactStore: store,
      }),
    );

    const result = await delivery.materialize(bundlePath, BASE_SHA, 'call-1');
    expect(result.outcome).toBe('refused');
    expect(result.started).toBe(false);
    expect(result.slotExempt).toBe(true);
    expect(result.refusalCode).toBe('path_escape_refused');
  });

  it('refuses a symlink escape after materialization', async () => {
    const bundlePath = await writeBundle(root);
    const runner = makeFakeGitRunner(() => okRun());
    const store = new InMemoryPatchArtifactStore();
    const delivery = new RepoPatchDelivery(
      makeDeps({
        workspaceRoot: root,
        repoWorktree: worktree,
        authoritativeObjectDir: objectDir,
        inputsDir,
        gitRunner: runner,
        artifactStore: store,
      }),
    );

    await fs.mkdir(worktree, { recursive: true });
    await fs.symlink(path.join(root, 'outside.txt'), path.join(worktree, 'escape-link'));

    const result = await delivery.materialize(bundlePath, BASE_SHA, 'call-1');
    expect(result.outcome).toBe('refused');
    expect(result.started).toBe(false);
    expect(result.slotExempt).toBe(true);
    expect(result.refusalCode).toBe('symlink_escape_refused');
  });

  it('exports a patch and commits it to the artifact store with a receipt', async () => {
    await fs.mkdir(worktree, { recursive: true });
    await fs.writeFile(path.join(worktree, 'file.txt'), 'hello');
    const patchBytes = Buffer.from('diff --git a/file.txt b/file.txt\n');

    const runner = makeFakeGitRunner((args) => {
      if (args.includes('write-tree')) {
        return okRun(TREE_SHA);
      }
      if (args.includes('diff')) {
        return okRun(patchBytes.toString('utf8'));
      }
      return okRun();
    });
    const store = new InMemoryPatchArtifactStore();
    const delivery = new RepoPatchDelivery(
      makeDeps({
        workspaceRoot: root,
        repoWorktree: worktree,
        authoritativeObjectDir: objectDir,
        inputsDir,
        gitRunner: runner,
        artifactStore: store,
        secretScanner: () => false,
      }),
    );

    const result = await delivery.exportPatch(BASE_SHA, 'call-export');
    expect(result.outcome).toBe('ok');
    expect(result.receipt).toBeDefined();
    expect(result.receipt?.base_commit).toBe(BASE_SHA);
    expect(result.receipt?.tree_sha).toBe(TREE_SHA);
    expect(result.receipt?.bytes).toBe(patchBytes.length);
    expect(result.receipt?.sha256).toBe(crypto.createHash('sha256').update(patchBytes).digest('hex'));
    expect(store.artifacts.has(result.receipt!.artifact_id)).toBe(true);
  });

  it('refuses a secret-bearing export and writes nothing to the artifact store', async () => {
    await fs.mkdir(worktree, { recursive: true });
    await fs.writeFile(path.join(worktree, 'file.txt'), 'secret');
    const patchBytes = Buffer.from('-----BEGIN RSA PRIVATE KEY-----\nsecret\n');

    const runner = makeFakeGitRunner((args) => {
      if (args.includes('write-tree')) {
        return okRun(TREE_SHA);
      }
      if (args.includes('diff')) {
        return okRun(patchBytes.toString('utf8'));
      }
      return okRun();
    });
    const store = new InMemoryPatchArtifactStore();
    const delivery = new RepoPatchDelivery(
      makeDeps({
        workspaceRoot: root,
        repoWorktree: worktree,
        authoritativeObjectDir: objectDir,
        inputsDir,
        gitRunner: runner,
        artifactStore: store,
        secretScanner: () => true,
      }),
    );

    const result = await delivery.exportPatch(BASE_SHA, 'call-secret');
    expect(result.outcome).toBe('refused');
    expect(result.started).toBe(false);
    expect(result.slotExempt).toBe(true);
    expect(result.refusalCode).toBe('secret_bearing_export_refused');
    expect(store.artifacts.size).toBe(0);
  });

  it('acceptance verifier matches the recorded tree sha', async () => {
    const bundlePath = await writeBundle(root);
    const patchBytes = Buffer.from('diff --git a/file.txt b/file.txt\n');
    const runner = makeFakeGitRunner((args) => {
      if (args.includes('write-tree')) {
        return okRun(TREE_SHA);
      }
      return okRun();
    });
    const store = new InMemoryPatchArtifactStore();
    const delivery = new RepoPatchDelivery(
      makeDeps({
        workspaceRoot: root,
        repoWorktree: worktree,
        authoritativeObjectDir: objectDir,
        inputsDir,
        gitRunner: runner,
        artifactStore: store,
      }),
    );

    const result = await delivery.verifyAcceptance({
      bundlePath,
      baseCommit: BASE_SHA,
      expectedTreeSha: TREE_SHA,
      patchBytes,
      callId: 'call-verify',
    });
    expect(result.outcome).toBe('ok');
    expect(result.matched).toBe(true);
    expect(result.treeSha).toBe(TREE_SHA);
  });

  it('acceptance verifier fails when git apply fails', async () => {
    const bundlePath = await writeBundle(root);
    const patchBytes = Buffer.from('bad patch');
    const runner = makeFakeGitRunner((args) => {
      if (args.includes('apply')) {
        return failRun('apply rejected');
      }
      return okRun();
    });
    const store = new InMemoryPatchArtifactStore();
    const delivery = new RepoPatchDelivery(
      makeDeps({
        workspaceRoot: root,
        repoWorktree: worktree,
        authoritativeObjectDir: objectDir,
        inputsDir,
        gitRunner: runner,
        artifactStore: store,
      }),
    );

    const result = await delivery.verifyAcceptance({
      bundlePath,
      baseCommit: BASE_SHA,
      expectedTreeSha: TREE_SHA,
      patchBytes,
      callId: 'call-verify-fail',
    });
    expect(result.outcome).toBe('fail');
    expect(result.matched).toBeUndefined();
  });

  it('guards run_command against git and transport subcommands', () => {
    const runner = makeFakeGitRunner(() => okRun());
    const store = new InMemoryPatchArtifactStore();
    const delivery = new RepoPatchDelivery(
      makeDeps({
        workspaceRoot: root,
        repoWorktree: worktree,
        authoritativeObjectDir: objectDir,
        inputsDir,
        gitRunner: runner,
        artifactStore: store,
      }),
    );

    expect(delivery.guardRunCommand(['git', 'fetch', 'origin'])).toMatchObject({
      allowed: false,
      started: false,
      slotExempt: true,
      refusalCode: 'repo_transport_refused',
    });
    expect(delivery.guardRunCommand(['git', 'config', 'user.name'])).toMatchObject({
      allowed: false,
      started: false,
      slotExempt: true,
      refusalCode: 'repo_command_refused',
    });
    expect(delivery.guardRunCommand(['git', 'status'])).toMatchObject({
      allowed: false,
      started: false,
      slotExempt: true,
      refusalCode: 'repo_command_refused',
    });
    expect(delivery.guardRunCommand(['ls', '-la'])).toMatchObject({ allowed: true });
  });

  it('repo_inspect is idempotent and refuses unsafe grammar before start', async () => {
    const runner = makeFakeGitRunner(() => okRun('same-output'));
    const store = new InMemoryPatchArtifactStore();
    const delivery = new RepoPatchDelivery(
      makeDeps({
        workspaceRoot: root,
        repoWorktree: worktree,
        authoritativeObjectDir: objectDir,
        inputsDir,
        gitRunner: runner,
        artifactStore: store,
      }),
    );

    const first = await delivery.inspect('log', ['-n', '5', '--', 'file.txt'], 'call-inspect');
    const second = await delivery.inspect('log', ['-n', '5', '--', 'file.txt'], 'call-inspect');
    expect(first).toEqual(second);
    expect(first.output).toBe('same-output');

    const refused = await delivery.inspect('config', ['user.name'], 'call-inspect');
    expect(refused.outcome).toBe('refused');
    expect(refused.started).toBe(false);
    expect(refused.slotExempt).toBe(true);
    expect(refused.refusalCode).toBe('repo_command_refused');
  });
});
