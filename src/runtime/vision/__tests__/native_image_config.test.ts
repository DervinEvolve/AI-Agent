import { describe, it, expect } from 'vitest';
import {
  type NativeImageInputConfig,
  NATIVE_IMAGE_DEFAULTS,
  NATIVE_IMAGE_HARD_MAXIMA,
  freezeNativeImageConfig,
} from '../native_image';

describe('freezeNativeImageConfig', () => {
  it('accepts minimal { enabled: false } and applies documented defaults', () => {
    const input: NativeImageInputConfig = { enabled: false };
    const frozen = freezeNativeImageConfig(input);

    expect(frozen.enabled).toBe(false);
    expect(frozen.maxImagesPerRequest).toBe(NATIVE_IMAGE_DEFAULTS.maxImagesPerRequest);
    expect(frozen.maxImagesPerRun).toBe(NATIVE_IMAGE_DEFAULTS.maxImagesPerRun);
    expect(frozen.maxImageBytes).toBe(NATIVE_IMAGE_DEFAULTS.maxImageBytes);
    expect(frozen.maxTotalImageBytesPerRequest).toBe(NATIVE_IMAGE_DEFAULTS.maxTotalImageBytesPerRequest);
    expect(frozen.maxTransmittedImageBytesPerRun).toBe(NATIVE_IMAGE_DEFAULTS.maxTransmittedImageBytesPerRun);
    expect(frozen.maxWidth).toBe(NATIVE_IMAGE_DEFAULTS.maxWidth);
    expect(frozen.maxHeight).toBe(NATIVE_IMAGE_DEFAULTS.maxHeight);
    expect(frozen.maxPixels).toBe(NATIVE_IMAGE_DEFAULTS.maxPixels);
    expect(frozen.defaultDetail).toBe(NATIVE_IMAGE_DEFAULTS.defaultDetail);
    expect(frozen.requireDisclosureAuth).toBe(true);
    expect(Object.isFrozen(frozen)).toBe(true);
  });

  it('rejects requireDisclosureAuth: false at startup', () => {
    expect(() =>
      freezeNativeImageConfig({
        enabled: true,
        requireDisclosureAuth: false,
      }),
    ).toThrow();
  });

  it('enforces hard maxima bounds', () => {
    expect(() =>
      freezeNativeImageConfig({
        enabled: true,
        maxImagesPerRequest: NATIVE_IMAGE_HARD_MAXIMA.maxImagesPerRequest + 1,
      }),
    ).toThrow();
  });
});
