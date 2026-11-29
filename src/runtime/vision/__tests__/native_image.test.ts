import { describe, it, expect, afterEach } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  type NativeImageInputConfig,
  type NativeImagePart,
  type ImageExposureRecord,
  type ImageDisclosureAuthorizer,
  estimateImageTokens,
  validateImageHeader,
  freezeNativeImageConfig,
  computeSha256Hex,
  NativeImageSerializer,
  validateNativeImageCitation,
  formatImageNotAttachedMarker,
} from '../native_image';

function makeValidPng(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(33);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  // IHDR length = 13
  buf[8] = 0; buf[9] = 0; buf[10] = 0; buf[11] = 13;
  // 'IHDR'
  buf.set([0x49, 0x48, 0x44, 0x52], 12);
  // width
  buf[16] = (width >>> 24) & 0xff;
  buf[17] = (width >>> 16) & 0xff;
  buf[18] = (width >>> 8) & 0xff;
  buf[19] = width & 0xff;
  // height
  buf[20] = (height >>> 24) & 0xff;
  buf[21] = (height >>> 16) & 0xff;
  buf[22] = (height >>> 8) & 0xff;
  buf[23] = height & 0xff;
  buf[24] = 8; // bit depth
  buf[25] = 2; // color type
  return buf;
}

function makeApng(width: number, height: number): Uint8Array {
  const ihdr = makeValidPng(width, height);
  const acTL = new Uint8Array(20);
  acTL[3] = 8; // length = 8
  acTL.set([0x61, 0x63, 0x54, 0x4c], 4); // 'acTL'
  const combined = new Uint8Array(ihdr.length + acTL.length);
  combined.set(ihdr, 0);
  combined.set(acTL, ihdr.length);
  return combined;
}

function makeValidJpeg(width: number, height: number): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, // SOI
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, // APP0
    0xff, 0xc0, 0x00, 0x0b, 0x08, // SOF0
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x11, 0x00,
    0xff, 0xd9, // EOI
  ]);
}

