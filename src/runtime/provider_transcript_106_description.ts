import { decodeNativeEnvelope } from './native_envelope';
import { serializeRequest, type ChatCompletionPayload } from './request_serializer';

/**
 * cap_provider_transcript_106: bind the capability's `.description` to an
 * executed probe result.
 *
 * The description is a string derived from a probe that really runs the
 * decoder / serializer seam. The write is path-scoped: only `.description` of
 * the one capability entry is replaced, so `decoder_kind_contract` and every
 * other subfield keep their identity.
 */

export const PROVIDER_TRANSCRIPT_106_ID = 'cap_provider_transcript_106';

export type ProbeOutcome = 'pass' | 'fail' | 'could_not_run';

export interface ProbeCaseResult {
  name: string;
  expected: string;
  observed: string;
  ok: boolean;
}

export interface ProbeResult {
  outcome: ProbeOutcome;
  cases: ProbeCaseResult[];
}

type EnvelopeInput = Parameters<typeof decodeNativeEnvelope>[0];
type EnvelopeSchemas = Parameters<typeof decodeNativeEnvelope>[1];

const PROBE_SCHEMAS = [
  { name: 'add', inputSchema: { type: 'object', properties: { a: { type: 'number' } }, required: ['a'] } },
];

const PROVIDER_CALL_ID = 'call_prov_probe';

function nativeCall(id: string, argumentsText = '{"a":1}') {
  return { id, type: 'function', function: { name: 'add', arguments: argumentsText } };
}

function decodeKind(message: unknown): string {
  const result = decodeNativeEnvelope(
    message as EnvelopeInput,
    PROBE_SCHEMAS as unknown as EnvelopeSchemas,
  ) as unknown as { kind?: unknown };
  return typeof result?.kind === 'string' ? result.kind : `non-string kind ${JSON.stringify(result?.kind)}`;
}

function continuationObserved(): string {
  const assistant = {
    role: 'assistant',
    content: null,
    tool_calls: [nativeCall(PROVIDER_CALL_ID, '{ "a": 1 }')],
    reasoning_details: [{ type: 'reasoning.encrypted', data: 'opaque' }],
  };
  const before = JSON.stringify(assistant);
  const kind = decodeKind(assistant);
  if (kind !== 'native') return `decode kind=${kind}`;
  if (JSON.stringify(assistant) !== before) return 'decoder mutated assistant message';
  const payload = {
    model: 'thinkingmachines/inkling-2-small',
    messages: [
      { role: 'user', content: 'add one' },
      assistant,
      { role: 'tool', tool_call_id: PROVIDER_CALL_ID, content: '{"sum":1}' },
    ],
  } as unknown as ChatCompletionPayload;
  const wire = JSON.parse(serializeRequest(payload).toString('utf8')) as { messages?: unknown[] };
  const messages = Array.isArray(wire.messages) ? wire.messages : [];
  if (messages.length !== 3) return `wire has ${messages.length} messages`;
  if (JSON.stringify(messages[1]) !== before) return 'assistant message changed on the wire';
  const tool = messages[2] as Record<string, unknown>;
  if (tool.tool_call_id !== PROVIDER_CALL_ID) return 'tool_call_id is not the provider call id';
  return 'replayed_unchanged';
}

const PROBE_CASES: ReadonlyArray<{ name: string; expected: string; run: () => string }> = [
  {
    name: 'native',
    expected: 'native',
    run: () => decodeKind({ role: 'assistant', content: null, tool_calls: [nativeCall(PROVIDER_CALL_ID)] }),
  },
  {
    name: 'legacy',
    expected: 'legacy',
    run: () => decodeKind({ role: 'assistant', content: JSON.stringify({ kind: 'final_answer', text: 'done' }) }),
  },
  {
    name: 'malformed/unparseable-arguments',
    expected: 'rejected',
    run: () => decodeKind({ role: 'assistant', content: null, tool_calls: [nativeCall(PROVIDER_CALL_ID, '{bad')] }),
  },
  {
    name: 'malformed/empty-provider-id',
    expected: 'rejected',
    run: () => decodeKind({ role: 'assistant', content: null, tool_calls: [nativeCall('')] }),
  },
  {
    name: 'malformed/tool_calls-not-array',
    expected: 'rejected',
    run: () => decodeKind({ role: 'assistant', content: null, tool_calls: 'x' }),
  },
  { name: 'continuation', expected: 'replayed_unchanged', run: continuationObserved },
];

