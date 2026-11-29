import { describe, expect, it, vi } from 'vitest';
import {
  ExperienceConsolidationPass,
  normalizeConsolidationConfig,
  type ConsolidationPassInput,
  type ConsolidationPersistence,
  type ConsolidationWriteEnvelope,
  type CurrentRunObservationSource,
  type EpisodeRecord,
  type MemoryDisclosureAuthorizer,
  type SourceRef,
} from '../cap_experience_consolidation_84';

type Adapter = ConsolidationPassInput['adapter'];

function makeAdapter(
  response: unknown,
  usage?: { tokens?: number; cost?: number },
): Adapter & { complete: ReturnType<typeof vi.fn> } {
  return {
    complete: vi.fn(async () => ({ response, usage })),
  };
}

function makePersistence(overrides: Partial<ConsolidationPersistence> = {}) {
  const revisions: Array<{ envelope: ConsolidationWriteEnvelope; revisionId: string }> = [];
  const authorizeWrite = vi.fn(
    async (envelope: ConsolidationWriteEnvelope) => ({
      allowed: true,
      authorizedEnvelope: envelope,
    }),
  );
  const appendRevision = vi.fn(
    async (envelope: ConsolidationWriteEnvelope) => {
      const revisionId = `rev_${revisions.length + 1}`;
      revisions.push({ envelope, revisionId });
      return { revisionId };
    },
  );

  return {
    revisions,
    authorizeWrite,
    appendRevision,
    ...overrides,
  };
}

const allowAllDisclosure: MemoryDisclosureAuthorizer = {
  authorizeDisclosure: async ({ content }) => ({ allowed: true, sanitized: content }),
};

function makeEpisodeStore(records: EpisodeRecord[]) {
  return {
    listForRun: vi.fn(() => records),
  };
}

function episodeRecord(
  id: string,
  overrides: Partial<EpisodeRecord> = {},
): EpisodeRecord {
  return {
    id,
    principal: 'alice',
    runBinding: 'run1',
    version: 'v1',
    digest: 'd1',
    content: `content for ${id}`,
    exposed: true,
    ...overrides,
  };
}

function sourceRef(
  id: string,
  overrides: Partial<SourceRef> = {},
): SourceRef {
  return {
    storeKind: 'episode',
    principal: 'alice',
    runBinding: 'run1',
    id,
    version: 'v1',
    digest: 'd1',
    ...overrides,
  };
}

