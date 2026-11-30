/**
 * Mount names from the profile specification, bound only to repository
 * evidence visible at inspection. Paths that were not in the tree are absent.
 * This catalog does not import those modules (exports were not inspected).
 */
export const INSPECTED_SOURCE_SHA = '98307623e0742610b78bc7e8423782021e256b26';

export const INSPECTED_PACKAGE_SCRIPTS = {
  typecheck: 'tsc --noEmit',
  test: 'vitest run',
} as const;

export type MountName =
  | 'workspace'
  | 'run_code'
  | 'run_command'
  | 'web_research'
  | 'artifact_io'
  | 'code_navigation_checks'
  | 'knowledge_retrieval'
  | 'lesson_memory'
  | 'context_compaction'
  | 'qualified_claim_support'
  | 'document_understanding'
  | 'visual_generation'
  | 'hooks';

export type CodePresence = 'present' | 'absent';

export interface MountEvidence {
  name: MountName;
  code: CodePresence;
  effectful: boolean;
  evidence: string;
}

export const MOUNT_CATALOG: Record<MountName, MountEvidence> = {
  workspace: {
    name: 'workspace',
    code: 'present',
    effectful: true,
    evidence: 'docs/run-workspace-mount.md; src/runtime/__tests__/run_workspace_mount.test.ts',
  },
  run_code: {
    name: 'run_code',
    code: 'present',
    effectful: true,
    evidence: 'src/capabilities/cap_code_execution_1.ts; src/runtime/__tests__/isolated_python_mount.test.ts',
  },
  run_command: {
    name: 'run_command',
    code: 'absent',
    effectful: true,
    evidence: 'not present in inspected repository listing; not invented',
  },
  web_research: {
    name: 'web_research',
    code: 'present',
    effectful: true,
    evidence: 'src/capabilities/cap_external_search_api_4.ts (external search; name mapped, module not imported)',
  },
  artifact_io: {
    name: 'artifact_io',
    code: 'present',
    effectful: true,
    evidence: 'src/capabilities/cap_artifact_grounding_9.ts',
  },
  code_navigation_checks: {
    name: 'code_navigation_checks',
    code: 'absent',
    effectful: false,
    evidence: 'not present in inspected repository listing; not invented',
  },
  knowledge_retrieval: {
    name: 'knowledge_retrieval',
    code: 'present',
    effectful: false,
    evidence: 'src/capabilities/cap_knowledge_base_recall.ts',
  },
  lesson_memory: {
    name: 'lesson_memory',
    code: 'absent',
    effectful: false,
    evidence: 'no lesson-memory module in inspected listing',
  },
  context_compaction: {
    name: 'context_compaction',
    code: 'present',
    effectful: false,
    evidence: 'src/context/digest_compaction.ts',
  },
  qualified_claim_support: {
    name: 'qualified_claim_support',
    code: 'absent',
    effectful: false,
    evidence: 'docs/claim-support-preflight-blocker.md',
  },
  document_understanding: {
    name: 'document_understanding',
    code: 'present',
    effectful: false,
    evidence: 'src/capabilities/cap_document_understanding_69.ts',
  },
  visual_generation: {
    name: 'visual_generation',
    code: 'present',
    effectful: true,
    evidence: 'docs/visual-generation-integration-status.md; src/runtime/__tests__/visual_artifact_identity.test.ts',
  },
  hooks: {
    name: 'hooks',
    code: 'present',
    effectful: false,
    evidence: 'src/runtime/__tests__/cap_runtime_hooks_55.test.ts',
  },
};

export function mountCodePresence(name: MountName): CodePresence {
  return MOUNT_CATALOG[name].code;
}
