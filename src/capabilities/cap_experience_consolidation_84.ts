import type { ModelAdapter, RunReport, UsageInfo } from '../runtime/agent_runtime';
import { redactExperienceText } from './cap_experience_curator_27';

export type ConsolidationStatus =
  | 'completed'
  | 'consolidation_unavailable'
  | 'blocked'
  | 'budget_exhausted'
  | 'deadline_exceeded'
  | 'cancelled'
  | 'disabled'
  | 'duplicate';

export type SourceStoreKind = 'episode' | 'observation';

export interface SourceManifestEntry {
  storeKind: SourceStoreKind;
  principal: string;
  runBinding: string;
  id: string;
  version: string;
  digest: string;
  exposedExtent: { bytes: number; chars: number };
}

export interface SourceRef {
  storeKind: SourceStoreKind;
  principal: string;
  runBinding: string;
  id: string;
  version: string;
  digest: string;
}

export interface EpisodeRecord {
  id: string;
  principal: string;
  runBinding: string;
  version: string;
  digest: string;
  content: unknown;
  exposed?: boolean;
  exposedExtent?: { bytes: number; chars?: number };
}

export interface EpisodeStore {
  listForRun(runBinding: string, principal: string): EpisodeRecord[];
}

export interface CurrentRunObservationSource {
  call_id: string;
  principal: string;
  runBinding: string;
  toolName: string;
  status: string;
  output: unknown;
}

export interface MemoryDisclosureAuthorization {
  allowed: boolean;
  reason?: string;
  sanitized?: unknown;
}

export interface MemoryDisclosureAuthorizer {
  authorizeDisclosure(request: {
    principal: string;
    destination: 'consolidation_inference';
    sourceRef: SourceRef;
    content: unknown;
  }): Promise<MemoryDisclosureAuthorization> | MemoryDisclosureAuthorization;
}

export interface ConsolidationWriteEnvelope {
  principal: string;
  operation: 'append_lesson_revision';
  content: string;
  source_bindings: SourceRef[];
  pass_id: string;
}

export interface ConsolidationPersistence {
  authorizeWrite(
    envelope: ConsolidationWriteEnvelope,
  ): Promise<{
    allowed: boolean;
    reason?: string;
    authorizedEnvelope?: ConsolidationWriteEnvelope;
  }>;
  appendRevision(
    envelope: ConsolidationWriteEnvelope,
  ): Promise<{ revisionId: string }>;
}

export interface ConsolidationConfig {
  enabled: boolean;
  maxCandidates: number;
  maxCandidateBytes: number;
  maxSourceRefsPerCandidate: number;
  maxPassBytes: number;
  maxInputEntries: number;
  maxOutputTokens: number;
  maxAttempts: number;
  maxCost: number;
  deadlineMs: number;
}

export interface InheritedLineage {
  revisionIds: string[];
  contentDigests: string[];
}

export interface LessonCandidate {
  candidateId: string;
  principal: string;
  content: string;
  sourceRefs: SourceRef[];
  passId: string;
  contentDigest: string;
  proposalInputs: {
    sourceRefs: SourceRef[];
    passId: string;
    adapterCallId: string;
    createdAt: string;
  };
  inheritedLineage?: InheritedLineage;
  usageRestrictions: readonly ['advisory_only', 'no_skill_activation', 'no_improvement_claim'];
}

export interface LessonRevision extends LessonCandidate {
  revisionId: string;
  createdAt: string;
}

export type CandidateRejectionReason =
  | 'source_ref_unresolved'
  | 'foreign_principal'
  | 'unexposed_source'
  | 'stale_version'
  | 'fabricated_ref'
  | 'disclosure_denied'
  | 'write_authorization_denied'
  | 'invalid_candidate'
  | 'candidate_too_large'
  | 'too_many_source_refs'
  | 'lesson_only_violation'
  | 'limit_exceeded'
  | 'persistence_error';

export interface CandidateRejection {
  candidateId: string;
  reason: CandidateRejectionReason;
  detail?: string;
}

export interface ConsolidationUsage {
  knownTokens: number;
  knownCost: number;
  unknownUsageSeen: boolean;
}

