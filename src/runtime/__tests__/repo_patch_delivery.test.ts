import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DIFF_SAFETY_FLAGS,
  RepoPatchArgvError,
  buildCatFileExistsArgv,
  buildExportDiffArgv,
  buildLogArgv,
  buildLsFilesArgv,
  buildRawDiffArgv,
  buildShowArgv,
  buildStatusArgv,
  diffFlagsPolicyOk,
  exportRepoPatch,
  gitAvailable,
  isErrnoLike,
  runGit,
  verifyRepoPatch,
  type RepoPatchEntry,
} from '../repo_patch_delivery.js';
import { attemptRootlessPreflight } from '../repo_patch_preflight.js';
import type { DockerCli } from '../isolated_python_mount.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const GIT = gitAvailable();
const created: string[] = [];

function git(cwd: string, argv: string[]): string {
  const r = runGit(argv, { cwd });
  if (r.exitCode !== 0) throw new Error(`git ${argv.join(' ')} failed: ${r.stderr}`);
  return r.stdout.toString('utf8').trim();
}

function makeFixture(): { dir: string; base: string } {
  const dir = mkdtempSync(join(tmpdir(), 'repo-patch-fixture-'));
  created.push(dir);
  git(dir, ['init', '-q']);
  writeFileSync(join(dir, 'keep.txt'), 'hello world\n');
  writeFileSync(join(dir, 'removed.txt'), 'to be deleted\n');
  writeFileSync(join(dir, 'bin.dat'), Buffer.from([0, 1, 2, 3, 0, 255, 254, 0, 10, 13]));
  writeFileSync(join(dir, 'script.sh'), '#!/bin/sh\necho hi\n');
  chmodSync(join(dir, 'script.sh'), 0o644);
  writeFileSync(join(dir, '.gitattributes'), '*.txt diff=shout\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'base']);
  return { dir, base: git(dir, ['rev-parse', 'HEAD']) };
}

function entryFor(entries: RepoPatchEntry[], path: string): RepoPatchEntry {
  const e = entries.find((x) => x.path === path);
  if (e === undefined) throw new Error(`no diff entry for ${path}`);
  return e;
}

afterAll(() => {
  for (const d of created) rmSync(d, { recursive: true, force: true });
});

describe('repo_patch_delivery argv builders', () => {
  it('builds the exact export diff argv', () => {
    expect(buildExportDiffArgv(A, B)).toEqual([
      'diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', A, B,
    ]);
  });

  it('passes both safety flags on diff, show and patch-emitting log only', () => {
    const patchy = [
      buildExportDiffArgv(A, B),
      buildRawDiffArgv(A, B),
      buildShowArgv(A),
      buildLogArgv({ rev: A, maxCount: 5, patch: true }),
    ];
    for (const argv of patchy) {
      for (const flag of DIFF_SAFETY_FLAGS) expect(argv).toContain(flag);
      expect(diffFlagsPolicyOk(argv)).toBe(true);
    }
    const plain = [
      buildStatusArgv(),
      buildCatFileExistsArgv(A),
      buildLsFilesArgv(),
      buildLogArgv({ rev: A, maxCount: 5, patch: false }),
    ];
    for (const argv of plain) {
      for (const flag of DIFF_SAFETY_FLAGS) expect(argv).not.toContain(flag);
      expect(diffFlagsPolicyOk(argv)).toBe(true);
    }
    expect(diffFlagsPolicyOk(['diff', '--no-ext-diff', A, B])).toBe(false);
    expect(diffFlagsPolicyOk(['status', '--no-textconv', '--no-ext-diff'])).toBe(false);
  });

  it('rejects non-oid revisions, including option-shaped ones', () => {
    expect(() => buildExportDiffArgv('HEAD', B)).toThrow(RepoPatchArgvError);
    expect(() => buildShowArgv('--output=/tmp/x')).toThrow(RepoPatchArgvError);
    expect(() => buildCatFileExistsArgv(A.toUpperCase())).toThrow(RepoPatchArgvError);
    expect(() => buildLogArgv({ rev: A, maxCount: 0, patch: true })).toThrow(RepoPatchArgvError);
  });

  it('isErrnoLike narrows errors with a string code', () => {
    const e: unknown = Object.assign(new Error('nope'), { code: 'ENOENT' });
    expect(isErrnoLike(e)).toBe(true);
    if (!isErrnoLike(e)) throw new Error('expected errno-like error');
    expect(e.code).toBe('ENOENT');
    expect(isErrnoLike(new Error('plain'))).toBe(true);
    expect(isErrnoLike(Object.assign(new Error('n'), { code: 5 }))).toBe(false);
    expect(isErrnoLike('ENOENT')).toBe(false);
  });
});

describe('repo_patch_delivery refusals (started=false, slot-exempt)', () => {
  it('refuses malformed export requests before starting git', () => {
    for (const baseCommit of ['HEAD', '--output=/tmp/x', A.slice(0, 39), '']) {
      const r = exportRepoPatch({ repoDir: tmpdir(), baseCommit });
      expect(r).toMatchObject({ ok: false, started: false, slot_exempt: true, code: 'invalid_base_commit' });
    }
    const r = exportRepoPatch({ repoDir: join(tmpdir(), 'definitely-not-a-repo-120'), baseCommit: A });
    expect(r).toMatchObject({ ok: false, started: false, slot_exempt: true, code: 'invalid_repo_dir' });
  });

  it('refuses malformed verify requests before starting git', () => {
    const patch = Buffer.from('x');
    const dir = join(tmpdir(), 'definitely-not-a-repo-120');
    expect(verifyRepoPatch({ sourceRepoDir: dir, baseCommit: 'main', treeSha: B, patch })).toMatchObject({
      started: false, slot_exempt: true, code: 'invalid_base_commit',
    });
    expect(verifyRepoPatch({ sourceRepoDir: dir, baseCommit: A, treeSha: 'tree', patch })).toMatchObject({
      started: false, slot_exempt: true, code: 'invalid_tree_sha',
    });
    expect(
      verifyRepoPatch({ sourceRepoDir: dir, baseCommit: A, treeSha: B, patch, requiredBlobOids: ['-e'] }),
    ).toMatchObject({ started: false, slot_exempt: true, code: 'invalid_oid' });
    expect(verifyRepoPatch({ sourceRepoDir: dir, baseCommit: A, treeSha: B, patch })).toMatchObject({
      started: false, slot_exempt: true, code: 'invalid_repo_dir',
    });
  });
});

describe('repo_patch_delivery real-git round trip (host git, not the container arm)', () => {
  it('exports and verifies add, delete, binary change and 100644->100755 in one fixture', (ctx) => {
    if (!GIT.ok) {
      console.log(`[repo_patch_delivery] host round trip skipped: ${GIT.reason}`);
      ctx.skip();
      return;
    }
    const { dir, base } = makeFixture();
    writeFileSync(join(dir, 'added.txt'), 'brand new\n');
    rmSync(join(dir, 'removed.txt'));
    writeFileSync(join(dir, 'bin.dat'), Buffer.from([9, 0, 8, 0, 7, 255, 0, 0, 1, 2, 3, 4]));
    chmodSync(join(dir, 'script.sh'), 0o755);

    const exp = exportRepoPatch({ repoDir: dir, baseCommit: base });
    if (!exp.ok) throw new Error(`export failed: ${exp.code}: ${exp.message}`);
    expect(exp.diff_argv).toEqual(buildExportDiffArgv(base, exp.tree_sha));

    expect(entryFor(exp.entries, 'added.txt').status).toBe('A');
    expect(entryFor(exp.entries, 'removed.txt').status).toBe('D');
    const bin = entryFor(exp.entries, 'bin.dat');
    expect(bin.status).toBe('M');
    expect(bin.new_blob_in_export_object_dir).toBe(true);
    const script = entryFor(exp.entries, 'script.sh');
    expect(script.old_mode).toBe('100644');
    expect(script.new_mode).toBe('100755');
    expect(script.new_oid).toBe(script.old_oid);

    const text = exp.patch.toString('latin1');
    expect(text).toContain('GIT binary patch');
    expect(text).toContain('old mode 100644');
    expect(text).toContain('new mode 100755');

    // The export must not have touched the repository's real index or object store.
    expect(git(dir, ['status', '--porcelain=v1'])).toContain('?? added.txt');
    expect(runGit(buildCatFileExistsArgv(bin.new_oid), { cwd: dir }).exitCode).not.toBe(0);

    const ver = verifyRepoPatch({
      sourceRepoDir: dir,
      baseCommit: base,
      treeSha: exp.tree_sha,
      patch: exp.patch,
      requiredBlobOids: [bin.new_oid],
    });
    if (!ver.ok) throw new Error(`verify failed: ${ver.code}: ${ver.message}`);
    expect(ver.verifier_tree_sha).toBe(exp.tree_sha);
    expect(ver.blob_checks).toEqual([{ oid: bin.new_oid, present_in_verifier_object_dir: true }]);

    // Independent computation of the expected tree with the ordinary index.
    git(dir, ['add', '-A']);
    expect(git(dir, ['write-tree'])).toBe(exp.tree_sha);
  }, 60_000);

  it('emits an applicable patch even when the repo configures a textconv driver', (ctx) => {
    if (!GIT.ok) {
      console.log(`[repo_patch_delivery] textconv case skipped: ${GIT.reason}`);
      ctx.skip();
      return;
    }
    const { dir, base } = makeFixture();
    git(dir, ['config', 'diff.shout.textconv', 'tr a-z A-Z <']);
    writeFileSync(join(dir, 'keep.txt'), 'hello changed world\n');

    const exp = exportRepoPatch({ repoDir: dir, baseCommit: base });
    if (!exp.ok) throw new Error(`export failed: ${exp.code}: ${exp.message}`);
    const text = exp.patch.toString('utf8');
    expect(text).toContain('+hello changed world');
    expect(text).not.toContain('HELLO CHANGED WORLD');

    const ver = verifyRepoPatch({ sourceRepoDir: dir, baseCommit: base, treeSha: exp.tree_sha, patch: exp.patch });
    if (!ver.ok) throw new Error(`verify failed: ${ver.code}: ${ver.message}`);
    expect(ver.verifier_tree_sha).toBe(exp.tree_sha);
  }, 60_000);

  it('fails closed on a wrong tree_sha, a corrupt patch, a missing blob and a missing base', (ctx) => {
    if (!GIT.ok) {
      console.log(`[repo_patch_delivery] negative cases skipped: ${GIT.reason}`);
      ctx.skip();
      return;
    }
    const { dir, base } = makeFixture();
    writeFileSync(join(dir, 'added.txt'), 'brand new\n');
    const exp = exportRepoPatch({ repoDir: dir, baseCommit: base });
    if (!exp.ok) throw new Error(`export failed: ${exp.code}: ${exp.message}`);

    const wrongTree = verifyRepoPatch({ sourceRepoDir: dir, baseCommit: base, treeSha: A, patch: exp.patch });
    expect(wrongTree).toMatchObject({ ok: false, started: true, code: 'tree_mismatch', verifier_tree_sha: exp.tree_sha });

    const corrupt = verifyRepoPatch({
      sourceRepoDir: dir, baseCommit: base, treeSha: exp.tree_sha, patch: Buffer.from('not a patch\n'),
    });
    expect(corrupt).toMatchObject({ ok: false, started: true, code: 'apply_failed' });

    const missingBlob = verifyRepoPatch({
      sourceRepoDir: dir, baseCommit: base, treeSha: exp.tree_sha, patch: exp.patch, requiredBlobOids: [B],
    });
    expect(missingBlob).toMatchObject({ ok: false, started: true, code: 'verifier_blob_missing' });

    const missingBase = exportRepoPatch({ repoDir: dir, baseCommit: A });
    expect(missingBase).toMatchObject({ ok: false, started: true, code: 'base_commit_missing' });
  }, 60_000);
});

describe('repo_patch_delivery rootless preflight', () => {
  it('reports the existing preflight code as the recorded reason', async () => {
    const rootful: DockerCli = {
      async info() {
        return {
          SecurityOptions: ['name=seccomp'],
          CgroupVersion: '2',
          DelegatedControllers: ['memory', 'pids', 'cpu'],
        };
      },
      async run() {
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      async kill() {},
      async inspect() {
        return { exists: false };
      },
      async rm() {},
    };
    const r = await attemptRootlessPreflight(rootful);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('rootless_unavailable');
  });

  it('in-container round trip: preflight attempted; the container arm is not built in this PR', async (ctx) => {
    const r = await attemptRootlessPreflight();
    expect(typeof r.ok).toBe('boolean');
    expect(r.reason.length).toBeGreaterThan(0);
    console.log(
      r.ok
        ? '[repo_patch_delivery] rootless preflight PASSED, but the in-container arm (ingest, repo_inspect, mutators, run_check) is not implemented on main: round trip UNEXECUTED, not a pass'
        : `[repo_patch_delivery] in-container round trip skipped: ${r.reason}`,
    );
    ctx.skip();
  }, 90_000);
});
