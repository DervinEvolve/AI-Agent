import { describe, it, expect } from 'vitest';
import {
  PROVIDER_TRANSCRIPT_106_ID,
  applyCapabilityDescription,
  bindProviderTranscript106Description,
  describeProviderTranscript106,
  runProviderTranscript106Probe,
  summarizeProbe,
} from '../provider_transcript_106_description';

function makeSpec() {
  const decoderKindContract = { kinds: ['rejected', 'legacy', 'native'] };
  const sibling = { id: 'cap_other', description: 'other', extra: { n: 1 } };
  const target = {
    id: PROVIDER_TRANSCRIPT_106_ID,
    description: 'old description',
    decoder_kind_contract: decoderKindContract,
    status: 'declared',
  };
  const spec = { version: 3, capabilities: { note: 'keep', capabilities: [sibling, target] } };
  return { spec, sibling, target, decoderKindContract };
}

describe('cap_provider_transcript_106 description binding', () => {
  it('probe executes against the real decoder/serializer and reports per-case results', () => {
    const probe = runProviderTranscript106Probe();
    expect(probe.cases.length).toBeGreaterThan(0);
    const diag = probe.cases.map((c) => `${c.name}: expected=${c.expected} observed=${c.observed}`).join('\n');
    expect(probe.outcome, diag).toBe('pass');
  });

  it('zero executed cases is could_not_run, not pass', () => {
    const probe = summarizeProbe([]);
    expect(probe.outcome).toBe('could_not_run');
    expect(describeProviderTranscript106(probe)).toContain('Probe: could_not_run');
  });

  it('a failing case is named in the description', () => {
    const probe = summarizeProbe([
      { name: 'native', expected: 'native', observed: 'native', ok: true },
      { name: 'legacy', expected: 'legacy', observed: 'rejected', ok: false },
    ]);
    expect(probe.outcome).toBe('fail');
    const text = describeProviderTranscript106(probe);
    expect(text).toContain('Probe: fail (1/2 cases passed');
    expect(text).toContain('legacy expected=legacy observed=rejected');
  });

  it('rejects the proposed value {} and other non-string or empty values', () => {
    const { spec } = makeSpec();
    const before = structuredClone(spec);
    for (const bad of [{}, [], null, undefined, 1]) {
      expect(() => applyCapabilityDescription(spec, PROVIDER_TRANSCRIPT_106_ID, bad)).toThrow(
        'description_not_string',
      );
    }
    expect(() => applyCapabilityDescription(spec, PROVIDER_TRANSCRIPT_106_ID, '  ')).toThrow('description_empty');
    expect(spec).toEqual(before);
  });

  it('rejects unknown and duplicate capability ids', () => {
    const { spec, target } = makeSpec();
    expect(() => applyCapabilityDescription(spec, 'cap_missing', 'x')).toThrow('capability_not_found');
    const dup = { capabilities: { capabilities: [target, { ...target }] } };
    expect(() => applyCapabilityDescription(dup, PROVIDER_TRANSCRIPT_106_ID, 'x')).toThrow(
      'capability_id_duplicate',
    );
  });

  it('writes only .description; decoder_kind_contract and siblings are untouched', () => {
    const { spec, sibling, target, decoderKindContract } = makeSpec();
    const before = structuredClone(spec);
    const probe = runProviderTranscript106Probe();
    const next = bindProviderTranscript106Description(spec, probe);

    // input not mutated
    expect(spec).toEqual(before);

    const [nextSibling, nextTarget] = next.capabilities.capabilities;
    expect(nextSibling).toBe(sibling);
    expect(nextTarget).not.toBe(target);
    expect(nextTarget.decoder_kind_contract).toBe(decoderKindContract);
    expect(Object.keys(nextTarget)).toEqual(Object.keys(target));
    expect(nextTarget.status).toBe('declared');
    expect(next.version).toBe(3);
    expect(next.capabilities.note).toBe('keep');

    expect(typeof nextTarget.description).toBe('string');
    expect(nextTarget.description).toBe(describeProviderTranscript106(probe));
    expect(nextTarget.description).toContain(`Probe: ${probe.outcome}`);
  });
});