export interface ConsolidationPassResult {
  passId: string;
  status: ConsolidationStatus;
  reasons: string[];
  candidates: LessonCandidate[];
  persistedRevisions: LessonRevision[];
  rejectedCandidates: CandidateRejection[];
  manifest: SourceManifestEntry[];
  adapterCalls: number;
  startedAt: string;
  finishedAt: string;
  usage: ConsolidationUsage;
}

export interface ConsolidationPassInput {
  passId: string;
  principal: string;
  runBinding: string;
  config?: Partial<ConsolidationConfig>;
  episodeStore?: EpisodeStore;
  currentRunObservations?: CurrentRunObservationSource[];
  adapter: ModelAdapter;
  persistence?: ConsolidationPersistence;
  disclosureAuthorizer?: MemoryDisclosureAuthorizer;
  signal?: AbortSignal;
  baseRevision?: LessonRevision;
  runReport?: RunReport;
}

interface InternalSource {
  entry: SourceManifestEntry;
  content: unknown;
  authorized: boolean;
  sanitized?: string;
}

interface SourceManifestInternal {
  entries: SourceManifestEntry[];
  internalSources: Map<string, InternalSource>;
  knownUnexposedIds: Set<string>;
  totalBytes: number;
}

interface ProposedLesson {
  candidate_id: string;
  content: string;
  source_refs: SourceRef[];
  kind?: string;
}

const HARD_CONSOLIDATION_LIMITS = Object.freeze({
  maxCandidates: 8,
  maxCandidateBytes: 8192,
  maxSourceRefsPerCandidate: 8,
  maxPassBytes: 32768,
  maxOutputTokens: 4096,
  maxAttempts: 8,
  maxDeadlineMs: 300000,
});

const DEFAULT_CONFIG_SOURCE = Object.freeze({
  enabled: false,
  maxCandidates: 3,
  maxCandidateBytes: 2048,
  maxSourceRefsPerCandidate: 4,
  maxPassBytes: 16384,
  maxInputEntries: 12,
  maxOutputTokens: 4096,
  maxAttempts: 1,
  maxCost: 0.25,
  deadlineMs: 30000,
});

export function normalizeConsolidationConfig(
  partial: Partial<ConsolidationConfig> = {},
): ConsolidationConfig {
  const enabled = partial.enabled === true;
  const clamp = (value: number | undefined, fallback: number, hardMax: number): number => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.min(hardMax, Math.max(0, Math.floor(value)));
  };

  const maxCandidates = clamp(
    partial.maxCandidates,
    DEFAULT_CONFIG_SOURCE.maxCandidates,
    HARD_CONSOLIDATION_LIMITS.maxCandidates,
  );
  const maxCandidateBytes = clamp(
    partial.maxCandidateBytes,
    DEFAULT_CONFIG_SOURCE.maxCandidateBytes,
    HARD_CONSOLIDATION_LIMITS.maxCandidateBytes,
  );
  const maxSourceRefsPerCandidate = clamp(
    partial.maxSourceRefsPerCandidate,
    DEFAULT_CONFIG_SOURCE.maxSourceRefsPerCandidate,
    HARD_CONSOLIDATION_LIMITS.maxSourceRefsPerCandidate,
  );
  const maxPassBytes = clamp(
    partial.maxPassBytes,
    DEFAULT_CONFIG_SOURCE.maxPassBytes,
    HARD_CONSOLIDATION_LIMITS.maxPassBytes,
  );
  const maxInputEntries = clamp(
    partial.maxInputEntries,
    maxCandidates * maxSourceRefsPerCandidate,
    HARD_CONSOLIDATION_LIMITS.maxCandidates * HARD_CONSOLIDATION_LIMITS.maxSourceRefsPerCandidate,
  );
  const maxOutputTokens = clamp(
    partial.maxOutputTokens,
    DEFAULT_CONFIG_SOURCE.maxOutputTokens,
    HARD_CONSOLIDATION_LIMITS.maxOutputTokens,
  );
  const maxAttempts = clamp(
    partial.maxAttempts,
    DEFAULT_CONFIG_SOURCE.maxAttempts,
    HARD_CONSOLIDATION_LIMITS.maxAttempts,
  );
  const maxCost =
    typeof partial.maxCost === 'number' && Number.isFinite(partial.maxCost)
      ? Math.max(0, partial.maxCost)
      : DEFAULT_CONFIG_SOURCE.maxCost;
  const deadlineMs = clamp(
    partial.deadlineMs,
    DEFAULT_CONFIG_SOURCE.deadlineMs,
    HARD_CONSOLIDATION_LIMITS.maxDeadlineMs,
  );

  return Object.freeze({
    enabled,
    maxCandidates,
    maxCandidateBytes,
    maxSourceRefsPerCandidate,
    maxPassBytes,
    maxInputEntries,
    maxOutputTokens,
    maxAttempts,
    maxCost,
    deadlineMs,
  });
}

