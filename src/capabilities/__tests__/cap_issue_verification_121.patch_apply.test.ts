import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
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

function makeBundle(): SealedTestBundle {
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
  };
}

describe('HostIssueVerifier patch application', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cap121-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('blocks with PATCH_APPLY_FAILED when git apply exits non-zero', async () => {
    const patchContent = 'diff --git a/file b/file\n';
    const sha256 = createHash('sha256').update(patchContent).digest('hex');
    const bundle = makeBundle();
    const entry = {
      artifactId: 'a1',
      principalId: 'p1',
      sha256,
      size: Buffer.byteLength(patchContent),
      patchContent,
      sealedBundle: bundle,
      bundle: bundle,
      sealedTestBundle: bundle,
    } as unknown as InputManifestEntry;

    const store = new InMemoryArtifactStore(new Map([['a1', entry]]));
    const repo = new MemoryRepositoryAccess(tmpDir);
    const runner = new FakeRunner((_cwd, argv) => {
      if (argv.includes('apply')) {
        return { exitCode: 1, code: 1, stdout: '', stderr: 'error: patch failed' } as CommandResult;
      }
      return { exitCode: 0, code: 0, stdout: '', stderr: '' } as CommandResult;
    });

    const verifier = new HostIssueVerifier(store, repo, runner);
    const result = await verifier.verify('a1');

    expect(result.verdict).toBe('blocked');
    expect(result.reason).toBe('PATCH_APPLY_FAILED');
  });
});
