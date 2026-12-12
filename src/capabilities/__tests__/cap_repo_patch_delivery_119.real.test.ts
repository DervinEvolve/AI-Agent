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
    workspaceRoot: overrides.workspaceRoot ?? '/workspace',
    repoWorktree: overrides.repoWorktree ?? '/workspace/repo',
    authoritativeObjectDir: overrides.authoritativeObjectDir ?? '/workspace/objects',
    inputsDir: overrides.inputsDir ?? '/workspace/inputs',
    gitRunner: overrides.gitRunner,
    artifactStore: overrides.artifactStore,
    sizePolicy: overrides.sizePolicy ?? { maxBytes: 1024 * 1024 },
    secretScanner: overrides.secretScanner ?? { scan: async () => false },
    timeoutMs: overrides.timeoutMs ?? 5000,
    quarantine: overrides.quarantine ?? { quarantine: async () => {} },
  };
}

describe('RepoPatchDelivery negative and boundary tests', () => {
  let tempDir: string;
  let workspaceRoot: string;
  let repoWorktree: string;
  let authoritativeObjectDir: string;
  let inputsDir: string;
  let bundlePath: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'repo-patch-test-'));
    workspaceRoot = path.join(tempDir, 'workspace');
    repoWorktree = path.join(workspaceRoot, 'repo');
    authoritativeObjectDir = path.join(workspaceRoot, 'objects');
    inputsDir = path.join(workspaceRoot, 'inputs');
    await fs.mkdir(workspaceRoot, { recursive: true });
    await fs.mkdir(authoritativeObjectDir, { recursive: true });
    await fs.mkdir(inputsDir, { recursive: true });
    bundlePath = await writeBundle(inputsDir);
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('materialize refuses wrong base when git reports missing object', async () => {
    const gitRunner = makeFakeGitRunner((args) => {
      // Simulate failure to resolve base commit
      if (args.includes('checkout') || args.includes('clone')) {
        return failRun('fatal: not a valid object name ' + BASE_SHA);
      }
      return okRun();
    });
    const artifactStore = new InMemoryPatchArtifactStore();
    const deps = makeDeps({ gitRunner, artifactStore, workspaceRoot, repoWorktree, authoritativeObjectDir, inputsDir });
    const delivery = new RepoPatchDelivery(deps);

    const result = await delivery.materialize(bundlePath, BASE_SHA);
    expect(result.outcome).toBe('refused');
    expect(result.started).toBe(false);
    expect(result.slotExempt).toBe(true);
    expect(result.refusalCode).toBe('wrong_base_refused');
  });

  it('inspect rejects forbidden subcommands before invoking git', async () => {
    const gitRunner = makeFakeGitRunner(() => okRun());
    const artifactStore = new InMemoryPatchArtifactStore();
    const deps = makeDeps({ gitRunner, artifactStore, workspaceRoot, repoWorktree, authoritativeObjectDir, inputsDir });
    const delivery = new RepoPatchDelivery(deps);

    const result = await delivery.inspect(['config', '--list']);
    expect(result.outcome).toBe('refused');
    expect(result.started).toBe(false);
    expect(result.slotExempt).toBe(true);
    expect(result.refusalCode).toBe('repo_command_refused');
    expect(gitRunner.calls.length).toBe(0);
  });

  it('export refuses when secret scanner flags content', async () => {
    const gitRunner = makeFakeGitRunner((args) => {
      if (args.includes('write-tree')) return okRun(TREE_SHA + '\n');
      if (args.includes('diff')) return okRun('fake patch');
      if (args.includes('ls-files')) return okRun('file1.txt\nfile2.txt\n');
      return okRun();
    });
    const artifactStore = new InMemoryPatchArtifactStore();
    const secretScanner = { scan: async () => true };
    const deps = makeDeps({
      gitRunner,
      artifactStore,
      workspaceRoot,
      repoWorktree,
      authoritativeObjectDir,
      inputsDir,
      secretScanner,
    });
    const delivery = new RepoPatchDelivery(deps);

    // Create a worktree file to simulate changes
    await fs.mkdir(repoWorktree, { recursive: true });
    await fs.writeFile(path.join(repoWorktree, 'file1.txt'), 'secret content');

    const result = await delivery.exportRepoPatch(BASE_SHA, 'test-call-id');
    expect(result.outcome).toBe('refused');
    expect(result.started).toBe(false);
    expect(result.slotExempt).toBe(true);
    expect(result.refusalCode).toBe('secret_bearing_export_refused');
    expect(artifactStore.list()).toHaveLength(0);
  });

  it('materialize blocks when git is missing', async () => {
    const gitRunner = makeFakeGitRunner(() => failRun('git: command not found'));
    const artifactStore = new InMemoryPatchArtifactStore();
    const deps = makeDeps({ gitRunner, artifactStore, workspaceRoot, repoWorktree, authoritativeObjectDir, inputsDir });
    const delivery = new RepoPatchDelivery(deps);

    const result = await delivery.materialize(bundlePath, BASE_SHA);
    expect(result.outcome).toBe('blocked');
    expect(result.started).toBe(false);
    expect(result.slotExempt).toBe(true);
  });

  it('verifyAcceptance fails on tree mismatch', async () => {
    const gitRunner = makeFakeGitRunner((args) => {
      if (args.includes('write-tree')) return okRun('c'.repeat(40) + '\n');
      return okRun();
    });
    const artifactStore = new InMemoryPatchArtifactStore();
    const deps = makeDeps({ gitRunner, artifactStore, workspaceRoot, repoWorktree, authoritativeObjectDir, inputsDir });
    const delivery = new RepoPatchDelivery(deps);

    const result = await delivery.verifyAcceptance(BASE_SHA, TREE_SHA, '/tmp/fake.patch');
    expect(result.outcome).toBe('fail');
    expect(result.started).toBe(true);
    expect(result.matched).toBe(false);
  });
});
