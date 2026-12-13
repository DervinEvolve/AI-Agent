import { promises as fs } from 'node:fs';
import { existsSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  HostIssueVerifier,
  type ArtifactStore,
  type CommandResult,
  type CommandRunner,
  type InputManifestEntry,
  type RepositoryAccess,
  type SealedTestBundle,
} from '../cap_issue_verification_121';

class InMemoryArtifactStore implements ArtifactStore {
  constructor(private readonly entries: Map<string, InputManifestEntry>) {}

  resolvePrincipal(artifactId: string): string | undefined {
    return this.entries.get(artifactId)?.principalId;
  }

  getManifest(artifactId: string): InputManifestEntry | undefined {
    return this.entries.get(artifactId);
  }

  getPatchContent(artifactId: string): string | undefined {
    return this.entries.get(artifactId)?.patchContent;
  }
}

class MemoryRepositoryAccess implements RepositoryAccess {
  constructor(private readonly baseDir: string) {}

  async materialize(_sha: string): Promise<string> {
    return this.baseDir;
  }
}

class FakeRunner implements CommandRunner {
  constructor(private readonly fn: (cwd: string, argv: string[]) => CommandResult) {}

  async run(argv: string[], opts: { cwd: string; timeoutMs: number }): Promise<CommandResult> {
    return this.fn(opts.cwd, argv);
  }
}

function makeBundle(overrides: Partial<SealedTestBundle> = {}): SealedTestBundle {
  return {
    tests: [
      {
        path: 'tests/test_ftp.py',
        testName: 'ftp1',
        kind: 'fail_to_pass',
        content: 'def test_ftp1(): pass\n',
      },
      {
        path: 'tests/test_ptp.py',
        testName: 'ptp1',
        kind: 'pass_to_pass',
        content: 'def test_ptp1(): pass\n',
        heldOutBehavioral: true,
      },
    ],
    runner: { argv: ['pytest', '--noconftest', '-q'], timeoutMs: 5_000 },
    baseSha: 'abc123',
    protectedPaths: ['tests/', 'conftest.py', 'pytest.ini'],
    ...overrides,
  };
}

function makeManifest(overrides: Partial<InputManifestEntry> = {}): InputManifestEntry {
  const patchContent =
    overrides.patchContent ??
    'diff --git a/src/main.py b/src/main.py\n--- a/src/main.py\n+++ b/src/main.py\n@@ -1 +1 @@\n-print("old")\n+print("new")\n';
  return {
    artifactId: 'art1',
    principalId: 'principal-1',
    patchContent,
    sha256: require('node:crypto').createHash('sha256').update(patchContent).digest('hex'),
    size: Buffer.byteLength(patchContent, 'utf8'),
    sealedBundle: makeBundle(),
    ...overrides,
  };
}

let baseDir: string;
let tmpRoot: string;

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'issue-verify-test-'));
  baseDir = await fs.mkdtemp(path.join(tmpRoot, 'base-'));
  await fs.mkdir(path.join(baseDir, 'src'), { recursive: true });
  await fs.writeFile(path.join(baseDir, 'src', 'main.py'), 'print("old")\n', 'utf8');
});

