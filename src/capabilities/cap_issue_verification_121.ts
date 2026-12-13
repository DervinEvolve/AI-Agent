import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Host-owned, sealed-test verification of repository patches.
 *
 * This is the fallback slice for cap_issue_verification_121. It does not
 * require cap_repo_patch_delivery_119: the host ingests the candidate patch as
 * a regular file in the principal-bound InputManifest together with a sealed
 * test bundle and a pinned base SHA. The agent can inspect the repository and
 * edit only through workspace mutators; the sealed bundle is never mounted
 * into the agent's run workspace.
 *
 * The verifier materializes a fresh checkout at the pinned base, applies the
 * patch with `git apply --binary`, overlays the sealed tests read-only, runs a
 * baseline on the unpatched base, and then runs the sealed tests with the
 * pinned tokenized-argv runner invocation in a separate fresh workspace.
 * Verdicts are host-computed and bounded to a small, host-frozen reason enum.
 */

export type TestKind = 'fail_to_pass' | 'pass_to_pass';
export type TestOutcome = 'pass' | 'fail' | 'error' | 'timeout' | 'not_run';
export type Verdict = 'resolved' | 'unresolved' | 'blocked';

export type VerificationReasonCode =
  | 'PATCH_APPLY_FAILED'
  | 'MISSING_PREREQUISITES'
  | 'BASELINE_ANOMALY'
  | 'TESTS_CANNOT_RUN'
  | 'NO_TESTS_RUN'
  | 'FAIL_TO_PASS_FAILED'
  | 'PASS_TO_PASS_FAILED'
  | 'MAX_SUBMISSIONS_EXCEEDED'
  | 'PATCH_INTEGRITY_MISMATCH'
  | 'PROTECTED_PATH_TOUCHED';

export interface SealedTestFile {
  /** Repository-relative path for the test file. */
  path: string;
  /** Test name used to match runner output. */
  testName: string;
  kind: TestKind;
  content: string;
  /** At least one held-out behavioral pass-to-pass test should be true. */
  heldOutBehavioral?: boolean;
}

export interface SealedTestRunner {
  /** Tokenized argv, executed with shell:false. */
  argv: string[];
  timeoutMs?: number;
}

export interface SealedTestBundle {
  tests: SealedTestFile[];
  runner: SealedTestRunner;
  baseSha: string;
  /** Paths the patch must not touch (test paths, harness config, conftest, runner config). */
  protectedPaths?: string[];
}

export interface InputManifestEntry {
  artifactId: string;
  principalId: string;
  patchContent: string;
  sha256: string;
  size: number;
  sealedBundle: SealedTestBundle;
}

export interface ArtifactStore {
  resolvePrincipal(artifactId: string): string | undefined;
  getManifest(artifactId: string): InputManifestEntry | undefined;
  getPatchContent(artifactId: string): string | undefined;
}

export interface RepositoryAccess {
  /**
   * Materialize a fresh checkout at the pinned SHA. The returned path must be
   * a directory whose contents can be copied into a verification workspace.
   */
  materialize(sha: string): Promise<string>;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
}

export interface CommandRunner {
  run(
    argv: string[],
    opts: { cwd: string; timeoutMs: number; env?: Record<string, string> }
  ): Promise<CommandResult>;
}

export interface PerTestResult {
  testName: string;
  outcome: TestOutcome;
}

export interface VerifyIssueResponse {
  verdict: Verdict;
  reason: VerificationReasonCode | undefined;
  submissionCount: number;
}

