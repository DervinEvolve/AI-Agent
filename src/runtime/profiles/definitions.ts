import { canonicalJson, sha256Hex } from '../a2a/canonical';
import { MOUNT_CATALOG, type MountName } from './mount_catalog';

export const PROFILE_VERSION = '89.1';

export type ProfileName = 'coder' | 'researcher' | 'analyst';

export interface ProfileDefinition {
  name: ProfileName;
  version: typeof PROFILE_VERSION;
  required: readonly MountName[];
  optional: readonly MountName[];
}

export const PROFILE_DEFINITIONS: Record<ProfileName, ProfileDefinition> = {
  coder: {
    name: 'coder',
    version: PROFILE_VERSION,
    required: ['workspace', 'run_code', 'run_command'],
    optional: ['code_navigation_checks', 'artifact_io', 'hooks'],
  },
  researcher: {
    name: 'researcher',
    version: PROFILE_VERSION,
    required: ['web_research'],
    optional: ['knowledge_retrieval', 'lesson_memory', 'context_compaction', 'qualified_claim_support'],
  },
  analyst: {
    name: 'analyst',
    version: PROFILE_VERSION,
    required: ['workspace', 'run_code', 'artifact_io'],
    optional: ['document_understanding', 'visual_generation'],
  },
};

export function isProfileName(value: string): value is ProfileName {
  return value === 'coder' || value === 'researcher' || value === 'analyst';
}

export function definitionDigest(name: ProfileName): string {
  const def = PROFILE_DEFINITIONS[name];
  return sha256Hex(
    canonicalJson({
      name: def.name,
      optional: [...def.optional],
      required: [...def.required],
      version: def.version,
    }),
  );
}

export function requiredMountsMissingCode(name: ProfileName): MountName[] {
  return PROFILE_DEFINITIONS[name].required.filter((mount) => MOUNT_CATALOG[mount].code === 'absent');
}
