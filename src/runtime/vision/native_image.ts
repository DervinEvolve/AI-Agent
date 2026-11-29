import { createHash } from 'node:crypto';

export type NativeImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp';
export type NativeImageDetail = 'auto' | 'low' | 'high';

export interface NativeImageInputConfig {
  enabled: boolean;
  maxImagesPerRequest?: number;
  maxImagesPerRun?: number;
  maxImageBytes?: number;
  maxTotalImageBytesPerRequest?: number;
  maxTransmittedImageBytesPerRun?: number;
  maxWidth?: number;
  maxHeight?: number;
  maxPixels?: number;
  allowedMimeTypes?: readonly NativeImageMimeType[];
  defaultDetail?: NativeImageDetail;
  requireDisclosureAuth?: boolean;
}

export interface FrozenNativeImageInputConfig {
  readonly enabled: boolean;
  readonly maxImagesPerRequest: number;
  readonly maxImagesPerRun: number;
  readonly maxImageBytes: number;
  readonly maxTotalImageBytesPerRequest: number;
  readonly maxTransmittedImageBytesPerRun: number;
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly maxPixels: number;
  readonly allowedMimeTypes: readonly NativeImageMimeType[];
  readonly defaultDetail: NativeImageDetail;
  readonly requireDisclosureAuth: true;
}

export const NATIVE_IMAGE_DEFAULTS = {
  maxImagesPerRequest: 4,
  maxImagesPerRun: 8,
  maxImageBytes: 5_242_880,
  maxTotalImageBytesPerRequest: 10_485_760,
  maxTransmittedImageBytesPerRun: 52_428_800,
  maxWidth: 2048,
  maxHeight: 2048,
  maxPixels: 4_194_304,
  allowedMimeTypes: ['image/png', 'image/jpeg', 'image/webp'] as readonly NativeImageMimeType[],
  defaultDetail: 'auto' as NativeImageDetail,
  requireDisclosureAuth: true as const,
} as const;

export const NATIVE_IMAGE_HARD_MAXIMA = {
  maxImagesPerRequest: 16,
  maxImagesPerRun: 32,
  maxImageBytes: 10_485_760,
  maxTotalImageBytesPerRequest: 20_971_520,
  maxTransmittedImageBytesPerRun: 104_857_600,
  maxWidth: 4096,
  maxHeight: 4096,
  maxPixels: 16_777_216,
} as const;

export interface NativeImagePart {
  principal: string;
  image_id: string;
  sha256: string;
  mime_type: NativeImageMimeType;
  width: number;
  height: number;
  byte_size: number;
  detail: NativeImageDetail;
  bytes: Uint8Array;
}

export interface ImageExposureRecord {
  image_id: string;
  sha256: string;
  request_digest: string;
  provider_destination: string;
  detail: NativeImageDetail;
  byte_size: number;
  principal: string;
  timestamp_ms: number;
}

export interface ImageDisclosureAuthRequest {
  purpose: 'native_image_input';
  sha256: string;
  image_id: string;
  provider_destination: string;
  detail: NativeImageDetail;
  principal: string;
  byte_size: number;
}

export interface ImageDisclosureAuthorizer {
  authorize(request: ImageDisclosureAuthRequest): Promise<boolean> | boolean;
}

export interface OpenAIImageUrlPart {
  type: 'image_url';
  image_url: {
    url: string;
    detail: NativeImageDetail;
  };
}

export interface ImageHeaderValidationSuccess {
  ok: true;
  mime_type: NativeImageMimeType;
  width: number;
  height: number;
  pixels: number;
}

export interface ImageHeaderValidationFailure {
  ok: false;
  reason: 'image_invalid';
  detail: string;
}

export type ImageHeaderValidationResult =
  | ImageHeaderValidationSuccess
  | ImageHeaderValidationFailure;

export interface NativeImageCitation {
  shape: 'native_image';
  image_id: string;
  sha256: string;
  request_digest: string;
}

export type IncompatibleCoMount =
  | 'durable_runs'
  | 'sessions'
  | 'composed_runtime'
  | 'model_router'
  | 'credential_proxy';