export const DEFAULT_CONSOLIDATION_CONFIG = normalizeConsolidationConfig();

export function serializeConsolidationWriteEnvelope(
  envelope: ConsolidationWriteEnvelope,
): string {
  return canonicalize(envelope);
}

export function digestConsolidationWriteEnvelope(
  envelope: ConsolidationWriteEnvelope,
): string {
  return stableDigest(serializeConsolidationWriteEnvelope(envelope));
}

export class ExperienceConsolidationPass {
  private readonly completedPasses = new Map<string, ConsolidationPassResult>();
  private readonly clock: () => Date;

  constructor(clock: () => Date = () => new Date()) {
    this.clock = clock;
  }

  async consolidate(input: ConsolidationPassInput): Promise<ConsolidationPassResult> {
    const startedAt = this.clock().toISOString();
    const startMs = this.clock().getTime();
    const cached = this.completedPasses.get(input.passId);
    if (cached) {
      return cached;
    }

    const config = normalizeConsolidationConfig(input.config);
    const emptyUsage = (): ConsolidationUsage => ({
      knownTokens: 0,
      knownCost: 0,
      unknownUsageSeen: false,
    });

    const finish = (
      status: ConsolidationStatus,
      reasons: string[],
      extra: Partial<ConsolidationPassResult> = {},
    ): ConsolidationPassResult => {
      const result: ConsolidationPassResult = {
        passId: input.passId,
        status,
        reasons,
        candidates: [],
        persistedRevisions: [],
        rejectedCandidates: [],
        manifest: [],
        adapterCalls: 0,
        startedAt,
        finishedAt: this.clock().toISOString(),
        usage: emptyUsage(),
        ...extra,
      };
      this.completedPasses.set(input.passId, result);
      return result;
    };

    if (!config.enabled) {
      return finish('disabled', ['consolidation_disabled']);
    }

    if (input.signal?.aborted) {
      return finish('cancelled', ['cancelled_before_start']);
    }

    const persistence = input.persistence;
    if (!persistence) {
      return finish('blocked', ['write_seam_absent']);
    }

    let manifest: SourceManifestInternal;
    try {
      manifest = buildSourceManifest(input);
    } catch {
      return finish('blocked', ['source_store_error']);
    }

    if (manifest.entries.length === 0) {
      return finish(
        'consolidation_unavailable',
        ['no_episode_store_and_no_eligible_in_run_dispositions'],
        { manifest: manifest.entries },
      );
    }

    if (manifest.totalBytes > config.maxPassBytes) {
      return finish('budget_exhausted', ['input_bytes_exceeded'], {
        manifest: manifest.entries,
      });
    }

    if (manifest.entries.length > config.maxInputEntries) {
      return finish('budget_exhausted', ['input_entries_exceeded'], {
        manifest: manifest.entries,
      });
    }

    const authorizedSources = await authorizeSourcesForInference(
      manifest.internalSources,
      input.disclosureAuthorizer,
      input.principal,
      config,
    );

    if (authorizedSources.length === 0) {
      return finish('blocked', ['no_authorized_sources'], {
        manifest: manifest.entries,
      });
    }

    if (input.signal?.aborted) {
      return finish('cancelled', ['cancelled_before_inference']);
    }

    if (this.clock().getTime() - startMs > config.deadlineMs) {
      return finish('deadline_exceeded', ['deadline_exceeded_before_inference'], {
        manifest: manifest.entries,
      });
    }

    const prompt = buildInferencePrompt(input, authorizedSources, config);
    let adapterResult: { response: unknown; usage?: UsageInfo };
    try {
      adapterResult = await input.adapter.complete(prompt);
    } catch {
      return finish('blocked', ['adapter_error'], {
        manifest: manifest.entries,
      });
    }

    if (input.signal?.aborted) {
      return finish('cancelled', ['cancelled_after_inference']);
    }

    const usage = trackUsage(adapterResult.usage, config);
    if (usage.unknownUsageSeen && (config.maxOutputTokens > 0 || config.maxCost > 0)) {
      return finish('budget_exhausted', ['unknown_usage_under_cap'], {
        manifest: manifest.entries,
        adapterCalls: 1,
        usage,
      });
    }

    if (
      usage.knownTokens > config.maxOutputTokens ||
      usage.knownCost > config.maxCost
    ) {
      return finish('budget_exhausted', ['output_token_or_cost_exceeded'], {
        manifest: manifest.entries,
        adapterCalls: 1,
        usage,
      });
    }

    const parsed = parseProposedLessons(
      adapterResult.response,
      config,
      input.passId,
    );

    const candidates: LessonCandidate[] = [];
    const rejectedCandidates: CandidateRejection[] = [...parsed.rejections];

    for (const proposed of parsed.proposed) {
      if (candidates.length >= config.maxCandidates) {
        rejectedCandidates.push({
          candidateId: proposed.candidate_id,
          reason: 'limit_exceeded',
        });
        continue;
      }

      const resolution = resolveCandidateSources(proposed.source_refs, manifest);
      if (!resolution.ok) {
        rejectedCandidates.push({
          candidateId: proposed.candidate_id,
          reason: resolution.reason,
          detail: resolution.detail,
        });
        continue;
      }

      const unauthorized = resolution.sources.filter((source) => !source.authorized);
      if (unauthorized.length > 0) {
        rejectedCandidates.push({
          candidateId: proposed.candidate_id,
          reason: 'disclosure_denied',
          detail: unauthorized[0].entry.id,
        });
        continue;
      }

      const candidate = makeCandidate(
        proposed,
        input,
        resolution.sources.map((source) => entryToSourceRef(source.entry)),
        this.clock(),
      );

      if (input.baseRevision) {
        candidate.inheritedLineage = {
          revisionIds: [input.baseRevision.revisionId],
          contentDigests: [input.baseRevision.contentDigest],
        };
      }

      candidates.push(candidate);
    }

    const persistedRevisions: LessonRevision[] = [];
    for (const candidate of candidates) {
      const envelope = buildWriteEnvelope(candidate);
      let authorization: {
        allowed: boolean;
        reason?: string;
        authorizedEnvelope?: ConsolidationWriteEnvelope;
      };
      try {
        authorization = await persistence.authorizeWrite(envelope);
      } catch {
        rejectedCandidates.push({
          candidateId: candidate.candidateId,
          reason: 'write_authorization_denied',
          detail: 'authorization_threw',
        });
        continue;
      }

      if (!authorization.allowed) {
        rejectedCandidates.push({
          candidateId: candidate.candidateId,
          reason: 'write_authorization_denied',
          detail: authorization.reason,
        });
        continue;
      }

      try {
        const appendResult = await persistence.appendRevision(
          authorization.authorizedEnvelope ?? envelope,
        );
        persistedRevisions.push({
          ...candidate,
          revisionId: appendResult.revisionId,
          createdAt: this.clock().toISOString(),
        });
      } catch {
        rejectedCandidates.push({
          candidateId: candidate.candidateId,
          reason: 'persistence_error',
        });
      }
    }

    return finish('completed', [], {
      candidates,
      persistedRevisions,
      rejectedCandidates,
      manifest: manifest.entries,
      adapterCalls: 1,
      usage,
    });
  }
}