afterEach(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe('HostIssueVerifier', () => {
  it('returns resolved when fail-to-pass passes and pass-to-pass still passes', async () => {
    const manifest = makeManifest();
    const store = new InMemoryArtifactStore(new Map([['art1', manifest]]));
    const runner = new FakeRunner((cwd, argv) => {
      if (argv[0] === 'git') return { stdout: '', stderr: '', exitCode: 0, timedOut: false };
      const patched = existsSync(path.join(cwd, '.patched'));
      return {
        stdout: patched ? 'TEST ftp1 PASSED\nTEST ptp1 PASSED\n' : 'TEST ftp1 FAILED\nTEST ptp1 PASSED\n',
        stderr: '',
        exitCode: 0,
        timedOut: false,
      };
    });
    const verifier = new HostIssueVerifier({
      artifactStore: store,
      repoAccess: new MemoryRepositoryAccess(baseDir),
      runner,
    });

    const result = await verifier.verifyIssue('art1');
    expect(result.verdict).toBe('resolved');
    expect(result.reason).toBeUndefined();
    expect(result.submissionCount).toBe(1);
  });

  it('returns unresolved when a fail-to-pass test fails on the patched workspace', async () => {
    const manifest = makeManifest();
    const store = new InMemoryArtifactStore(new Map([['art1', manifest]]));
    const runner = new FakeRunner((cwd, argv) => {
      if (argv[0] === 'git') return { stdout: '', stderr: '', exitCode: 0, timedOut: false };
      const patched = existsSync(path.join(cwd, '.patched'));
      return {
        stdout: patched ? 'TEST ftp1 FAILED\nTEST ptp1 PASSED\n' : 'TEST ftp1 FAILED\nTEST ptp1 PASSED\n',
        stderr: '',
        exitCode: 0,
        timedOut: false,
      };
    });
    const verifier = new HostIssueVerifier({
      artifactStore: store,
      repoAccess: new MemoryRepositoryAccess(baseDir),
      runner,
    });

    const result = await verifier.verifyIssue('art1');
    expect(result.verdict).toBe('unresolved');
    expect(result.reason).toBe('FAIL_TO_PASS_FAILED');
  });

  it('blocks on baseline anomaly when a fail-to-pass test passes on the unpatched base', async () => {
    const manifest = makeManifest();
    const store = new InMemoryArtifactStore(new Map([['art1', manifest]]));
    const runner = new FakeRunner((cwd, argv) => {
      if (argv[0] === 'git') return { stdout: '', stderr: '', exitCode: 0, timedOut: false };
      const patched = existsSync(path.join(cwd, '.patched'));
      return {
        stdout: patched ? 'TEST ftp1 PASSED\nTEST ptp1 PASSED\n' : 'TEST ftp1 PASSED\nTEST ptp1 PASSED\n',
        stderr: '',
        exitCode: 0,
        timedOut: false,
      };
    });
    const verifier = new HostIssueVerifier({
      artifactStore: store,
      repoAccess: new MemoryRepositoryAccess(baseDir),
      runner,
    });

    const result = await verifier.verifyIssue('art1');
    expect(result.verdict).toBe('blocked');
    expect(result.reason).toBe('BASELINE_ANOMALY');
  });

  it('blocks when the patch touches a protected path', async () => {
    const patchContent =
      'diff --git a/tests/test_x.py b/tests/test_x.py\n--- a/tests/test_x.py\n+++ b/tests/test_x.py\n@@ -1 +1 @@\n-x\n+y\n';
    const manifest = makeManifest({ patchContent });
    const store = new InMemoryArtifactStore(new Map([['art1', manifest]]));
    const verifier = new HostIssueVerifier({
      artifactStore: store,
      repoAccess: new MemoryRepositoryAccess(baseDir),
      runner: new FakeRunner(() => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false })),
    });

    const result = await verifier.verifyIssue('art1');
    expect(result.verdict).toBe('blocked');
    expect(result.reason).toBe('PROTECTED_PATH_TOUCHED');
  });

  it('blocks after the host-frozen max submissions', async () => {
    const manifest = makeManifest();
    const store = new InMemoryArtifactStore(new Map([['art1', manifest]]));
    const runner = new FakeRunner((cwd, argv) => {
      if (argv[0] === 'git') return { stdout: '', stderr: '', exitCode: 0, timedOut: false };
      const patched = existsSync(path.join(cwd, '.patched'));
      return {
        stdout: patched ? 'TEST ftp1 PASSED\nTEST ptp1 PASSED\n' : 'TEST ftp1 FAILED\nTEST ptp1 PASSED\n',
        stderr: '',
        exitCode: 0,
        timedOut: false,
      };
    });
    const verifier = new HostIssueVerifier({
      artifactStore: store,
      repoAccess: new MemoryRepositoryAccess(baseDir),
      runner,
      maxSubmissions: 2,
    });

    const first = await verifier.verifyIssue('art1');
    const second = await verifier.verifyIssue('art1');
    const third = await verifier.verifyIssue('art1');
    expect(first.verdict).toBe('resolved');
    expect(second.verdict).toBe('resolved');
    expect(third.verdict).toBe('blocked');
    expect(third.reason).toBe('MAX_SUBMISSIONS_EXCEEDED');
    expect(third.submissionCount).toBe(2);
  });

  it('blocks when the patch integrity check fails', async () => {
    const manifest = makeManifest({ sha256: 'deadbeef'.repeat(8) });
    const store = new InMemoryArtifactStore(new Map([['art1', manifest]]));
    const verifier = new HostIssueVerifier({
      artifactStore: store,
      repoAccess: new MemoryRepositoryAccess(baseDir),
      runner: new FakeRunner(() => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false })),
    });

    const result = await verifier.verifyIssue('art1');
    expect(result.verdict).toBe('blocked');
    expect(result.reason).toBe('PATCH_INTEGRITY_MISMATCH');
  });

  it('blocks when no sealed tests run on the patched workspace', async () => {
    const manifest = makeManifest();
    const store = new InMemoryArtifactStore(new Map([['art1', manifest]]));
    const runner = new FakeRunner((cwd, argv) => {
      if (argv[0] === 'git') return { stdout: '', stderr: '', exitCode: 0, timedOut: false };
      const patched = existsSync(path.join(cwd, '.patched'));
      return {
        stdout: patched ? '' : 'TEST ftp1 FAILED\nTEST ptp1 PASSED\n',
        stderr: '',
        exitCode: 0,
        timedOut: false,
      };
    });
    const verifier = new HostIssueVerifier({
      artifactStore: store,
      repoAccess: new MemoryRepositoryAccess(baseDir),
      runner,
    });

    const result = await verifier.verifyIssue('art1');
    expect(result.verdict).toBe('blocked');
    expect(result.reason).toBe('TESTS_CANNOT_RUN');
  });
});