export interface NativeImageStartupContext {
  supportsImageInput?: boolean;
  hasNativeImageEvidenceShape?: boolean;
  incompatibleCoMounts?: readonly IncompatibleCoMount[];
}

function assertPositiveIntAtMost(name: string, val: number, max: number): number {
  if (!Number.isInteger(val) || val <= 0 || val > max) {
    throw new Error(`native_image_config_invalid:${name}_must_be_1_to_${max}`);
  }
  return val;
}

export function freezeNativeImageConfig(
  config: NativeImageInputConfig | undefined,
  startup?: NativeImageStartupContext,
): FrozenNativeImageInputConfig {
  const enabled = config?.enabled === true;
  if (config?.requireDisclosureAuth === false) {
    throw new Error('native_image_startup_error:requireDisclosureAuth_cannot_be_false');
  }

  const allowed = config?.allowedMimeTypes
    ? [...config.allowedMimeTypes]
    : [...NATIVE_IMAGE_DEFAULTS.allowedMimeTypes];
  for (const m of allowed) {
    if (m !== 'image/png' && m !== 'image/jpeg' && m !== 'image/webp') {
      throw new Error(`native_image_config_invalid:unsupported_mime_${String(m)}`);
    }
  }

  const defaultDetail: NativeImageDetail = config?.defaultDetail ?? NATIVE_IMAGE_DEFAULTS.defaultDetail;
  if (defaultDetail !== 'auto' && defaultDetail !== 'low' && defaultDetail !== 'high') {
    throw new Error('native_image_config_invalid:defaultDetail');
  }

  const frozen: FrozenNativeImageInputConfig = Object.freeze({
    enabled,
    maxImagesPerRequest: assertPositiveIntAtMost(
      'maxImagesPerRequest',
      config?.maxImagesPerRequest ?? NATIVE_IMAGE_DEFAULTS.maxImagesPerRequest,
      NATIVE_IMAGE_HARD_MAXIMA.maxImagesPerRequest,
    ),
    maxImagesPerRun: assertPositiveIntAtMost(
      'maxImagesPerRun',
      config?.maxImagesPerRun ?? NATIVE_IMAGE_DEFAULTS.maxImagesPerRun,
      NATIVE_IMAGE_HARD_MAXIMA.maxImagesPerRun,
    ),
    maxImageBytes: assertPositiveIntAtMost(
      'maxImageBytes',
      config?.maxImageBytes ?? NATIVE_IMAGE_DEFAULTS.maxImageBytes,
      NATIVE_IMAGE_HARD_MAXIMA.maxImageBytes,
    ),
    maxTotalImageBytesPerRequest: assertPositiveIntAtMost(
      'maxTotalImageBytesPerRequest',
      config?.maxTotalImageBytesPerRequest ?? NATIVE_IMAGE_DEFAULTS.maxTotalImageBytesPerRequest,
      NATIVE_IMAGE_HARD_MAXIMA.maxTotalImageBytesPerRequest,
    ),
    maxTransmittedImageBytesPerRun: assertPositiveIntAtMost(
      'maxTransmittedImageBytesPerRun',
      config?.maxTransmittedImageBytesPerRun ?? NATIVE_IMAGE_DEFAULTS.maxTransmittedImageBytesPerRun,
      NATIVE_IMAGE_HARD_MAXIMA.maxTransmittedImageBytesPerRun,
    ),
    maxWidth: assertPositiveIntAtMost(
      'maxWidth',
      config?.maxWidth ?? NATIVE_IMAGE_DEFAULTS.maxWidth,
      NATIVE_IMAGE_HARD_MAXIMA.maxWidth,
    ),
    maxHeight: assertPositiveIntAtMost(
      'maxHeight',
      config?.maxHeight ?? NATIVE_IMAGE_DEFAULTS.maxHeight,
      NATIVE_IMAGE_HARD_MAXIMA.maxHeight,
    ),
    maxPixels: assertPositiveIntAtMost(
      'maxPixels',
      config?.maxPixels ?? NATIVE_IMAGE_DEFAULTS.maxPixels,
      NATIVE_IMAGE_HARD_MAXIMA.maxPixels,
    ),
    allowedMimeTypes: Object.freeze(allowed),
    defaultDetail,
    requireDisclosureAuth: true,
  });

  if (enabled && startup) {
    if (startup.supportsImageInput !== true) {
      throw new Error('native_image_startup_error:adapter_lacks_supportsImageInput');
    }
    if (startup.hasNativeImageEvidenceShape === false) {
      throw new Error('native_image_startup_error:evidence_validator_missing_native_image_shape');
    }
    if (startup.incompatibleCoMounts && startup.incompatibleCoMounts.length > 0) {
      throw new Error(
        `native_image_startup_error:incompatible_co_mounts:${startup.incompatibleCoMounts.join(',')}`,
      );
    }
  }

  return frozen;
}