/** Executes the probe against the real decoder and serializer. Never throws. */
export function runProviderTranscript106Probe(): ProbeResult {
  const cases: ProbeCaseResult[] = PROBE_CASES.map((c) => {
    let observed: string;
    try {
      observed = c.run();
    } catch (err) {
      observed = `threw: ${err instanceof Error ? err.message : String(err)}`;
    }
    return { name: c.name, expected: c.expected, observed, ok: observed === c.expected };
  });
  return summarizeProbe(cases);
}

/** Zero executed cases is could_not_run, never pass. */
export function summarizeProbe(cases: ProbeCaseResult[]): ProbeResult {
  if (cases.length === 0) return { outcome: 'could_not_run', cases };
  return { outcome: cases.every((c) => c.ok) ? 'pass' : 'fail', cases };
}

/** Deterministic, non-empty description string stating the probe outcome. */
export function describeProviderTranscript106(probe: ProbeResult): string {
  const base =
    'Provider transcript seam: decodes assistant envelopes as native | legacy | rejected and replays the ' +
    'assistant tool-call turn unchanged with the tool result keyed to the provider call id.';
  if (probe.outcome === 'could_not_run') {
    return `${base} Probe: could_not_run (0 cases executed).`;
  }
  const passed = probe.cases.filter((c) => c.ok).length;
  const total = probe.cases.length;
  if (probe.outcome === 'pass') {
    return `${base} Probe: pass (${passed}/${total} cases: ${probe.cases.map((c) => c.name).join(', ')}).`;
  }
  const failed = probe.cases
    .filter((c) => !c.ok)
    .map((c) => `${c.name} expected=${c.expected} observed=${c.observed}`)
    .join('; ');
  return `${base} Probe: fail (${passed}/${total} cases passed; ${failed}).`;
}

export interface CapabilitySpecLike {
  capabilities: { capabilities: ReadonlyArray<Record<string, unknown>> };
}

/**
 * Path-scoped write of capabilities.capabilities[id].description.
 * Rejects anything that is not a non-empty string (e.g. `{}`), and returns a
 * new spec in which every other entry and every other subfield of the target
 * entry is the same reference as before. The input is not mutated.
 */
export function applyCapabilityDescription<T extends CapabilitySpecLike>(
  spec: T,
  id: string,
  description: unknown,
): T {
  if (typeof description !== 'string') {
    const got = Array.isArray(description) ? 'array' : description === null ? 'null' : typeof description;
    throw new TypeError(`description_not_string: ${id}.description must be a string, got ${got}`);
  }
  if (description.trim().length === 0) {
    throw new TypeError(`description_empty: ${id}.description must be non-empty`);
  }
  const list = spec?.capabilities?.capabilities;
  if (!Array.isArray(list)) {
    throw new TypeError('spec_invalid: capabilities.capabilities must be an array');
  }
  const matches = list.filter((entry) => entry !== null && typeof entry === 'object' && entry.id === id);
  if (matches.length === 0) throw new Error(`capability_not_found: ${id}`);
  if (matches.length > 1) throw new Error(`capability_id_duplicate: ${id}`);
  const next = list.map((entry) => (entry === matches[0] ? { ...entry, description } : entry));
  return { ...spec, capabilities: { ...spec.capabilities, capabilities: next } } as T;
}

/** Runs the probe and binds its result into the capability's description. */
export function bindProviderTranscript106Description<T extends CapabilitySpecLike>(
  spec: T,
  probe: ProbeResult = runProviderTranscript106Probe(),
): T {
  return applyCapabilityDescription(spec, PROVIDER_TRANSCRIPT_106_ID, describeProviderTranscript106(probe));
}