export interface HostIssueVerifierOptions {
  artifactStore: ArtifactStore;
  repoAccess: RepositoryAccess;
  runner?: CommandRunner;
  maxSubmissions?: number;
}

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function byteLength(content: string): number {
  return Buffer.byteLength(content, 'utf8');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function touchesProtectedPaths(patchContent: string, protectedPaths: string[]): boolean {
  if (protectedPaths.length === 0) return false;
  const lines = patchContent.split(/\r?\n/);
  const touched = new Set<string>();
  for (const line of lines) {
    const m = line.match(/^diff --git a\/(\S+) b\/(\S+)/);
    if (m) {
      touched.add(m[1]);
      touched.add(m[2]);
      continue;
    }
    const old = line.match(/^--- a\/(\S+)/);
    if (old) touched.add(old[1]);
    const neu = line.match(/^\+\+\+ b\/(\S+)/);
    if (neu) touched.add(neu[1]);
  }
  return [...touched].some((touchedPath) =>
    protectedPaths.some(
      (protectedPath) =>
        touchedPath === protectedPath ||
        touchedPath.startsWith(protectedPath.endsWith('/') ? protectedPath : protectedPath + '/')
    )
  );
}

async function copyDirectory(src: string, dest: string): Promise<void> {
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyDirectory(srcPath, destPath);
    } else if (entry.isFile()) {
      await fs.copyFile(srcPath, destPath);
    }
  }
}

async function overlaySealedTests(dir: string, tests: SealedTestFile[]): Promise<void> {
  for (const test of tests) {
    const target = path.join(dir, test.path);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, test.content, 'utf8');
    await fs.chmod(target, 0o444);
  }
}

function parseTestOutcomes(result: CommandResult, tests: SealedTestFile[]): PerTestResult[] {
  const lines = `${result.stdout}\n${result.stderr}`.split(/\r?\n/);
  if (result.timedOut) {
    return tests.map((t) => ({ testName: t.testName, outcome: 'timeout' as const }));
  }

  const outcomes: PerTestResult[] = [];
  for (const test of tests) {
    let outcome: TestOutcome = 'not_run';
    const marker = new RegExp(
      `TEST\\s+${escapeRegExp(test.testName)}\\s+(PASSED|FAILED|ERROR|TIMEOUT|NOT_RUN)`,
      'i'
    );
    for (const line of lines) {
      const m = line.match(marker);
      if (m) {
        outcome = m[1].toLowerCase() as TestOutcome;
        break;
      }
    }
    if (outcome === 'not_run') {
      const namePattern = new RegExp(escapeRegExp(test.testName), 'i');
      for (const line of lines) {
        if (namePattern.test(line)) {
          if (/PASSED/i.test(line)) outcome = 'pass';
          else if (/FAILED/i.test(line)) outcome = 'fail';
          else if (/ERROR/i.test(line)) outcome = 'error';
          else if (/TIMEOUT/i.test(line)) outcome = 'timeout';
          break;
        }
      }
    }
    outcomes.push({ testName: test.testName, outcome });
  }
  return outcomes;
}

export class LocalProcessRunner implements CommandRunner {
  async run(
    argv: string[],
    opts: { cwd: string; timeoutMs: number; env?: Record<string, string> }
  ): Promise<CommandResult> {
    return new Promise((resolve) => {
      const child = spawn(argv[0], argv.slice(1), {
        cwd: opts.cwd,
        env: { ...process.env, ...opts.env },
        shell: false,
      });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, opts.timeoutMs);
      child.stdout.on('data', (d) => (stdout += d.toString()));
      child.stderr.on('data', (d) => (stderr += d.toString()));
      child.on('error', () => {
        clearTimeout(timer);
        resolve({ stdout, stderr, exitCode: null, timedOut });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ stdout, stderr, exitCode: code, timedOut });
      });
    });
  }
}

export class GitWorktreeRepositoryAccess implements RepositoryAccess {
  constructor(
    private readonly repoPath: string,
    private readonly runner: CommandRunner = new LocalProcessRunner()
  ) {}

