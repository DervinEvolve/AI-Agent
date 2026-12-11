import { describe, it, expect } from 'vitest';
import {
  PROVIDER_TRANSCRIPT_106_ID,
  applyCapabilityDescription,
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

describe('cap_provider_transcript_106 path-scoped description write', () => {
  it('replaces only .description of the target entry and leaves the input unmutated', () => {
    const { spec, sibling, target, decoderKindContract } = makeSpec();
    const snapshot = JSON.stringify(spec);

    const next: any = applyCapabilityDescription(spec as any, PROVIDER_TRANSCRIPT_106_ID, 'new description');

    // input untouched
    expect(JSON.stringify(spec)).toBe(snapshot);
    expect(target.description).toBe('old description');

    // output: only the description differs
    const expected = JSON.parse(snapshot);
    expected.capabilities.capabilities[1].description = 'new description';
    expect(next).toEqual(expected);

    // untouched parts keep reference identity
    const entries = next.capabilities.capabilities;
    expect(entries[0]).toBe(sibling);
    expect(entries[1].decoder_kind_contract).toBe(decoderKindContract);
    expect(entries[1].status).toBe('declared');
  });

  it('refuses the proposed value {} and an empty string, leaving the spec unchanged', () => {
    const { spec } = makeSpec();
    const snapshot = JSON.stringify(spec);
    expect(() => applyCapabilityDescription(spec as any, PROVIDER_TRANSCRIPT_106_ID, {} as any)).toThrow();
    expect(() => applyCapabilityDescription(spec as any, PROVIDER_TRANSCRIPT_106_ID, '')).toThrow();
    expect(JSON.stringify(spec)).toBe(snapshot);
  });

  it('summarizeProbe derives the outcome from the case results', () => {
    const ok = { name: 'a', expected: 'native', observed: 'native', ok: true };
    const bad = { name: 'b', expected: 'legacy', observed: 'rejected', ok: false };
    expect(summarizeProbe([ok, { ...ok, name: 'c' }]).outcome).toBe('pass');
    expect(summarizeProbe([ok, bad]).outcome).toBe('fail');
    expect(summarizeProbe([]).outcome).toBe('could_not_run');
  });

  it('description is a deterministic non-empty string that differs by outcome', () => {
    const ok = { name: 'a', expected: 'native', observed: 'native', ok: true };
    const bad = { name: 'b', expected: 'legacy', observed: 'rejected', ok: false };
    const passText = describeProviderTranscript106(summarizeProbe([ok]));
    const failText = describeProviderTranscript106(summarizeProbe([ok, bad]));
    expect(typeof passText).toBe('string');
    expect(passText.trim().length).toBeGreaterThan(0);
    expect(failText).not.toBe(passText);
    expect(describeProviderTranscript106(summarizeProbe([ok]))).toBe(passText);
  });

  it('the real probe is repeatable and its outcome agrees with its cases', () => {
    const first = runProviderTranscript106Probe();
    const second = runProviderTranscript106Probe();
    expect(second).toEqual(first);
    expect(first.cases.length).toBeGreaterThan(0);
    expect(first.outcome === 'pass').toBe(first.cases.every((c) => c.ok));
    expect(describeProviderTranscript106(second)).toBe(describeProviderTranscript106(first));

    // the executed probe's description can be written through the scoped path
    const { spec } = makeSpec();
    const text = describeProviderTranscript106(first);
    const next: any = applyCapabilityDescription(spec as any, PROVIDER_TRANSCRIPT_106_ID, text);
    expect(next.capabilities.capabilities[1].description).toBe(text);
  });
});
