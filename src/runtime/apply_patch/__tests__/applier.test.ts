import { describe, it, expect, beforeEach } from 'vitest';
import {
  applyUnifiedPatch,
  type ApplyPatchConfig,
  type ApplyPatchWorkspace,
  type CommitWritesResult,
  type FileWriteOperation,
} from '../applier';

class FakeWorkspace implements ApplyPatchWorkspace {
  files = new Map<string, string>();
  commits: FileWriteOperation[][] = [];
  generation = 0;
  quarantined = false;
  failCommit: 'rollback' | 'unknown' | 'throw' | null = null;
  private priorFiles = new Map<string, string>();

  async readFile(path: string): Promise<{ exists: boolean; content?: string; newline?: string }> {
    if (this.files.has(path)) {
      return { exists: true, content: this.files.get(path) };
    }
    return { exists: false };
  }

  async commitWrites(ops: FileWriteOperation[]): Promise<CommitWritesResult> {
    this.commits.push(ops);
    this.priorFiles = new Map(this.files);

    if (this.failCommit === 'throw') {
      throw new Error('commit exploded');
    }

    if (this.failCommit === 'rollback') {
      // Simulate first write committed, second failed, then rollback restores first.
      if (ops.length > 1) {
        const first = ops[0];
        if (first && first.content !== undefined) {
          this.files.set(first.path, first.content);
        }
        const restored = ops.map((op) => ({ path: op.path, confirmed: true }));
        for (const op of ops) {
          const prior = this.priorFiles.get(op.path);
          if (prior !== undefined) this.files.set(op.path, prior);
          else this.files.delete(op.path);
        }
        return {
          ok: false,
          committed: false,
          rollback: { ok: true, confirmed: true, restored },
        };
      }
    }

    if (this.failCommit === 'unknown') {
      return {
        ok: false,
        committed: false,
        unknown: true,
        rollback: { ok: false, confirmed: false },
      };
    }

    for (const op of ops) {
      if (op.delete) this.files.delete(op.path);
      else if (op.content !== undefined) this.files.set(op.path, op.content);
    }
    this.generation += 1;
    return { ok: true, committed: true, generation: this.generation };
  }

  async isQuarantined(): Promise<boolean> {
    return this.quarantined;
  }

  getGeneration(): number {
    return this.generation;
  }
}

function makeConfig(overrides: Partial<ApplyPatchConfig> = {}): ApplyPatchConfig {
  return { enabled: true, ...overrides };
}