describe('cap_native_image_input_87', () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop();
      if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  });

  it('minimal {enabled:false} config typechecks and freezes', () => {
    const minCfg: NativeImageInputConfig = { enabled: false };
    const frozen = freezeNativeImageConfig(minCfg);
    expect(frozen.enabled).toBe(false);
    expect(frozen.requireDisclosureAuth).toBe(true);
    expect(Object.isFrozen(frozen)).toBe(true);
  });

  it('startup rejects requireDisclosureAuth:false, text-only adapter, and incompatible co-mounts', () => {
    expect(() =>
      freezeNativeImageConfig({ enabled: true, requireDisclosureAuth: false }),
    ).toThrow(/requireDisclosureAuth/);

    expect(() =>
      freezeNativeImageConfig(
        { enabled: true },
        { supportsImageInput: false, hasNativeImageEvidenceShape: true },
      ),
    ).toThrow(/supportsImageInput/);

    expect(() =>
      freezeNativeImageConfig(
        { enabled: true },
        {
          supportsImageInput: true,
          hasNativeImageEvidenceShape: true,
          incompatibleCoMounts: ['durable_runs', 'credential_proxy'],
        },
      ),
    ).toThrow(/incompatible_co_mounts/);
  });

  it('estimates image tokens using OpenAI tiled vision profile', () => {
    expect(estimateImageTokens(1024, 1024, 'low')).toBe(85);
    expect(estimateImageTokens(1024, 1024, 'high')).toBe(85 + 170 * 4);
    expect(estimateImageTokens(1024, 1024, 'auto')).toBe(85 + 170 * 4);
    // 4096x2048 -> fits 2048x1024 -> shortest 768 => 1536x768 => ceil(3)*ceil(2)=6 tiles
    expect(estimateImageTokens(4096, 2048, 'high')).toBe(85 + 170 * 6);
  });

  it('validates PNG, JPEG headers and rejects MIME mismatch & APNG', () => {
    const png = makeValidPng(640, 480);
    const pngRes = validateImageHeader(png, 'image/png');
    expect(pngRes.ok).toBe(true);
    if (pngRes.ok) {
      expect(pngRes.width).toBe(640);
      expect(pngRes.height).toBe(480);
    }

    const mismatch = validateImageHeader(png, 'image/jpeg');
    expect(mismatch.ok).toBe(false);

    const apng = makeApng(640, 480);
    const apngRes = validateImageHeader(apng, 'image/png');
    expect(apngRes.ok).toBe(false);

    const jpg = makeValidJpeg(800, 600);
    const jpgRes = validateImageHeader(jpg, 'image/jpeg');
    expect(jpgRes.ok).toBe(true);
    if (jpgRes.ok) {
      expect(jpgRes.width).toBe(800);
      expect(jpgRes.height).toBe(600);
    }
  });

  it('serializes exact base64 data URI, caches disclosure auth, records exposure, and validates citation', async () => {
    const png = makeValidPng(100, 100);
    const sha = computeSha256Hex(png);
    const part: NativeImagePart = {
      principal: 'host',
      image_id: 'img_1',
      sha256: sha,
      mime_type: 'image/png',
      width: 100,
      height: 100,
      byte_size: png.byteLength,
      detail: 'auto',
      bytes: png,
    };

    let authCalls = 0;
    const authorizer: ImageDisclosureAuthorizer = {
      authorize: () => {
        authCalls += 1;
        return true;
      },
    };

    const cfg = freezeNativeImageConfig({ enabled: true });
    const serializer = new NativeImageSerializer(cfg, authorizer);

    const receivedBodies: string[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        receivedBodies.push(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'Saw image',
                  reasoning_details: [{ type: 'reasoning.text', text: 'checked' }],
                },
              },
            ],
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const port = (server.address() as AddressInfo).port;
    const endpoint = `http://127.0.0.1:${port}/v1/chat/completions`;

    const ser1 = await serializer.serializeForRequest([part], endpoint, 'req_digest_1');
    expect(ser1.ok).toBe(true);
    if (!ser1.ok) return;
    expect(ser1.parts[0].image_url.url).toBe(
      `data:image/png;base64,${Buffer.from(png).toString('base64')}`,
    );
    expect(authCalls).toBe(1);

    // Second request reuses cached grant
    const ser2 = await serializer.serializeForRequest([part], endpoint, 'req_digest_2');
    expect(ser2.ok).toBe(true);
    expect(authCalls).toBe(1);

    const records: readonly ImageExposureRecord[] = serializer.getExposureRecords();
    expect(records).toHaveLength(2);

    const validCite = validateNativeImageCitation(
      { shape: 'native_image', image_id: 'img_1', sha256: sha, request_digest: 'req_digest_1' },
      records,
    );
    expect(validCite.valid).toBe(true);

    const claimSupportCite = validateNativeImageCitation(
      { shape: 'native_image', image_id: 'img_1', sha256: sha, request_digest: 'req_digest_1' },
      records,
      { claimSupportEnabled: true },
    );
    expect(claimSupportCite.valid).toBe(false);
    if (!claimSupportCite.valid) {
      expect(claimSupportCite.reason).toBe('support_shape_unavailable');
    }

    expect(formatImageNotAttachedMarker('img_1')).toBe('[image img_1 is no longer attached]');
  });

  it('denies disclosure when authorizer is missing or returns false', async () => {
    const png = makeValidPng(10, 10);
    const part: NativeImagePart = {
      principal: 'host',
      image_id: 'img_denied',
      sha256: computeSha256Hex(png),
      mime_type: 'image/png',
      width: 10,
      height: 10,
      byte_size: png.byteLength,
      detail: 'low',
      bytes: png,
    };

    const cfg = freezeNativeImageConfig({ enabled: true });
    const noAuth = new NativeImageSerializer(cfg);
    const r1 = await noAuth.serializeForRequest([part], 'http://127.0.0.1/v1', 'd1');
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.reason).toBe('image_disclosure_denied');

    const denyAuth = new NativeImageSerializer(cfg, { authorize: () => false });
    const r2 = await denyAuth.serializeForRequest([part], 'http://127.0.0.1/v1', 'd2');
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.reason).toBe('image_disclosure_denied');
  });
});
