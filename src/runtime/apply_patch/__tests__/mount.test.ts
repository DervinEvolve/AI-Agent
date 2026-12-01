import { describe, it, expect } from 'vitest';
import { ToolRegistry } from '../../tool_registry';
import { mountApplyPatch, type ApplyPatchWorkspace } from '../index';

class FakeWorkspace implements ApplyPatchWorkspace {
  files = new Map<string, string>();
  generation = 0;

  async readFile(path: string): Promise<{ exists: boolean; content?: string }> {
    if (this.files.has(path)) return { exists: true, content: this.files.get(path) };
    return { exists: false };
  }

  async commitWrites(ops: Array<{ path: string; content?: string; delete?: boolean }>) {
    for (const op of ops) {
      if (op.delete) this.files.delete(op.path);
      else if (op.content !== undefined) this.files.set(op.path, op.content);
    }
    this.generation += 1;
    return { ok: true, committed: true, generation: this.generation };
  }

  async isQuarantined() {
    return false;
  }
}

describe('mountApplyPatch', () => {
  it('does not register when disabled', () => {
    const registry = new ToolRegistry();
    const workspace = new FakeWorkspace();
    const result = mountApplyPatch(registry, { enabled: false }, workspace);
    expect(result).toEqual({ ok: true, mounted: false, toolName: 'apply_patch' });
    expect(registry.listSchemas?.().some((schema) => schema.name === 'apply_patch')).toBe(false);
  });

  it('registers and dispatches apply_patch when enabled', async () => {
    const registry = new ToolRegistry();
    const workspace = new FakeWorkspace();
    workspace.files.set('foo.txt', 'old\n');

    const result = mountApplyPatch(registry, { enabled: true }, workspace);
    expect(result).toEqual({ ok: true, mounted: true, toolName: 'apply_patch' });

    const patch = [
      '--- a/foo.txt',
      '+++ b/foo.txt',
      '@@ -1 +1 @@',
      '-old',
      '+new',
    ].join('\n');

    const call = await registry.call('apply_patch', { patch });
    expect(call.status).toBe('ok');
    expect(call.output).toMatchObject({ ok: true, applied: true, dry_run: false });
    expect(workspace.files.get('foo.txt')).toBe('new\n');
  });
});