export const cap_experience_consolidation_84 = Object.freeze({
  id: 'cap_experience_consolidation_84',
  name: 'Host-gated experience consolidation into the lesson store',
  status: 'active',
  added_epoch: 84,
  configuration: DEFAULT_CONSOLIDATION_CONFIG,
  interface: { host_invoked: true, tool_name: null },
});

function buildSourceManifest(input: ConsolidationPassInput): SourceManifestInternal {
  const entries: SourceManifestEntry[] = [];
  const internalSources = new Map<string, InternalSource>();
  const knownUnexposedIds = new Set<string>();
  let totalBytes = 0;

  const addSource = (
    storeKind: SourceStoreKind,
    principal: string,
    runBinding: string,
    id: string,
    version: string,
    digest: string,
    content: unknown,
    exposed: boolean,
  ): void => {
    const serialized = canonicalize(content);
    const bytes = Buffer.byteLength(serialized, 'utf8');
    const entry: SourceManifestEntry = {
      storeKind,
      principal,
      runBinding,
      id,
      version,
      digest,
      exposedExtent: { bytes, chars: serialized.length },
    };

    if (!exposed) {
      knownUnexposedIds.add(id);
      return;
    }

    entries.push(entry);
    internalSources.set(sourceKey(storeKind, id), {
      entry,
      content,
      authorized: false,
    });
    totalBytes += bytes;
  };

  if (input.episodeStore) {
    for (const record of input.episodeStore.listForRun(input.runBinding, input.principal)) {
      const digest = record.digest || stableDigest(canonicalize(record.content));
      const version = record.version || digest;
      addSource(
        'episode',
        record.principal,
        record.runBinding,
        record.id,
        version,
        digest,
        record.content,
        record.exposed !== false,
      );
    }
  }

  for (const observation of input.currentRunObservations ?? []) {
    if (observation.principal !== input.principal || observation.runBinding !== input.runBinding) {
      continue;
    }
    const digest = stableDigest(canonicalize(observation.output));
    addSource(
      'observation',
      observation.principal,
      observation.runBinding,
      observation.call_id,
      digest,
      digest,
      observation.output,
      true,
    );
  }

  return { entries, internalSources, knownUnexposedIds, totalBytes };
}