/**
 * OpenAI tiled vision token estimator.
 * - low: flat 85 tokens
 * - high / auto (reserves high-detail estimate):
 *   1. Scale to fit within 2048x2048
 *   2. Scale shortest side to 768px (if > 768)
 *   3. 85 + 170 * ceil(w/512) * ceil(h/512)
 */
export function estimateImageTokens(
  width: number,
  height: number,
  detail: NativeImageDetail = 'auto',
): number {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error('estimateImageTokens: width and height must be positive numbers');
  }
  if (detail === 'low') {
    return 85;
  }

  let w = width;
  let h = height;

  if (w > 2048 || h > 2048) {
    const scale = Math.min(2048 / w, 2048 / h);
    w *= scale;
    h *= scale;
  }

  const shortest = Math.min(w, h);
  if (shortest > 768) {
    const scale = 768 / shortest;
    w *= scale;
    h *= scale;
  }

  const tiles = Math.ceil(w / 512) * Math.ceil(h / 512);
  return 85 + 170 * tiles;
}

function readUint16BE(buf: Uint8Array, offset: number): number {
  return (buf[offset] << 8) | buf[offset + 1];
}

function readUint32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] << 24) >>> 0) +
    (buf[offset + 1] << 16) +
    (buf[offset + 2] << 8) +
    buf[offset + 3]
  );
}

function readUint32LE(buf: Uint8Array, offset: number): number {
  return (
    buf[offset] +
    (buf[offset + 1] << 8) +
    (buf[offset + 2] << 16) +
    ((buf[offset + 3] << 24) >>> 0)
  );
}

function asciiAt(buf: Uint8Array, offset: number, len: number): string {
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += String.fromCharCode(buf[offset + i]);
  }
  return out;
}

function validatePngHeader(bytes: Uint8Array): ImageHeaderValidationResult {
  if (bytes.length < 33) {
    return { ok: false, reason: 'image_invalid', detail: 'png_too_short' };
  }
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i += 1) {
    if (bytes[i] !== sig[i]) {
      return { ok: false, reason: 'image_invalid', detail: 'png_bad_magic' };
    }
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let sawIhdr = false;
  const MAX_CHUNKS = 256;

  for (let chunkIdx = 0; chunkIdx < MAX_CHUNKS && offset + 12 <= bytes.length; chunkIdx += 1) {
    const length = readUint32BE(bytes, offset);
    const type = asciiAt(bytes, offset + 4, 4);
    const dataStart = offset + 8;
    const nextOffset = dataStart + length + 4;
    if (length > bytes.length || nextOffset > bytes.length) {
      return { ok: false, reason: 'image_invalid', detail: 'png_truncated_or_oversized_chunk' };
    }

    if (chunkIdx === 0) {
      if (type !== 'IHDR' || length < 13) {
        return { ok: false, reason: 'image_invalid', detail: 'png_missing_ihdr' };
      }
      width = readUint32BE(bytes, dataStart);
      height = readUint32BE(bytes, dataStart + 4);
      sawIhdr = true;
      if (width <= 0 || height <= 0) {
        return { ok: false, reason: 'image_invalid', detail: 'png_invalid_dimensions' };
      }
    } else if (type === 'acTL' || type === 'fcTL') {
      return { ok: false, reason: 'image_invalid', detail: 'png_animated_apng_rejected' };
    } else if (type === 'IDAT' || type === 'IEND') {
      break;
    }

    offset = nextOffset;
  }

  if (!sawIhdr) {
    return { ok: false, reason: 'image_invalid', detail: 'png_missing_ihdr' };
  }

  return {
    ok: true,
    mime_type: 'image/png',
    width,
    height,
    pixels: width * height,
  };
}

