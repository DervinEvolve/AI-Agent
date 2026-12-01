export {
  parseUnifiedPatch,
  type PatchParseResult,
  type PatchDiagnostic,
  type ParsedPatchFile,
  type ParsedHunk,
  type ParsedHunkLine,
} from './parser';

export {
  applyUnifiedPatch,
  type ApplyPatchConfig,
  type ApplyPatchResult,
  type ApplyPatchWorkspace,
  type CommitWritesResult,
  type FileWriteOperation,
  type HunkApplicationResult,
  type HunkDiagnostic,
} from './applier';

export interface ToolRegistryMount {
  register(
    name: string,
    description: string,
    schema: Record<string, unknown>,
    handler: (args: Record<string, unknown>) => Promise<unknown>,
    idempotent?: boolean,
    timeoutSeconds?: number,
  ): void;
}

export function mountApplyPatch(
  registry: ToolRegistryMount,
  config: ApplyPatchConfig,
  workspace: ApplyPatchWorkspace,
): { ok: true; mounted: boolean; toolName: string } | { ok: false; reason: string } {
  if (!config.enabled) {
    return { ok: true, mounted: false, toolName: 'apply_patch' };
  }

  if (!workspace) {
    return { ok: false, reason: 'workspace_unavailable' };
  }

  const schema = {
    type: 'object',
    properties: {
      patch: { type: 'string' },
      dry_run: { type: 'boolean' },
    },
    required: ['patch'],
    additionalProperties: false,
  };

  registry.register(
    'apply_patch',
    'Apply a unified diff patch transactionally with fuzz, dry-run preflight, and atomic rollback.',
    schema,
    async (args) => {
      const patch = typeof args.patch === 'string' ? args.patch : '';
      const dryRun = args.dry_run === true;
      return applyUnifiedPatch(patch, config, workspace, dryRun);
    },
    false,
  );

  return { ok: true, mounted: true, toolName: 'apply_patch' };
}