async function authorizeSourcesForInference(
  internalSources: Map<string, InternalSource>,
  disclosureAuthorizer: MemoryDisclosureAuthorizer | undefined,
  principal: string,
  config: ConsolidationConfig,
): Promise<InternalSource[]> {
  const authorized: InternalSource[] = [];
  for (const source of internalSources.values()) {
    if (!disclosureAuthorizer) {
      continue;
    }

    let decision: MemoryDisclosureAuthorization;
    try {
      decision = await disclosureAuthorizer.authorizeDisclosure({
        principal,
        destination: 'consolidation_inference',
        sourceRef: entryToSourceRef(source.entry),
        content: source.content,
      });
    } catch {
      continue;
    }

    if (!decision.allowed) {
      continue;
    }

    source.authorized = true;
    source.sanitized =
      decision.sanitized === undefined
        ? sanitizeUntrustedSource(source.content, config.maxCandidateBytes)
        : sanitizeUntrustedSource(decision.sanitized, config.maxCandidateBytes);
    authorized.push(source);
  }
  return authorized;
}

function buildInferencePrompt(
  input: ConsolidationPassInput,
  authorizedSources: InternalSource[],
  config: ConsolidationConfig,
): unknown {
  return {
    task: 'consolidation_lesson_proposal',
    pass_id: input.passId,
    principal: input.principal,
    run_binding: input.runBinding,
    max_candidates: config.maxCandidates,
    max_source_refs_per_candidate: config.maxSourceRefsPerCandidate,
    sources: authorizedSources.map((source) => ({
      __untrusted_source_data__: true,
      store_kind: source.entry.storeKind,
      principal: source.entry.principal,
      run_binding: source.entry.runBinding,
      id: source.entry.id,
      version: source.entry.version,
      digest: source.entry.digest,
      content:
        source.sanitized ?? sanitizeUntrustedSource(source.content, config.maxCandidateBytes),
    })),
  };
}

