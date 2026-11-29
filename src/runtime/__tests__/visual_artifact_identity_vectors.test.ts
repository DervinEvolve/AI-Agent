import { sameVisualBytes, visualArtifactPath, visualByteIdentity } from '../visual_artifact_identity';

describe('visual byte association independent vectors', () => {
  it('hashes a bounded view against a known SHA-256 vector, excluding adjacent bytes', () => {
    const backing = new Uint8Array([255, 97, 98, 99, 0]);
    const identity = visualByteIdentity(backing.subarray(1, 4));
    expect(identity).toEqual({
      sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      size: 3,
    });
    expect(visualArtifactPath('abc')).toBe(`visuals/${identity.sha256}.png`);
    backing[0] = 0;
    backing[4] = 255;
    expect(sameVisualBytes(identity, visualByteIdentity(backing.subarray(1, 4)))).toBe(true);
    expect(sameVisualBytes(identity, visualByteIdentity(backing))).toBe(false);
  });

  it('computes the empty digest but never associates empty output as a deliverable', () => {
    const empty = visualByteIdentity(new Uint8Array(0));
    expect(empty).toEqual({
      sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      size: 0,
    });
    expect(sameVisualBytes(empty, empty)).toBe(false);
  });

  it('rejects noncanonical digests and unsafe sizes even when both receipts agree', () => {
    const valid = visualByteIdentity(new Uint8Array([97, 98, 99]));
    const invalid = [
      { ...valid, sha256: valid.sha256.toUpperCase() },
      { ...valid, sha256: `${valid.sha256}\n` },
      { ...valid, sha256: valid.sha256.slice(1) },
      { ...valid, size: Number.MAX_SAFE_INTEGER + 1 },
    ];
    for (const receipt of invalid) {
      expect(sameVisualBytes(receipt, receipt)).toBe(false);
      expect(sameVisualBytes(receipt, valid)).toBe(false);
      expect(sameVisualBytes(valid, receipt)).toBe(false);
    }
  });
});