  async materialize(sha: string): Promise<string> {
    const dest = await fs.mkdtemp(path.join(os.tmpdir(), 'issue-verify-worktree-'));
    const res = await this.runner.run(
      ['git', '-C', this.repoPath, 'worktree', 'add', '--detach', dest, sha],
      { cwd: this.repoPath, timeoutMs: 60_000 }
    );
    if (res.exitCode !== 0) {
      throw new Error(`git worktree add failed: ${res.stderr || res.stdout}`);
    }
    return dest;
  }
}

export class HostIssueVerifier {
  private readonly maxSubmissions: number;
  private readonly submissions = new Map<string, number>();
  private readonly runner: CommandRunner;

  constructor(private readonly options: HostIssueVerifierOptions) {
    this.maxSubmissions = options.maxSubmissions ?? 2;
    this.runner = options.runner ?? new LocalProcessRunner();
  }

  async verifyIssue(artifactId: string, principalId?: string): Promise<VerifyIssueResponse> {
    const principal = principalId ?? this.options.artifactStore.resolvePrincipal(artifactId);
    if (!principal) {
      return { verdict: 'blocked', reason: 'MISSING_PREREQUISITES', submissionCount: 0 };
    }

    const key = `${principal}:${artifactId}`;
    const current = this.submissions.get(key) ?? 0;
    if (current >= this.maxSubmissions) {
      return {
        verdict: 'blocked',
        reason: 'MAX_SUBMISSIONS_EXCEEDED',
        submissionCount: current,
      };
    }
    this.submissions.set(key, current + 1);

    const manifest = this.options.artifactStore.getManifest(artifactId);
    if (!manifest) {
      return {
        verdict: 'blocked',
        reason: 'MISSING_PREREQUISITES',
        submissionCount: current + 1,
      };
    }

    const patchContent =
      this.options.artifactStore.getPatchContent(artifactId) ?? manifest.patchContent;
    if (!patchContent) {
      return {
        verdict: 'blocked',
        reason: 'MISSING_PREREQUISITES',
        submissionCount: current + 1,
      };
    }

    if (
      sha256(patchContent) !== manifest.sha256 ||
      byteLength(patchContent) !== manifest.size
    ) {
      return {
        verdict: 'blocked',
        reason: 'PATCH_INTEGRITY_MISMATCH',
        submissionCount: current + 1,
      };
    }

    const protectedPaths = manifest.sealedBundle.protectedPaths ?? [];
    if (touchesProtectedPaths(patchContent, protectedPaths)) {
      return {
        verdict: 'blocked',
        reason: 'PROTECTED_PATH_TOUCHED',
        submissionCount: current + 1,
      };
    }

    let baseDir: string;
    try {
      baseDir = await this.options.repoAccess.materialize(manifest.sealedBundle.baseSha);
    } catch {
      return {
        verdict: 'blocked',
        reason: 'MISSING_PREREQUISITES',
        submissionCount: current + 1,
      };
    }

    const baselineWorkspace = await this.prepareWorkspace(baseDir);
    try {
      await overlaySealedTests(baselineWorkspace, manifest.sealedBundle.tests);
      const baselineResult = await this.runner.run(manifest.sealedBundle.runner.argv, {
        cwd: baselineWorkspace,
        timeoutMs: manifest.sealedBundle.runner.timeoutMs ?? 30_000,
      });
      const baselineOutcomes = parseTestOutcomes(baselineResult, manifest.sealedBundle.tests);
      if (this.hasBaselineAnomaly(baselineOutcomes, manifest.sealedBundle.tests)) {
        return {
          verdict: 'blocked',
          reason: 'BASELINE_ANOMALY',
          submissionCount: current + 1,
        };
      }
    } finally {
      await fs.rm(baselineWorkspace, { recursive: true, force: true });
    }

    const patchedWorkspace = await this.prepareWorkspace(baseDir);
    try {
      const applied = await this.applyPatch(patchedWorkspace, patchContent);
      if (!applied) {
        return {
          verdict: 'blocked',
          reason: 'PATCH_APPLY_FAILED',
          submissionCount: current + 1,
        };
      }
      await overlaySealedTests(patchedWorkspace, manifest.sealedBundle.tests);
      const patchedResult = await this.runner.run(manifest.sealedBundle.runner.argv, {
        cwd: patchedWorkspace,
        timeoutMs: manifest.sealedBundle.runner.timeoutMs ?? 30_000,
      });
      const patchedOutcomes = parseTestOutcomes(patchedResult, manifest.sealedBundle.tests);
      return this.classifyPatched(patchedOutcomes, manifest.sealedBundle.tests, current + 1);
    } finally {
      await fs.rm(patchedWorkspace, { recursive: true, force: true });
    }
  }

