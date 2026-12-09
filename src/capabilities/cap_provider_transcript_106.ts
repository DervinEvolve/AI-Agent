export const DECODER_KIND_VOCABULARY = ['rejected', 'legacy', 'native'] as const;
export type DecoderKind = typeof DECODER_KIND_VOCABULARY[number];

type AssertNoToolCall = 'tool_call' extends DecoderKind ? never : true;
const _assertNoToolCall: AssertNoToolCall = true;
void _assertNoToolCall;

export type ProbeOutcome = 'pass' | 'fail' | 'could-not-run';

export interface ProbeFailure {
  caseId: string;
  expected: DecoderKind;
  actual: unknown;
  detail?: string;
}

export interface ProbeResult {
  outcome: ProbeOutcome;
  failures: ProbeFailure[];
}

type DecodeFn = (input: unknown) => unknown;
type SerializeFn = (input: unknown) => unknown;

function kindOf(decoded: unknown): unknown {
  if (decoded && typeof decoded === 'object' && 'kind' in decoded) {
    return (decoded as { kind: unknown }).kind;
  }
  return decoded;
}

function dispatchesOf(decoded: unknown): unknown[] | undefined {
  if (decoded && typeof decoded === 'object' && 'dispatches' in decoded) {
    const dispatches = (decoded as { dispatches?: unknown }).dispatches;
    return Array.isArray(dispatches) ? dispatches : undefined;
  }
  return undefined;
}

function hasZeroDispatches(decoded: unknown): boolean {
  const dispatches = dispatchesOf(decoded);
  if (dispatches !== undefined) {
    return dispatches.length === 0;
  }

  const toolCalls =
    decoded && typeof decoded === 'object' && 'tool_calls' in decoded
      ? (decoded as { tool_calls?: unknown }).tool_calls
      : undefined;
  return !Array.isArray(toolCalls) || toolCalls.length === 0;
}

function extractFirstMessage(serialized: unknown): unknown {
  if (Array.isArray(serialized)) return serialized[0];
  if (
    serialized &&
    typeof serialized === 'object' &&
    Array.isArray((serialized as { messages?: unknown }).messages)
  ) {
    return (serialized as { messages: unknown[] }).messages[0];
  }
  return serialized;
}

function trySerialize(serialize: SerializeFn, message: unknown): unknown | undefined {
  const attempts: Array<() => unknown> = [
    () => serialize({ messages: [message] }),
    () => serialize([message]),
    () => serialize(message),
  ];

  for (const attempt of attempts) {
    try {
      const out = attempt();
      const first = extractFirstMessage(out);
      if (first && typeof first === 'object') {
        return first;
      }
    } catch {
      // Try the next supported serializer shape.
    }
  }

  return undefined;
}

const nativeToolCall = {
  id: 'call_probe_1',
  type: 'function',
  function: {
    name: 'get_weather',
    arguments: '{"city":"Paris"}',
  },
};

export function evaluateProviderTranscriptProbe(
  decode: DecodeFn,
  serialize?: SerializeFn,
): ProbeResult {
  if (typeof decode !== 'function') {
    return { outcome: 'could-not-run', failures: [] };
  }

  const failures: ProbeFailure[] = [];

  const check = (caseId: string, input: unknown, expected: DecoderKind) => {
    let decoded: unknown;
    try {
      decoded = decode(input);
    } catch (error) {
      failures.push({
        caseId,
        expected,
        actual: 'threw',
        detail: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    const actual = kindOf(decoded);
    if (actual !== expected) {
      failures.push({ caseId, expected, actual });
    }

    if (expected === 'rejected' && actual === 'rejected' && !hasZeroDispatches(decoded)) {
      failures.push({
        caseId,
        expected,
        actual,
        detail: 'rejected result has non-zero dispatches',
      });
    }
  };

  check('tool_calls-absent', {}, 'legacy');
  check('tool_calls-null', { tool_calls: null }, 'legacy');
  check('tool_calls-empty-array', { tool_calls: [] }, 'legacy');
  check('valid-bare-native', { tool_calls: [nativeToolCall] }, 'native');
  check(
    'legacy-action-with-reasoning',
    { action: { type: 'probe_action' }, reasoning_details: { summary: 'legacy reasoning' } },
    'legacy',
  );
  check(
    'tool_calls-non-array',
    {
      tool_calls: {
        id: 'call_bad',
        type: 'function',
        function: { name: 'bad', arguments: '{}' },
      },
    },
    'rejected',
  );

  const malformedMembers = [
    { id: 'call_bad_type', type: 'not_function', function: { name: 'bad', arguments: '{}' } },
    { id: 'call_bad_name', type: 'function', function: { name: 123, arguments: '{}' } },
    { id: 'call_bad_args', type: 'function', function: { name: 'bad', arguments: 'not json' } },
  ];
  check('malformed-member-bad-type', { tool_calls: [malformedMembers[0]] }, 'rejected');
  check('malformed-member-non-string-name', { tool_calls: [malformedMembers[1]] }, 'rejected');
  check('malformed-member-invalid-json', { tool_calls: [malformedMembers[2]] }, 'rejected');

  if (serialize !== undefined) {
    const original = {
      tool_calls: [nativeToolCall],
      reasoning_details: { summary: 'probe reasoning' },
    };
    const roundtripped = trySerialize(serialize, original);

    if (!roundtripped) {
      failures.push({
        caseId: 'serializer-roundtrip',
        expected: 'native',
        actual: 'no message',
        detail: 'serializer returned no message for any supported call shape',
      });
    } else {
      const rt = roundtripped as {
        tool_calls?: unknown;
        reasoning_details?: unknown;
      };
      const sameToolCalls = JSON.stringify(rt.tool_calls) === JSON.stringify(original.tool_calls);
      const sameReasoning =
        JSON.stringify(rt.reasoning_details) === JSON.stringify(original.reasoning_details);

      if (!sameToolCalls || !sameReasoning) {
        failures.push({
          caseId: 'serializer-roundtrip',
          expected: 'native',
          actual: 'roundtrip mismatch',
          detail: `tool_calls=${sameToolCalls}, reasoning_details=${sameReasoning}`,
        });
      }
    }
  }

  return failures.length === 0
    ? { outcome: 'pass', failures }
    : { outcome: 'fail', failures };
}