function validateWebpHeader(bytes: Uint8Array): ImageHeaderValidationResult {
  if (bytes.length < 20) {
    return { ok: false, reason: 'image_invalid', detail: 'webp_too_short' };
  }
  if (asciiAt(bytes, 0, 4) !== 'RIFF' || asciiAt(bytes, 8, 4) !== 'WEBP') {
    return { ok: false, reason: 'image_invalid', detail: 'webp_bad_magic' };
  }

  let offset = 12;
  let width = 0;
  let height = 0;
  let foundDims = false;
  const MAX_CHUNKS = 64;

  for (let i = 0; i < MAX_CHUNKS && offset + 8 <= bytes.length; i += 1) {
    const fourcc = asciiAt(bytes, offset, 4);
    const chunkSize = readUint32LE(bytes, offset + 4);
    const dataStart = offset + 8;
    const paddedSize = chunkSize + (chunkSize & 1);
    if (chunkSize > bytes.length || dataStart + chunkSize > bytes.length) {
      return { ok: false, reason: 'image_invalid', detail: 'webp_truncated_chunk' };
    }

    if (fourcc === 'ANIM' || fourcc === 'ANMF') {
      return { ok: false, reason: 'image_invalid', detail: 'webp_animated_rejected' };
    }

    if (fourcc === 'VP8X') {
      if (chunkSize < 10) {
        return { ok: false, reason: 'image_invalid', detail: 'webp_vp8x_too_short' };
      }
      const flags = bytes[dataStart];
      if ((flags & 0x02) !== 0) {
        return { ok: false, reason: 'image_invalid', detail: 'webp_vp8x_animation_rejected' };
      }
      width = 1 + (bytes[dataStart + 4] | (bytes[dataStart + 5] << 8) | (bytes[dataStart + 6] << 16));
      height = 1 + (bytes[dataStart + 7] | (bytes[dataStart + 8] << 8) | (bytes[dataStart + 9] << 16));
      foundDims = true;
    } else if (fourcc === 'VP8 ' && !foundDims) {
      if (chunkSize < 10) {
        return { ok: false, reason: 'image_invalid', detail: 'webp_vp8_too_short' };
      }
      if ((bytes[dataStart] & 0x01) !== 0) {
        return { ok: false, reason: 'image_invalid', detail: 'webp_vp8_not_keyframe' };
      }
      if (bytes[dataStart + 3] !== 0x9d || bytes[dataStart + 4] !== 0x01 || bytes[dataStart + 5] !== 0x2a) {
        return { ok: false, reason: 'image_invalid', detail: 'webp_vp8_bad_start_code' };
      }
      width = (bytes[dataStart + 6] | (bytes[dataStart + 7] << 8)) & 0x3fff;
      height = (bytes[dataStart + 8] | (bytes[dataStart + 9] << 8)) & 0x3fff;
      foundDims = true;
    } else if (fourcc === 'VP8L' && !foundDims) {
      if (chunkSize < 5 || bytes[dataStart] !== 0x2f) {
        return { ok: false, reason: 'image_invalid', detail: 'webp_vp8l_bad_header' };
      }
      const bits = readUint32LE(bytes, dataStart + 1);
      width = (bits & 0x3fff) + 1;
      height = ((bits >> 14) & 0x3fff) + 1;
      foundDims = true;
    }

    offset = dataStart + paddedSize;
  }

  if (!foundDims || width <= 0 || height <= 0) {
    return { ok: false, reason: 'image_invalid', detail: 'webp_missing_dimensions' };
  }

  return {
    ok: true,
    mime_type: 'image/webp',
    width,
    height,
    pixels: width * height,
  };
}