describe('applyUnifiedPatch', () => {
  let workspace: FakeWorkspace;

  beforeEach(() => {
    workspace = new FakeWorkspace();
  });

  it('applies a modify patch and advances generation', async () => {
    workspace.files.set('foo.txt', 'old\ncontext\n');
    const patch = [
      '--- a/foo.txt',
      '+++ b/foo.txt',
      '@@ -1,2 +1,2 @@',
      '-old',
      '+new',
      ' context',
    ].join('\n');

    const result = await applyUnifiedPatch(patch, makeConfig(), workspace);
    expect(result.ok).toBe(true);
    expect(result.applied).toBe(true);
    expect(result.dry_run).toBe(false);
    expect(result.started).toBe(true);
    expect(result.generation).toBe(1);
    expect(workspace.files.get('foo.txt')).toBe('new\ncontext\n');
  });

  it('dry-run writes nothing and returns bounded previews', async () => {
    workspace.files.set('foo.txt', 'old\ncontext\n');
    const patch = [
      '--- a/foo.txt',
      '+++ b/foo.txt',
      '@@ -1,2 +1,2 @@',
      '-old',
      '+new',
      ' context',
    ].join('\n');

    const result = await applyUnifiedPatch(patch, makeConfig({ maxDryRunPreviewBytes: 4 }), workspace, true);
    expect(result.ok).toBe(true);
    expect(result.applied).toBe(false);
    expect(result.dry_run).toBe(true);
    expect(workspace.commits).toHaveLength(0);
    expect(workspace.files.get('foo.txt')).toBe('old\ncontext\n');
    expect(result.previews?.['foo.txt']?.length).toBeLessThanOrEqual(4);
  });

  it('returns rollback complete when second write fails and restores first file', async () => {
    workspace.files.set('a.txt', 'A\n');
    workspace.files.set('b.txt', 'B\n');
    workspace.failCommit = 'rollback';

    const patch = [
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1 +1 @@',
      '-A',
      '+AA',
      '--- a/b.txt',
      '+++ b/b.txt',
      '@@ -1 +1 @@',
      '-B',
      '+BB',
    ].join('\n');

    const result = await applyUnifiedPatch(patch, makeConfig(), workspace);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('patch_rollback_complete');
    expect(result.outcome).toBe('known_failure');
    expect(workspace.files.get('a.txt')).toBe('A\n');
    expect(workspace.files.get('b.txt')).toBe('B\n');
  });

  it('returns unknown outcome when rollback is unconfirmed and quarantines workspace', async () => {
    workspace.files.set('a.txt', 'A\n');
    workspace.failCommit = 'unknown';

    const patch = [
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1 +1 @@',
      '-A',
      '+AA',
    ].join('\n');

    const result = await applyUnifiedPatch(patch, makeConfig(), workspace);
    expect(result.ok).toBe(false);
    expect(result.outcome).toBe('unknown');
    expect(result.reason).toBe('patch_workspace_quarantined');
  });

  it('hunk mismatch returns diagnostics and writes nothing', async () => {
    workspace.files.set('foo.txt', 'hello\n');
    const patch = [
      '--- a/foo.txt',
      '+++ b/foo.txt',
      '@@ -1 +1 @@',
      '-world',
      '+hello',
    ].join('\n');

    const result = await applyUnifiedPatch(patch, makeConfig(), workspace);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('patch_hunk_mismatch');
    expect(result.started).toBe(true);
    expect(result.diagnostics).toHaveLength(1);
    expect(workspace.commits).toHaveLength(0);
    expect(workspace.files.get('foo.txt')).toBe('hello\n');
  });

  it('detects already-applied and reversed patches', async () => {
    workspace.files.set('foo.txt', 'new\n');
    const alreadyPatch = [
      '--- a/foo.txt',
      '+++ b/foo.txt',
      '@@ -1 +1 @@',
      '-old',
      '+new',
    ].join('\n');
    const alreadyResult = await applyUnifiedPatch(alreadyPatch, makeConfig(), workspace);
    expect(alreadyResult.ok).toBe(false);
    expect(alreadyResult.reason).toBe('patch_already_applied');

    workspace.files.set('foo.txt', 'same\n');
    const reversedPatch = [
      '--- a/foo.txt',
      '+++ b/foo.txt',
      '@@ -1 +1 @@',
      '-same',
      '+same',
    ].join('\n');
    const reversedResult = await applyUnifiedPatch(reversedPatch, makeConfig(), workspace);
    expect(reversedResult.ok).toBe(false);
    expect(reversedResult.reason).toBe('patch_reversed');
  });

  it('applies fuzz offset when old side has at least 3 non-blank lines', async () => {
    workspace.files.set('foo.txt', ['a', 'b', 'extra', 'c', 'target', 'd'].join('\n') + '\n');
    const patch = [
      '--- a/foo.txt',
      '+++ b/foo.txt',
      '@@ -3,3 +3,3 @@',
      ' c',
      '-target',
      '+replacement',
      ' d',
    ].join('\n');

    const result = await applyUnifiedPatch(patch, makeConfig(), workspace);
    expect(result.ok).toBe(true);
    expect(workspace.files.get('foo.txt')).toContain('replacement');
  });

  it('returns patch_ambiguous_hunk for equally near fuzz matches', async () => {
    workspace.files.set('foo.txt', ['a', 'c', 'target', 'd', 'c', 'target', 'd'].join('\n') + '\n');
    const patch = [
      '--- a/foo.txt',
      '+++ b/foo.txt',
      '@@ -3,3 +3,3 @@',
      ' c',
      '-target',
      '+replacement',
      ' d',
    ].join('\n');

    const result = await applyUnifiedPatch(patch, makeConfig(), workspace);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('patch_ambiguous_hunk');
    expect(workspace.commits).toHaveLength(0);
  });

  it('refuses oversized patches before reading files', async () => {
    const patch = 'x'.repeat(70000);
    const result = await applyUnifiedPatch(patch, makeConfig({ maxPatchBytes: 100 }), workspace);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('patch_oversize');
    expect(workspace.commits).toHaveLength(0);
  });
});
