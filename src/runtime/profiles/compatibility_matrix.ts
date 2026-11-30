import { canonicalJson, sha256Hex } from '../a2a/canonical';
import { PROFILE_DEFINITIONS, type ProfileName } from './definitions';
import { INSPECTED_PACKAGE_SCRIPTS, INSPECTED_SOURCE_SHA, MOUNT_CATALOG, type MountName } from './mount_catalog';
import { sharedStartupValidation, type SharedStartupValidation } from './startup_validation';

export type MatrixStatus = 'accepted' | 'rejected' | 'unchecked';

export interface MatrixRecord {
  kind: 'pairwise' | 'full_profile';
  profile: ProfileName;
  mounts: MountName[];
  configurationDigest: string;
  status: MatrixStatus;
  reason_code: string;
  source_check: string;
}

export interface CompatibilityMatrix {
  status: 'blocked';
  reason_code: 'blocked_validator_absent';
  inspectedSha: string;
  packageScripts: { typecheck: string; test: string };
  mountUniverse: MountName[];
  pairwise: MatrixRecord[];
  fullProfiles: MatrixRecord[];
  coverage: { accepted: number; rejected: number; unchecked: number };
  limitations: string[];
  sharedValidator: SharedStartupValidation;
  digest: string;
}

export interface MatrixInputs {
  inspectedSha?: string;
  profiles?: ProfileName[];
}

function configDigest(profile: ProfileName, mounts: MountName[]): string {
  return sha256Hex(canonicalJson({ mounts: [...mounts], profile }));
}

function uncheckedRecord(
  kind: MatrixRecord['kind'],
  profile: ProfileName,
  mounts: MountName[],
  sourceCheck: string,
): MatrixRecord {
  return {
    kind,
    profile,
    mounts,
    configurationDigest: configDigest(profile, mounts),
    status: 'unchecked',
    reason_code: 'unchecked_no_shared_startup_checks',
    source_check: sourceCheck,
  };
}

/**
 * Pairwise acceptance is not full-profile acceptance. Both are recorded
 * separately. Missing shared-validator coverage is unchecked, never accepted.
 * Performs no service startup, network, or inference.
 */
export function generateCompatibilityMatrix(inputs: MatrixInputs = {}): CompatibilityMatrix {
  const seam = sharedStartupValidation();
  const profiles = inputs.profiles ?? (Object.keys(PROFILE_DEFINITIONS) as ProfileName[]);
  const mountUniverse = Object.keys(MOUNT_CATALOG) as MountName[];
  const pairwise: MatrixRecord[] = [];
  const fullProfiles: MatrixRecord[] = [];

  for (const profile of profiles) {
    const def = PROFILE_DEFINITIONS[profile];
    const required = [...def.required];
    for (let i = 0; i < required.length; i += 1) {
      for (let j = i + 1; j < required.length; j += 1) {
        pairwise.push(
          uncheckedRecord('pairwise', profile, [required[i], required[j]], seam.validatorId),
        );
      }
    }
    for (const optional of def.optional) {
      pairwise.push(
        uncheckedRecord('pairwise', profile, [optional], seam.validatorId),
      );
    }
    fullProfiles.push(
      uncheckedRecord('full_profile', profile, [...required, ...def.optional], seam.validatorId),
    );
  }

  const body = {
    coverage: {
      accepted: 0,
      rejected: 0,
      unchecked: pairwise.length + fullProfiles.length,
    },
    fullProfiles,
    inspectedSha: inputs.inspectedSha ?? INSPECTED_SOURCE_SHA,
    limitations: [
      'Shared AgentRuntime startup validator is absent; no combination was accepted or rejected.',
      'Pairwise records do not establish full-profile acceptance.',
      'Does not establish resource availability or behavioral compatibility.',
      'Missing configuration is not encoded as a compatibility rejection.',
      'Transitive mount dependencies were not inspected and are not enforced here.',
    ],
    mountUniverse,
    packageScripts: {
      typecheck: INSPECTED_PACKAGE_SCRIPTS.typecheck,
      test: INSPECTED_PACKAGE_SCRIPTS.test,
    },
    pairwise,
    reason_code: 'blocked_validator_absent' as const,
    sharedValidator: seam,
    status: 'blocked' as const,
  };

  return {
    ...body,
    digest: sha256Hex(canonicalJson(body)),
  };
}

export function digestMatrixBody(body: unknown): string {
  return sha256Hex(canonicalJson(body));
}