function validateJpegHeader(bytes: Uint8Array): ImageHeaderValidationResult {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return { ok: false, reason: 'image_invalid', detail: 'jpeg_bad_magic' };
  }

  let offset = 2;
  const MAX_MARKERS = 256;

  for (let i = 0; i < MAX_MARKERS && offset < bytes.length; i += 1) {
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.length) break;

    const marker = bytes[offset];
    offset += 1;

    // SOS (0xDA) or EOI (0xD9): stop before entropy-coded scan data.
    if (marker === 0xda || marker === 0xd9) {
      break;
    }
    // Standalone markers without length.
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }

    if (offset + 2 > bytes.length) {
      return { ok: false, reason: 'image_invalid', detail: 'jpeg_truncated_segment_length' };
    }
    const segLen = readUint16BE(bytes, offset);
    if (segLen < 2 || offset + segLen > bytes.length) {
      return { ok: false, reason: 'image_invalid', detail: 'jpeg_invalid_segment_length' };
    }

    // Reject APP2 MPF (Multi-Picture Format / multi-frame).
    if (marker === 0xe2 && segLen >= 6 && asciiAt(bytes, offset + 2, 4) === 'MPF0') {
      return { ok: false, reason: 'image_invalid', detail: 'jpeg_mpf_multiframe_rejected' };
    }

    // SOF0 (baseline) or SOF1 (extended) or SOF2 (progressive)
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (segLen < 7) {
        return { ok: false, reason: 'image_invalid', detail: 'jpeg_sof_too_short' };
      }
      const height = readUint16BE(bytes, offset + 3);
      const width = readUint16BE(bytes, offset + 5);
      if (width <= 0 || height <= 0) {
        return { ok: false, reason: 'image_invalid', detail: 'jpeg_invalid_dimensions' };
      }
      return {
        ok: true,
        mime_type: 'image/jpeg',
        width,
        height,
        pixels: width * height,
      };
    }

    offset += segLen;
  }

  return { ok: false, reason: 'image_invalid', detail: 'jpeg_missing_sof' };
}

export function validateImageHeader(
  bytes: Uint8Array,
  declaredMimeType: NativeImageMimeType,
  limits?: Pick<FrozenNativeImageInputConfig, 'maxWidth' | 'maxHeight' | 'maxPixels' | 'maxImageBytes' | 'allowedMimeTypes'>,
): ImageHeaderValidationResult {
  if (limits) {
    if (!limits.allowedMimeTypes.includes(declaredMimeType)) {
      return { ok: false, reason: 'image_invalid', detail: 'mime_not_allowed' };
    }
    if (bytes.byteLength > limits.maxImageBytes) {
      return { ok: false, reason: 'image_invalid', detail: 'image_bytes_exceeded' };
    }
  }

  let parsed: ImageHeaderValidationResult;
  if (declaredMimeType === 'image/png') {
    parsed = validatePngHeader(bytes);
  } else if (declaredMimeType === 'image/webp') {
    parsed = validateWebpHeader(bytes);
  } else if (declaredMimeType === 'image/jpeg') {
    parsed = validateJpegHeader(bytes);
  } else {
    return { ok: false, reason: 'image_invalid', detail: 'unsupported_mime' };
  }

  if (!parsed.ok) {
    return parsed;
  }

  if (limits) {
    if (parsed.width > limits.maxWidth || parsed.height > limits.maxHeight) {
      return { ok: false, reason: 'image_invalid', detail: 'dimensions_exceed_max' };
    }
    if (parsed.pixels > limits.maxPixels) {
      return { ok: false, reason: 'image_invalid', detail: 'pixels_exceed_max' };
    }
  }

  return parsed;
}

export function computeSha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function formatImageNotAttachedMarker(imageId: string): string {
  return `[image ${imageId} is no longer attached]`;
}

export type SerializeImagesResult =
  | {
      ok: true;
      parts: OpenAIImageUrlPart[];
      exposureRecords: ImageExposureRecord[];
      transmittedBytes: number;
    }
  | {
      ok: false;
      reason: 'image_budget_exceeded' | 'image_disclosure_denied' | 'image_invalid';
      detail: string;
    };

export class NativeImageSerializer {
  private readonly config: FrozenNativeImageInputConfig;
  private readonly authorizer?: ImageDisclosureAuthorizer;
  private readonly authGrantCache = new Map<string, boolean>();
  private readonly distinctImageIds = new Set<string>();
  private readonly exposureRecords: ImageExposureRecord[] = [];
  private transmittedBytes = 0;

  constructor(config: FrozenNativeImageInputConfig, authorizer?: ImageDisclosureAuthorizer) {
    this.config = config;
    this.authorizer = authorizer;
  }