  private async prepareWorkspace(baseDir: string): Promise<string> {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'issue-verify-'));
    await copyDirectory(baseDir, tmp);
    return tmp;
  }

  private async applyPatch(workspace: string, patchContent: string): Promise<boolean> {
    const patchPath = path.join(workspace, 'candidate.patch');
    await fs.writeFile(patchPath, patchContent, 'utf8');
    const res = await this.runner.run(['git', 'apply', '--binary', patchPath], {
      cwd: workspace,
      timeoutMs: 30_000,
    });
    if (res.exitCode !== 0) return false;
    await fs.writeFile(path.join(workspace, '.patched'), '1', 'utf8');
    return true;
  }

  private hasBaselineAnomaly(outcomes: PerTestResult[], tests: SealedTestFile[]): boolean {
    for (const test of tests) {
      const outcome = outcomes.find((o) => o.testName === test.testName)?.outcome ?? 'not_run';
      if (test.kind === 'fail_to_pass') {
        if (outcome !== 'fail' && outcome !== 'error') return true;
      } else {
        if (outcome !== 'pass') return true;
      }
    }
    return false;
  }

  private classifyPatched(
    outcomes: PerTestResult[],
    tests: SealedTestFile[],
    submissionCount: number
  ): VerifyIssueResponse {
    const ranAny = outcomes.some((o) => o.outcome === 'pass' || o.outcome === 'fail');
    if (!ranAny) {
      return {
        verdict: 'blocked',
        reason: 'TESTS_CANNOT_RUN',
        submissionCount,
      };
    }

    const failToPassFailed = tests.some((t) => {
      if (t.kind !== 'fail_to_pass') return false;
      const outcome = outcomes.find((o) => o.testName === t.testName)?.outcome ?? 'not_run';
      return outcome !== 'pass';
    });
    if (failToPassFailed) {
      return {
        verdict: 'unresolved',
        reason: 'FAIL_TO_PASS_FAILED',
        submissionCount,
      };
    }

    const passToPassFailed = tests.some((t) => {
      if (t.kind !== 'pass_to_pass') return false;
      const outcome = outcomes.find((o) => o.testName === t.testName)?.outcome ?? 'not_run';
      return outcome !== 'pass';
    });
    if (passToPassFailed) {
      return {
        verdict: 'unresolved',
        reason: 'PASS_TO_PASS_FAILED',
        submissionCount,
      };
    }

    return { verdict: 'resolved', reason: undefined, submissionCount };
  }
}

export interface VerifyIssueToolInput {
  artifact_id: string;
}

export function createVerifyIssueTool(verifier: HostIssueVerifier) {
  return {
    name: 'verify_issue',
    description:
      'Host-owned sealed-test verification of a repository patch. Takes only artifact_id; the runtime resolves principal, base SHA, sha256, and size from the ArtifactStore and InputManifest. Issue text is host-ingested only.',
    inputSchema: {
      type: 'object',
      properties: {
        artifact_id: { type: 'string' },
      },
      required: ['artifact_id'],
    },
    handler: async (input: VerifyIssueToolInput): Promise<VerifyIssueResponse> => {
      const result = await verifier.verifyIssue(input.artifact_id);
      return { verdict: result.verdict, reason: result.reason, submissionCount: result.submissionCount };
    },
  };
}
