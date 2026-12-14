/** Host-supplied execution evidence only; this module does not run tests or inference. */
export const CONTINUATION_GATE_FILES = [
  'src/runtime/__tests__/cap_provider_transcript_106_matrix.test.ts',
  'src/runtime/__tests__/cap_provider_transcript_106_e113_cases.test.ts',
] as const;

export const CONTINUATION_GATE_MANIFEST = {
  inspectedMainSha: '3c395c69cc95d9537d3ca36d0213f128998d1f31',
  exports: ['ActionDecoder.decode', 'decodeNativeEnvelope', 'makeNativeAssistantMessage', 'serializeRequest', 'serializeChatCompletionRequest'],
  decoderKinds: ['rejected', 'tool_call', 'final_answer', 'plan_revision'],
  envelopeKinds: ['rejected', 'legacy', 'native'],
  files: [
    {
      path: CONTINUATION_GATE_FILES[0],
      cases: [
        'verifies request serializer exports are defined and functions',
        'guarantees byte-identical serialization without mutation or wrapper drift',
        'evaluates ActionDecoder against test matrix cases and emits per-case kind/reason diagnostics',
      ],
    },
    {
      path: CONTINUATION_GATE_FILES[1],
      cases: [
        'serializer imports resolve to functions (import unresolved is not a decoder failure)',
        'case native: a well-formed single native call decodes native',
        'case legacy: an envelope without tool_calls decodes legacy',
        'case malformed (unparseable arguments): decodes rejected',
        'case malformed (empty provider id): decodes rejected',
        'case malformed (tool_calls not an array): decodes rejected',
        'slice policy, batch dispatcher not mounted: two native calls in one turn are rejected',
        'reasoning_details present',
        'reasoning_details absent',
      ],
    },
  ],
} as const;

export interface GateCaseEvidence {
  /** Vitest leaf test title, not its ancestor suite titles. */
  name: string;
  status: 'passed' | 'failed' | 'skipped' | 'todo';
}

export interface GateFileEvidence {
  path: string;
  /** Exit code from the direct per-file invocation, not a surrounding wrapper. */
  exitCode: number | null;
  timedOut: boolean;
  elapsedMs: number | null;
  cases: readonly GateCaseEvidence[];
}

export interface ContinuationGateEvidence {
  testedSha: string;
  dirtyTree: boolean;
  files: readonly GateFileEvidence[];
}

export type ContinuationGateReason =
  | 'execution_unavailable'
  | 'revision_mismatch'
  | 'dirty_tree'
  | 'file_evidence_missing'
  | 'execution_incomplete'
  | 'case_evidence_missing'
  | 'matrix_failed';

export interface ContinuationGateDecision {
  status: 'pass' | 'fail' | 'could-not-run';
  reason: ContinuationGateReason | null;
  /** Never a live score or authorization to contact a provider. */
  score_available: false;
  pass_count: null;
  passedCounts: Readonly<Record<string, number>>;
}

/**
 * Fail closed on stale, collected-only, skipped, duplicated or incomplete evidence.
 * Raw exception text and arbitrary test names are never copied into the decision.
 * A pass establishes only the committed decoder/request-builder gate.
 */
export function assessContinuationGate(
  freshMainSha: string,
  evidence: ContinuationGateEvidence | null,
): ContinuationGateDecision {
  const passedCounts: Record<string, number> = {};
  const decision = (status: ContinuationGateDecision['status'], reason: ContinuationGateReason | null): ContinuationGateDecision => ({
    status, reason, score_available: false, pass_count: null, passedCounts: { ...passedCounts },
  });
  if (!evidence) return decision('could-not-run', 'execution_unavailable');
  if (!/^[0-9a-f]{40}$/.test(freshMainSha) || evidence.testedSha !== freshMainSha) {
    return decision('could-not-run', 'revision_mismatch');
  }
  if (evidence.dirtyTree) return decision('could-not-run', 'dirty_tree');

  // A reproduced failure wins over missing evidence in a different file.
  for (const required of CONTINUATION_GATE_MANIFEST.files) {
    const matches = evidence.files.filter(file => file.path === required.path);
    if (matches.length !== 1) continue;
    const file = matches[0];
    if (!file) continue;
    passedCounts[required.path] = file.cases.filter(test => test.status === 'passed').length;
    if (file.cases.some(test => test.status === 'failed') || (file.exitCode !== null && file.exitCode !== 0)) {
      return decision('fail', 'matrix_failed');
    }
  }
  for (const required of CONTINUATION_GATE_MANIFEST.files) {
    const matches = evidence.files.filter(file => file.path === required.path);
    const file = matches[0];
    if (matches.length !== 1 || !file) return decision('could-not-run', 'file_evidence_missing');
    if (file.exitCode !== 0 || file.timedOut || file.elapsedMs === null || !Number.isFinite(file.elapsedMs) || file.elapsedMs < 0) {
      return decision('could-not-run', 'execution_incomplete');
    }
    if (file.cases.some(test => test.status !== 'passed')) return decision('could-not-run', 'execution_incomplete');
    if (new Set(file.cases.map(test => test.name)).size !== file.cases.length) {
      return decision('could-not-run', 'case_evidence_missing');
    }
    for (const name of required.cases) {
      if (!file.cases.some(test => test.name === name && test.status === 'passed')) {
        return decision('could-not-run', 'case_evidence_missing');
      }
    }
  }
  return decision('pass', null);
}