function parseProposedLessons(
  response: unknown,
  config: ConsolidationConfig,
  passId: string,
): { proposed: ProposedLesson[]; rejections: CandidateRejection[] } {
  let raw = response;
  if (typeof response === 'string') {
    try {
      raw = JSON.parse(response);
    } catch {
      return {
        proposed: [],
        rejections: [
          {
            candidateId: 'model_output',
            reason: 'invalid_candidate',
            detail: 'unparseable_model_output',
          },
        ],
      };
    }
  }

  let items: unknown[] = [];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.lessons)) items = obj.lessons;
    else if (Array.isArray(obj.candidates)) items = obj.candidates;
  }

  const proposed: ProposedLesson[] = [];
  const rejections: CandidateRejection[] = [];

  items.slice(0, config.maxCandidates).forEach((item, index) => {
    if (!item || typeof item !== 'object') {
      rejections.push({
        candidateId: `candidate_${passId}_${index}`,
        reason: 'invalid_candidate',
        detail: 'not_an_object',
      });
      return;
    }

    const obj = item as Record<string, unknown>;
    const candidateId =
      typeof obj.candidate_id === 'string'
        ? obj.candidate_id
        : `candidate_${passId}_${index}`;
    const content = typeof obj.content === 'string' ? obj.content : '';
    const sourceRefsRaw = obj.source_refs ?? obj.sourceRefs;

    if (!content.trim()) {
      rejections.push({ candidateId, reason: 'invalid_candidate', detail: 'missing_content' });
      return;
    }

    if (Buffer.byteLength(content, 'utf8') > config.maxCandidateBytes) {
      rejections.push({ candidateId, reason: 'candidate_too_large' });
      return;
    }

    if (!Array.isArray(sourceRefsRaw) || sourceRefsRaw.length === 0) {
      rejections.push({
        candidateId,
        reason: 'invalid_candidate',
        detail: 'missing_source_refs',
      });
      return;
    }

    if (sourceRefsRaw.length > config.maxSourceRefsPerCandidate) {
      rejections.push({ candidateId, reason: 'too_many_source_refs' });
      return;
    }

    const sourceRefs: SourceRef[] = [];
    for (const ref of sourceRefsRaw) {
      if (!isSourceRef(ref)) {
        rejections.push({
          candidateId,
          reason: 'invalid_candidate',
          detail: 'invalid_source_ref',
        });
        return;
      }
      sourceRefs.push(ref);
    }

    const kind = typeof obj.kind === 'string' ? obj.kind : 'lesson';
    if (!isLessonOnlyContent(content, kind)) {
      rejections.push({ candidateId, reason: 'lesson_only_violation' });
      return;
    }

    proposed.push({
      candidate_id: candidateId,
      content,
      source_refs: sourceRefs,
      kind,
    });
  });

  return { proposed, rejections };
}

function resolveCandidateSources(
  refs: SourceRef[],
  manifest: SourceManifestInternal,
):
  | { ok: true; sources: InternalSource[] }
  | { ok: false; reason: CandidateRejectionReason; detail?: string } {
  const sources: InternalSource[] = [];
  for (const ref of refs) {
    const resolved = resolveSourceRef(ref, manifest);
    if (!resolved.ok) {
      return { ok: false, reason: resolved.reason, detail: resolved.detail };
    }
    sources.push(resolved.source);
  }
  return { ok: true, sources };
}

function resolveSourceRef(
  ref: SourceRef,
  manifest: SourceManifestInternal,
):
  | { ok: true; source: InternalSource }
  | { ok: false; reason: CandidateRejectionReason; detail?: string } {
  const source = manifest.internalSources.get(sourceKey(ref.storeKind, ref.id));
  if (!source) {
    if (manifest.knownUnexposedIds.has(ref.id)) {
      return {
        ok: false,
        reason: 'unexposed_source',
        detail: `${ref.storeKind}:${ref.id}`,
      };
    }
    return {
      ok: false,
      reason: 'fabricated_ref',
      detail: `${ref.storeKind}:${ref.id}`,
    };
  }

  if (source.entry.principal !== ref.principal) {
    return {
      ok: false,
      reason: 'foreign_principal',
      detail: `${ref.principal} != ${source.entry.principal}`,
    };
  }

  if (source.entry.runBinding !== ref.runBinding) {
    return {
      ok: false,
      reason: 'fabricated_ref',
      detail: 'run_binding_mismatch',
    };
  }

  if (source.entry.version !== ref.version || source.entry.digest !== ref.digest) {
    return {
      ok: false,
      reason: 'stale_version',
      detail: `${ref.version}:${ref.digest} != ${source.entry.version}:${source.entry.digest}`,
    };
  }

  return { ok: true, source };
}

