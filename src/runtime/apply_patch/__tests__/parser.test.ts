import { describe, it, expect } from 'vitest';
import { parseUnifiedPatch } from '../parser';

describe('apply_patch unified diff parser', () => {
  it('parses a simple modify patch and skips git diff headers', () => {
    const patch = [
      'diff --git a/foo.txt b/foo.txt',
      'index 1111111..2222222 100644',
      '--- a/foo.txt',
      '+++ b/foo.txt',
      '@@ -1,2 +1,2 @@',
      '-old',
      '+new',
      ' context',
    ].join('\n');

    const result = parseUnifiedPatch(patch);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.files).toHaveLength(1);
    expect(result.files[0].path).toBe('foo.txt');
    expect(result.files[0].isCreate).toBe(false);
    expect(result.files[0].isDelete).toBe(false);
    expect(result.files[0].hunks).toHaveLength(1);
    expect(result.files[0].hunks[0].lines.map((line) => line.kind)).toEqual(['del', 'add', 'context']);
  });

  it('parses create and delete patches', () => {
    const createPatch = [
      '--- /dev/null',
      '+++ b/new.txt',
      '@@ -0,0 +1 @@',
      '+hello',
    ].join('\n');
    const createResult = parseUnifiedPatch(createPatch);
    expect(createResult.ok).toBe(true);
    if (createResult.ok) {
      expect(createResult.files[0].isCreate).toBe(true);
      expect(createResult.files[0].path).toBe('new.txt');
    }

    const deletePatch = [
      '--- a/old.txt',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-bye',
    ].join('\n');
    const deleteResult = parseUnifiedPatch(deletePatch);
    expect(deleteResult.ok).toBe(true);
    if (deleteResult.ok) {
      expect(deleteResult.files[0].isDelete).toBe(true);
      expect(deleteResult.files[0].path).toBe('old.txt');
    }
  });

  it('parses no-newline markers', () => {
    const patch = [
      '--- a/foo.txt',
      '+++ b/foo.txt',
      '@@ -1 +1 @@',
      '-old',
      '+new',
      '\\ No newline at end of file',
    ].join('\n');

    const result = parseUnifiedPatch(patch);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const last = result.files[0].hunks[0].lines[result.files[0].hunks[0].lines.length - 1];
      expect(last.noNewline).toBe(true);
    }
  });

  it('rejects mixed CRLF and LF line endings', () => {
    const patch = '--- a/foo.txt\r\n+++ b/foo.txt\r\n@@ -1 +1 @@\r\n-old\r\n+new\n';
    const result = parseUnifiedPatch(patch);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('patch_parse_error');
  });

  it('rejects malformed hunk headers and zero-hunk patches', () => {
    const malformed = '--- a/foo.txt\n+++ b/foo.txt\n@@ -1 +1\n-old\n+new\n';
    expect(parseUnifiedPatch(malformed).ok).toBe(false);

    const noHunks = 'diff --git a/foo.txt b/foo.txt\n--- a/foo.txt\n+++ b/foo.txt\n';
    const noHunksResult = parseUnifiedPatch(noHunks);
    expect(noHunksResult.ok).toBe(false);
    if (!noHunksResult.ok) expect(noHunksResult.reason).toBe('patch_empty');
  });

  it('rejects binary and rename/copy patches', () => {
    const binary = 'Binary files a/foo.bin and b/foo.bin differ\n';
    const binaryResult = parseUnifiedPatch(binary);
    expect(binaryResult.ok).toBe(false);
    if (!binaryResult.ok) expect(binaryResult.reason).toBe('patch_binary_refused');

    const rename = 'diff --git a/old.txt b/new.txt\nrename from a/old.txt\nrename to b/new.txt\n';
    const renameResult = parseUnifiedPatch(rename);
    expect(renameResult.ok).toBe(false);
    if (!renameResult.ok) expect(renameResult.reason).toBe('patch_path_refused');
  });

  it('refuses path escape, absolute, .git, and backslash paths', () => {
    const escapePatch = '--- a/../evil.txt\n+++ b/../evil.txt\n@@ -1 +1 @@\n-old\n+new\n';
    expect(parseUnifiedPatch(escapePatch).ok).toBe(false);

    const absolutePatch = '--- /etc/passwd\n+++ /etc/passwd\n@@ -1 +1 @@\n-old\n+new\n';
    expect(parseUnifiedPatch(absolutePatch).ok).toBe(false);

    const gitPatch = '--- a/.git/config\n+++ b/.git/config\n@@ -1 +1 @@\n-old\n+new\n';
    expect(parseUnifiedPatch(gitPatch).ok).toBe(false);

    const backslashPatch = '--- a/foo\\bar.txt\n+++ b/foo\\bar.txt\n@@ -1 +1 @@\n-old\n+new\n';
    expect(parseUnifiedPatch(backslashPatch).ok).toBe(false);
  });
});
