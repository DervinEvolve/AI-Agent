import { describe, expect, it } from 'vitest';
import { encodeLspFrame, LspFrameDecoder, LSP_MAX_TRAFFIC_BYTES } from '../lsp_protocol.js';

describe('LSP framing rejects ambiguous input without resynchronizing', () => {
  it.each([
    ['missing length', 'Content-Type: application/json\r\n\r\n'],
    ['zero length', 'Content-Length: 0\r\n\r\n'],
    ['signed length', 'Content-Length: +2\r\n\r\n'],
    ['fractional length', 'Content-Length: 2.0\r\n\r\n'],
    ['case-insensitive duplicate', 'Content-Length: 2\r\ncOnTeNt-LeNgTh: 2\r\n\r\n'],
    ['non-ASCII header', 'Content-Length: 2\r\nX-Name: é\r\n\r\n'],
    ['embedded control byte', 'Content-Length: 2\r\nX-Name: a\u0000b\r\n\r\n'],
  ])('rejects %s and never delivers a trailing valid frame', (_name, header) => {
    const received: unknown[] = [];
    const decoder = new LspFrameDecoder(message => received.push(message));
    const validFrame = encodeLspFrame({ jsonrpc: '2.0', id: 7, result: [] });
    const input = Buffer.concat([Buffer.from(header), Buffer.from('{}'), validFrame]);

    expect(() => decoder.push(input)).toThrow();
    expect(received).toEqual([]);
    // A failed stream must not be reusable to accept a later response.
    expect(() => decoder.push(validFrame)).toThrow();
    expect(received).toEqual([]);
  });

  it('accepts case-insensitive length with an additional declarative header', () => {
    const received: unknown[] = [];
    const decoder = new LspFrameDecoder(message => received.push(message));
    const message = { jsonrpc: '2.0', id: 3, result: '😀é' };
    const body = Buffer.from(JSON.stringify(message));
    const header = Buffer.from(`cOnTeNt-LeNgTh: ${body.byteLength}\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8\r\n\r\n`);

    decoder.push(header.subarray(0, header.length - 1));
    expect(received).toEqual([]);
    decoder.push(Buffer.concat([header.subarray(header.length - 1), body]));
    decoder.finish();
    expect(received).toEqual([message]);
  });

  it('rejects an oversized incoming chunk before delivering even its valid prefix', () => {
    const received: unknown[] = [];
    const decoder = new LspFrameDecoder(message => received.push(message));
    const chunk = Buffer.alloc(LSP_MAX_TRAFFIC_BYTES + 1);
    encodeLspFrame({ id: 1, result: null }).copy(chunk);

    expect(() => decoder.push(chunk)).toThrow();
    expect(received).toEqual([]);
    expect(() => decoder.push(encodeLspFrame({ id: 2 }))).toThrow();
    expect(received).toEqual([]);
  });
});