function makeCandidate(
  proposed: ProposedLesson,
  input: ConsolidationPassInput,
  sourceRefs: SourceRef[],
  now: Date,
): LessonCandidate {
  return {
    candidateId: proposed.candidate_id,
    principal: input.principal,
    content: proposed.content,
    sourceRefs: [...sourceRefs],
    passId: input.passId,
    contentDigest: stableDigest(proposed.content),
    proposalInputs: {
      sourceRefs: [...sourceRefs],
      passId: input.passId,
      adapterCallId: `${input.passId}:${proposed.candidate_id}`,
      createdAt: now.toISOString(),
    },
    usageRestrictions: ['advisory_only', 'no_skill_activation', 'no_improvement_claim'],
  };
}

function buildWriteEnvelope(candidate: LessonCandidate): ConsolidationWriteEnvelope {
  return {
    principal: candidate.principal,
    operation: 'append_lesson_revision',
    content: candidate.content,
    source_bindings: [...candidate.sourceRefs],
    pass_id: candidate.passId,
  };
}

function trackUsage(
  usage: UsageInfo | undefined,
  config: ConsolidationConfig,
): ConsolidationUsage {
  let knownTokens = 0;
  let knownCost = 0;
  let unknownUsageSeen = false;

  if (!usage) {
    if (config.maxOutputTokens > 0 || config.maxCost > 0) {
      unknownUsageSeen = true;
    }
  } else {
    if (typeof usage.tokens === 'number') {
      knownTokens += usage.tokens;
    } else if (config.maxOutputTokens > 0) {
      unknownUsageSeen = true;
    }

    if (typeof usage.cost === 'number') {
      knownCost += usage.cost;
    } else if (config.maxCost > 0) {
      unknownUsageSeen = true;
    }
  }

  return { knownTokens, knownCost, unknownUsageSeen };
}

function isSourceRef(value: unknown): value is SourceRef {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.storeKind === 'string' &&
    (obj.storeKind === 'episode' || obj.storeKind === 'observation') &&
    typeof obj.principal === 'string' &&
    typeof obj.runBinding === 'string' &&
    typeof obj.id === 'string' &&
    typeof obj.version === 'string' &&
    typeof obj.digest === 'string'
  );
}

function isLessonOnlyContent(content: string, kind: string): boolean {
  if (kind !== 'lesson') return false;
  const lower = content.toLowerCase();
  if (/\bskill[ -]?activation\b/.test(lower)) return false;
  if (/\bactivate\s+skill\b/.test(lower)) return false;
  if (/\bimprovement\s+claim\b/.test(lower)) return false;
  if (/\bautomatic\s+learning\b/.test(lower)) return false;
  return true;
}

function entryToSourceRef(entry: SourceManifestEntry): SourceRef {
  return {
    storeKind: entry.storeKind,
    principal: entry.principal,
    runBinding: entry.runBinding,
    id: entry.id,
    version: entry.version,
    digest: entry.digest,
  };
}

function sourceKey(storeKind: SourceStoreKind, id: string): string {
  return `${storeKind}\u0000${id}`;
}

function sanitizeUntrustedSource(content: unknown, maxChars: number): string {
  let serialized: string;
  try {
    serialized = canonicalize(content);
  } catch {
    serialized = String(content);
  }
  return redactExperienceText(serialized, maxChars);
}

function stableDigest(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `fnv1a:${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

function canonicalize(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalize(entry)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalize(obj[key])}`)
    .join(',')}}`;
}
