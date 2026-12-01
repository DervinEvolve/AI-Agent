import { describe, it, expect } from 'vitest';
import {
  applyUnifiedPatch,
  type ApplyPatchWorkspace,
  type CommitWritesResult,
  type FileWriteOperation,
} from '../applier';

class FakeWorkspace implements ApplyPatchWorkspace {
  files = new Map<string, string>();
  commits: FileWriteOperation[][] = [];
  generation = 0;
  failCommit: 'rollback' | null = null;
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

    if (this.failCommit === 'rollback' && ops.length > 1) {
      // Simulate first write committed, second failed, then rollback restores all prior bytes.
      const first = ops[0];
      if (first && first.content !== undefined) {
        this.files.set(first.path, first.content);
      }
      for (const op of ops) {
        const prior = this.priorFiles.get(op.path);
        if (prior !== undefined) this.files.set(op.path, prior);
        else this.files.delete(op.path);
      }
      return {
        ok: false,
        committed: false,
        rollback: {
          ok: true,
          confirmed: true,
          restored: ops.map((op) => ({ path: op.path, confirmed: true })),
        },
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
    return false;
  }

  getGeneration(): number {
    return this.generation;
  }
}

describe('applyUnifiedPatch atomic rollback', () => {
  it('restores prior bytes when a later file write fails', async () => {
    const workspace = new FakeWorkspace();
    workspace.failCommit = 'rollback';
    workspace.files.set('a.txt', 'line1\nline2\n');
    workspace.files.set('b.txt', 'hello\nworld\n');

    const patch = [
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1,2 +1,2 @@',
      '-line1',
      '+changed1',
      ' line2',
      '--- a/b.txt',
      '+++ b/b.txt',
      '@@ -1,2 +1,2 @@',
      '-hello',
      '+changed2',
      ' world',
    ].join('\n');

    const result = await applyUnifiedPatch(patch, {}, workspace, false);

    expect(result.ok).toBe(false);
    expect(result.applied).toBe(false);
    expect(result.started).toBe(true);
    expect(result.outcome).toBe('known_failure');
    expect(workspace.files.get('a.txt')).toBe('line1\nline2\n');
    expect(workspace.files.get('b.txt')).toBe('hello\nworld\n');
    expect(workspace.commits).toHaveLength(1);
    expect(workspace.commits[0]).toHaveLength(2);
  });
});