describe('cap_experience_consolidation_84', () => {
  it('is disabled by default and preserves adapter-call counts', async () => {
    const adapter = makeAdapter({ lessons: [] });
    const persistence = makePersistence();
    const pass = new ExperienceConsolidationPass();

    const result = await pass.consolidate({
      passId: 'p1',
      principal: 'alice',
      runBinding: 'run1',
      config: {},
      adapter,
      persistence,
      disclosureAuthorizer: allowAllDisclosure,
      episodeStore: makeEpisodeStore([episodeRecord('ep1')]),
    });

    expect(result.status).toBe('disabled');
    expect(result.reasons).toContain('consolidation_disabled');
    expect(result.adapterCalls).toBe(0);
    expect(adapter.complete).not.toHaveBeenCalled();
    expect(persistence.appendRevision).not.toHaveBeenCalled();
  });

  it('fails closed with consolidation_unavailable when no sources are present', async () => {
    const adapter = makeAdapter({ lessons: [] });
    const persistence = makePersistence();
    const pass = new ExperienceConsolidationPass();

    const result = await pass.consolidate({
      passId: 'p2',
      principal: 'alice',
      runBinding: 'run1',
      config: { enabled: true },
      adapter,
      persistence,
      disclosureAuthorizer: allowAllDisclosure,
    });

    expect(result.status).toBe('consolidation_unavailable');
    expect(result.candidates).toEqual([]);
    expect(result.persistedRevisions).toEqual([]);
    expect(adapter.complete).not.toHaveBeenCalled();
    expect(persistence.appendRevision).not.toHaveBeenCalled();
  });

  it('reports blocked when the required write seam is absent', async () => {
    const adapter = makeAdapter({ lessons: [] });
    const pass = new ExperienceConsolidationPass();

    const result = await pass.consolidate({
      passId: 'p3',
      principal: 'alice',
      runBinding: 'run1',
      config: { enabled: true },
      adapter,
      persistence: undefined,
      disclosureAuthorizer: allowAllDisclosure,
      episodeStore: makeEpisodeStore([episodeRecord('ep1')]),
    });

    expect(result.status).toBe('blocked');
    expect(result.reasons).toContain('write_seam_absent');
    expect(adapter.complete).not.toHaveBeenCalled();
  });

  it('writes only after the host authorizes the complete canonical envelope', async () => {
    const ref = sourceRef('ep1');
    const adapter = makeAdapter(
      {
        lessons: [
          {
            candidate_id: 'c1',
            content: 'lesson from episode',
            source_refs: [ref],
          },
        ],
      },
      { tokens: 10, cost: 0.01 },
    );
    const persistence = makePersistence();
    const pass = new ExperienceConsolidationPass();

    const result = await pass.consolidate({
      passId: 'p4',
      principal: 'alice',
      runBinding: 'run1',
      config: { enabled: true },
      adapter,
      persistence,
      disclosureAuthorizer: allowAllDisclosure,
      episodeStore: makeEpisodeStore([episodeRecord('ep1')]),
    });

    expect(result.status).toBe('completed');
    expect(result.persistedRevisions).toHaveLength(1);
    expect(result.persistedRevisions[0].sourceRefs).toEqual([ref]);
    expect(result.persistedRevisions[0].passId).toBe('p4');

    expect(persistence.authorizeWrite).toHaveBeenCalledWith({
      principal: 'alice',
      operation: 'append_lesson_revision',
      content: 'lesson from episode',
      source_bindings: [ref],
      pass_id: 'p4',
    });
    expect(persistence.appendRevision).toHaveBeenCalled();
    expect(
      persistence.authorizeWrite.mock.invocationCallOrder[0],
    ).toBeLessThan(persistence.appendRevision.mock.invocationCallOrder[0]);
  });

  it('rejects foreign, unexposed, stale, and fabricated source_refs independently', async () => {
    const validRef = sourceRef('ep1');
    const adapter = makeAdapter({
      lessons: [
        {
          candidate_id: 'valid',
          content: 'valid lesson',
          source_refs: [validRef],
        },
        {
          candidate_id: 'foreign',
          content: 'foreign lesson',
          source_refs: [sourceRef('ep1', { principal: 'mallory' })],
        },
        {
          candidate_id: 'stale',
          content: 'stale lesson',
          source_refs: [sourceRef('ep1', { version: 'old' })],
        },
        {
          candidate_id: 'fabricated',
          content: 'fabricated lesson',
          source_refs: [sourceRef('nope')],
        },
        {
          candidate_id: 'hidden',
          content: 'hidden lesson',
          source_refs: [sourceRef('hidden')],
        },
      ],
    });
    const persistence = makePersistence();
    const pass = new ExperienceConsolidationPass();

    const result = await pass.consolidate({
      passId: 'p5',
      principal: 'alice',
      runBinding: 'run1',
      config: { enabled: true, maxCandidates: 5 },
      adapter,
      persistence,
      disclosureAuthorizer: allowAllDisclosure,
      episodeStore: makeEpisodeStore([
        episodeRecord('ep1'),
        episodeRecord('hidden', { exposed: false }),
      ]),
    });

    expect(result.status).toBe('completed');
    expect(result.persistedRevisions).toHaveLength(1);
    expect(result.persistedRevisions[0].candidateId).toBe('valid');

    const reasons = result.rejectedCandidates.map((rejection) => rejection.reason);
    expect(reasons).toContain('foreign_principal');
    expect(reasons).toContain('stale_version');
    expect(reasons).toContain('fabricated_ref');
    expect(reasons).toContain('unexposed_source');
  });

  it('does not disclose denied source bytes to the adapter and rejects candidates using them', async () => {
    const deniedRef = sourceRef('ep1');
    const allowedRef = sourceRef('ep2');
    const adapter = makeAdapter({
      lessons: [
        {
          candidate_id: 'denied_candidate',
          content: 'lesson from denied source',
          source_refs: [deniedRef],
        },
      ],
    });
    const persistence = makePersistence();
    const disclosureAuthorizer: MemoryDisclosureAuthorizer = {
      authorizeDisclosure: async ({ sourceRef }) => {
        if (sourceRef.id === 'ep1') {
          return { allowed: false, reason: 'denied_by_policy' };
        }
        return { allowed: true, sanitized: `sanitized ${sourceRef.id}` };
      },
    };
    const pass = new ExperienceConsolidationPass();

    const result = await pass.consolidate({
      passId: 'p6',
      principal: 'alice',
      runBinding: 'run1',
      config: { enabled: true },
      adapter,
      persistence,
      disclosureAuthorizer,
      episodeStore: makeEpisodeStore([episodeRecord('ep1'), episodeRecord('ep2')]),
    });

    expect(result.status).toBe('completed');
    expect(result.persistedRevisions).toHaveLength(0);
    expect(result.rejectedCandidates).toHaveLength(1);
    expect(result.rejectedCandidates[0].reason).toBe('disclosure_denied');
    expect(persistence.appendRevision).not.toHaveBeenCalled();

    const prompt = adapter.complete.mock.calls[0][0] as {
      sources: Array<{ id: string }>;
    };
    expect(prompt.sources.map((source) => source.id)).toEqual(['ep2']);
  });

  it('preserves inherited lineage separately and requires a new write authorization', async () => {
    const firstRef = sourceRef('ep1');
    const firstAdapter = makeAdapter({
      lessons: [
        {
          candidate_id: 'first',
          content: 'first lesson',
          source_refs: [firstRef],
        },
      ],
    });
    const firstPersistence = makePersistence();
    const pass = new ExperienceConsolidationPass();

    const firstResult = await pass.consolidate({
      passId: 'p7a',
      principal: 'alice',
      runBinding: 'run1',
      config: { enabled: true },
      adapter: firstAdapter,
      persistence: firstPersistence,
      disclosureAuthorizer: allowAllDisclosure,
      episodeStore: makeEpisodeStore([episodeRecord('ep1')]),
    });

    expect(firstResult.persistedRevisions).toHaveLength(1);
    const baseRevision = firstResult.persistedRevisions[0];

    const secondRef = sourceRef('ep2');
    const secondAdapter = makeAdapter({
      lessons: [
        {
          candidate_id: 'second',
          content: 'second lesson',
          source_refs: [secondRef],
        },
      ],
    });
    const secondPersistence = makePersistence();

    const secondResult = await pass.consolidate({
      passId: 'p7b',
      principal: 'alice',
      runBinding: 'run1',
      config: { enabled: true },
      adapter: secondAdapter,
      persistence: secondPersistence,
      disclosureAuthorizer: allowAllDisclosure,
      episodeStore: makeEpisodeStore([episodeRecord('ep2')]),
      baseRevision,
    });

    expect(secondResult.persistedRevisions).toHaveLength(1);
    const revision = secondResult.persistedRevisions[0];
    expect(revision.sourceRefs).toEqual([secondRef]);
    expect(revision.inheritedLineage?.revisionIds).toEqual([baseRevision.revisionId]);
    expect(revision.inheritedLineage?.contentDigests).toEqual([baseRevision.contentDigest]);
    expect(secondPersistence.authorizeWrite).toHaveBeenCalledWith({
      principal: 'alice',
      operation: 'append_lesson_revision',
      content: 'second lesson',
      source_bindings: [secondRef],
      pass_id: 'p7b',
    });
  });

  it('does not mutate the originating run report or ledger', async () => {
    const runReport = Object.freeze({
      outcome: 'completion' as const,
      answer: 'terminal answer',
      citations: [],
      steps: 2,
      turns: 2,
      usage: { knownTokens: 10, knownCost: 0.01, unknownUsageSeen: false },
      ledger: Object.freeze({ intentId: 'intent1', remainingAllowance: 1 }),
      unresolved: [],
      capabilities: {},
      validator: 'subset' as const,
      reasons: ['final_answer'],
    });

    const adapter = makeAdapter({
      lessons: [
        {
          candidate_id: 'c1',
          content: 'lesson',
          source_refs: [sourceRef('ep1')],
        },
      ],
    });
    const persistence = makePersistence();
    const pass = new ExperienceConsolidationPass();

    await pass.consolidate({
      passId: 'p8',
      principal: 'alice',
      runBinding: 'run1',
      config: { enabled: true },
      adapter,
      persistence,
      disclosureAuthorizer: allowAllDisclosure,
      episodeStore: makeEpisodeStore([episodeRecord('ep1')]),
      runReport,
    });

    expect(runReport.outcome).toBe('completion');
    expect(runReport.answer).toBe('terminal answer');
    expect(runReport.ledger).toEqual({ intentId: 'intent1', remainingAllowance: 1 });
  });

  it('stops the pass when usage is unknown under an active cap', async () => {
    const adapter = makeAdapter({
      lessons: [
        {
          candidate_id: 'c1',
          content: 'lesson',
          source_refs: [sourceRef('ep1')],
        },
      ],
    });
    adapter.complete.mockResolvedValueOnce({ response: { lessons: [] }, usage: undefined });
    const persistence = makePersistence();
    const pass = new ExperienceConsolidationPass();

    const result = await pass.consolidate({
      passId: 'p9',
      principal: 'alice',
      runBinding: 'run1',
      config: { enabled: true, maxOutputTokens: 100, maxCost: 1 },
      adapter,
      persistence,
      disclosureAuthorizer: allowAllDisclosure,
      episodeStore: makeEpisodeStore([episodeRecord('ep1')]),
    });

    expect(result.status).toBe('budget_exhausted');
    expect(result.reasons).toContain('unknown_usage_under_cap');
    expect(persistence.appendRevision).not.toHaveBeenCalled();
  });

  it('does not persist when host write authorization is denied', async () => {
    const adapter = makeAdapter({
      lessons: [
        {
          candidate_id: 'c1',
          content: 'lesson',
          source_refs: [sourceRef('ep1')],
        },
      ],
    });
    const persistence = makePersistence({
      authorizeWrite: vi.fn(async () => ({ allowed: false, reason: 'host_denied' })),
    });
    const pass = new ExperienceConsolidationPass();

    const result = await pass.consolidate({
      passId: 'p10',
      principal: 'alice',
      runBinding: 'run1',
      config: { enabled: true },
      adapter,
      persistence,
      disclosureAuthorizer: allowAllDisclosure,
      episodeStore: makeEpisodeStore([episodeRecord('ep1')]),
    });

    expect(result.status).toBe('completed');
    expect(result.persistedRevisions).toHaveLength(0);
    expect(result.rejectedCandidates).toHaveLength(1);
    expect(result.rejectedCandidates[0].reason).toBe('write_authorization_denied');
    expect(persistence.appendRevision).not.toHaveBeenCalled();
  });

  it('clamps configuration to hard limits and keeps disabled default', () => {
    const config = normalizeConsolidationConfig({
      enabled: true,
      maxCandidates: 999,
      maxCandidateBytes: 99999,
      maxSourceRefsPerCandidate: 999,
      maxPassBytes: 99999,
      maxOutputTokens: 99999,
    });

    expect(config.maxCandidates).toBe(8);
    expect(config.maxCandidateBytes).toBe(8192);
    expect(config.maxSourceRefsPerCandidate).toBe(8);
    expect(config.maxPassBytes).toBe(32768);
    expect(config.maxOutputTokens).toBe(4096);

    expect(normalizeConsolidationConfig().enabled).toBe(false);
  });

  it('deduplicates repeated invocations by pass id', async () => {
    const adapter = makeAdapter({
      lessons: [
        {
          candidate_id: 'c1',
          content: 'lesson',
          source_refs: [sourceRef('ep1')],
        },
      ],
    });
    const persistence = makePersistence();
    const pass = new ExperienceConsolidationPass();
    const input: ConsolidationPassInput = {
      passId: 'p11',
      principal: 'alice',
      runBinding: 'run1',
      config: { enabled: true },
      adapter,
      persistence,
      disclosureAuthorizer: allowAllDisclosure,
      episodeStore: makeEpisodeStore([episodeRecord('ep1')]),
    };

    const first = await pass.consolidate(input);
    const second = await pass.consolidate(input);

    expect(second).toBe(first);
    expect(adapter.complete).toHaveBeenCalledTimes(1);
    expect(persistence.appendRevision).toHaveBeenCalledTimes(1);
  });
});