  getExposureRecords(): readonly ImageExposureRecord[] {
    return this.exposureRecords;
  }

  getTransmittedBytes(): number {
    return this.transmittedBytes;
  }

  async serializeForRequest(
    images: readonly NativeImagePart[],
    providerDestination: string,
    requestDigest: string,
  ): Promise<SerializeImagesResult> {
    if (!this.config.enabled) {
      return { ok: true, parts: [], exposureRecords: [], transmittedBytes: 0 };
    }

    if (images.length > this.config.maxImagesPerRequest) {
      return {
        ok: false,
        reason: 'image_budget_exceeded',
        detail: 'maxImagesPerRequest_exceeded',
      };
    }

    let requestBytes = 0;
    const projectedDistinct = new Set(this.distinctImageIds);
    for (const img of images) {
      requestBytes += img.byte_size;
      projectedDistinct.add(img.image_id);
    }

    if (projectedDistinct.size > this.config.maxImagesPerRun) {
      return {
        ok: false,
        reason: 'image_budget_exceeded',
        detail: 'maxImagesPerRun_exceeded',
      };
    }

    if (requestBytes > this.config.maxTotalImageBytesPerRequest) {
      return {
        ok: false,
        reason: 'image_budget_exceeded',
        detail: 'maxTotalImageBytesPerRequest_exceeded',
      };
    }

    if (this.transmittedBytes + requestBytes > this.config.maxTransmittedImageBytesPerRun) {
      return {
        ok: false,
        reason: 'image_budget_exceeded',
        detail: 'maxTransmittedImageBytesPerRun_exceeded',
      };
    }

    if (!this.authorizer) {
      return {
        ok: false,
        reason: 'image_disclosure_denied',
        detail: 'missing_disclosure_authorizer',
      };
    }

    for (const img of images) {
      const cacheKey = `${img.sha256}::${providerDestination}::${img.detail}`;
      let granted = this.authGrantCache.get(cacheKey);
      if (granted === undefined) {
        granted = await this.authorizer.authorize({
          purpose: 'native_image_input',
          sha256: img.sha256,
          image_id: img.image_id,
          provider_destination: providerDestination,
          detail: img.detail,
          principal: img.principal,
          byte_size: img.byte_size,
        });
        this.authGrantCache.set(cacheKey, Boolean(granted));
      }
      if (!granted) {
        return {
          ok: false,
          reason: 'image_disclosure_denied',
          detail: `denied:${img.image_id}`,
        };
      }
    }

    const parts: OpenAIImageUrlPart[] = [];
    const newRecords: ImageExposureRecord[] = [];
    const now = Date.now();

    for (const img of images) {
      const b64 = Buffer.from(img.bytes).toString('base64');
      parts.push({
        type: 'image_url',
        image_url: {
          url: `data:${img.mime_type};base64,${b64}`,
          detail: img.detail,
        },
      });

      this.distinctImageIds.add(img.image_id);
      const rec: ImageExposureRecord = {
        image_id: img.image_id,
        sha256: img.sha256,
        request_digest: requestDigest,
        provider_destination: providerDestination,
        detail: img.detail,
        byte_size: img.byte_size,
        principal: img.principal,
        timestamp_ms: now,
      };
      this.exposureRecords.push(rec);
      newRecords.push(rec);
    }

    this.transmittedBytes += requestBytes;
    return {
      ok: true,
      parts,
      exposureRecords: newRecords,
      transmittedBytes: requestBytes,
    };
  }
}

export function validateNativeImageCitation(
  citation: NativeImageCitation,
  exposureRecords: readonly ImageExposureRecord[],
  options?: { claimSupportEnabled?: boolean },
): { valid: true } | { valid: false; reason: string } {
  if (options?.claimSupportEnabled) {
    return { valid: false, reason: 'support_shape_unavailable' };
  }
  const matched = exposureRecords.some(
    (r) =>
      r.image_id === citation.image_id &&
      r.sha256 === citation.sha256 &&
      r.request_digest === citation.request_digest,
  );
  if (!matched) {
    return { valid: false, reason: 'unmatched_native_image_exposure' };
  }
  return { valid: true };
}
