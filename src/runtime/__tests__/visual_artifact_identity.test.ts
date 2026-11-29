import { sameVisualBytes, visualArtifactPath, visualByteIdentity } from '../visual_artifact_identity';

describe('visual artifact byte identity primitives (not renderer integration)', () => {
  it('derives a fixed destination from the exact UTF-8 call id', () => {
    expect(visualArtifactPath('abc')).toBe('visuals/ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad.png');
    expect(visualArtifactPath('../../evil/💡')).toMatch(/^visuals\/[a-f0-9]{64}\.png$/);
    expect(visualArtifactPath('a')).not.toBe(visualArtifactPath('A'));
    expect(() => visualArtifactPath('')).toThrow(TypeError);
  });

  it('hashes only the supplied view and rejects post-generation mutation', () => {
    const bytes = new Uint8Array([0, 1, 2, 3]);
    const receipt = visualByteIdentity(bytes.subarray(1, 3));
    expect(receipt).toEqual(visualByteIdentity(new Uint8Array([1, 2])));
    expect(receipt.size).toBe(2);
    expect(sameVisualBytes(receipt, visualByteIdentity(bytes.subarray(1, 3)))).toBe(true);
    bytes[1] = 9;
    expect(sameVisualBytes(receipt, visualByteIdentity(bytes.subarray(1, 3)))).toBe(false);
  });

  it('requires valid matching digest and positive integral byte size', () => {
    const valid = visualByteIdentity(new Uint8Array([1]));
    expect(sameVisualBytes(valid, { ...valid, size: 2 })).toBe(false);
    for (const size of [0, -1, NaN, Infinity, 1.5]) {
      expect(sameVisualBytes({ ...valid, size }, { ...valid, size })).toBe(false);
    }
    expect(sameVisualBytes({ sha256: 'invented', size: 1 }, { sha256: 'invented', size: 1 })).toBe(false);
  });
});
