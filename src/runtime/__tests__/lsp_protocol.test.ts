import { describe, expect, it } from 'vitest';
import { encodeLspFrame, LspFrameDecoder, PushDiagnosticCollector, validateLspDocument } from '../lsp_protocol.js';

describe('bounded LSP protocol primitives', () => {
  it('decodes fragmented UTF-8 frames and coalesced frames', () => {
    const messages: unknown[] = [];
    const decoder = new LspFrameDecoder(message => messages.push(message));
    const first = encodeLspFrame({ text: '😀é' });
    for (const byte of first) decoder.push(Buffer.from([byte]));
    decoder.push(Buffer.concat([encodeLspFrame({ id: 2 }), encodeLspFrame({ id: 3 })]));
    decoder.finish();
    expect(messages).toEqual([{ text: '😀é' }, { id: 2 }, { id: 3 }]);
  });

  it('rejects oversized and duplicate lengths before allocating bodies', () => {
    for (const header of ['Content-Length: 4194305\r\n\r\n', 'Content-Length: 2\r\nContent-Length: 2\r\n\r\n']) {
      const decoder = new LspFrameDecoder(() => {});
      expect(() => decoder.push(Buffer.from(header))).toThrow();
      expect(() => decoder.push(Buffer.from('{}'))).toThrow('lsp_decoder_failed');
    }
  });

  it('bounds headers and rejects truncated streams and invalid UTF-8', () => {
    expect(() => new LspFrameDecoder(() => {}).push(Buffer.alloc(8193, 65))).toThrow('lsp_header_limit');
    const partial = new LspFrameDecoder(() => {});
    partial.push(Buffer.from('Content-Length: 2\r\n\r\n{'));
    expect(() => partial.finish()).toThrow('lsp_incomplete_stream');
    expect(() => new LspFrameDecoder(() => {}).push(Buffer.concat([Buffer.from('Content-Length: 1\r\n\r\n'), Buffer.from([255])]))).toThrow();
  });

  it('validates UTF-16 positions against exact source lines', () => {
    const bytes = Buffer.from('a😀b\r\n');
    expect(validateLspDocument('src/a.ts', bytes, { line: 0, character: 3 }).text).toBe('a😀b\r\n');
    expect(() => validateLspDocument('a.py', bytes, { line: 0, character: 2 })).toThrow('lsp_split_surrogate');
    expect(() => validateLspDocument('a.py', bytes, { line: 0, character: 5 })).toThrow('lsp_invalid_position');
    expect(validateLspDocument('a.py', bytes, { line: 1, character: 0 }).sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('rejects lexical escapes, unsupported extensions and invalid source encoding', () => {
    for (const path of ['/a.ts', '../a.ts', 'a/../b.ts', 'C:\\a.ts', 'a//b.ts', 'a.js']) {
      expect(() => validateLspDocument(path, Buffer.from(''))).toThrow();
    }
    expect(() => validateLspDocument('a.ts', Buffer.from([255]))).toThrow();
  });

  it('distinguishes silence from empty publications and retains replacement snapshots', () => {
    const collector = new PushDiagnosticCollector('file:///projection/a.ts', 1);
    const publication = (diagnostics: unknown[], version = 1) => ({ method: 'textDocument/publishDiagnostics', params: { uri: 'file:///projection/a.ts', version, diagnostics } });
    collector.accept(publication([]));
    expect(collector.snapshot().items).toBeUndefined();
    collector.didOpen();
    collector.accept(publication([{ message: 'error' }]));
    collector.accept(publication([], 0));
    expect(collector.snapshot().items).toHaveLength(1);
    collector.accept(publication([]));
    expect(collector.snapshot()).toEqual({ analysis_state: 'received', received: true, completeness: 'unproven', items: [], omitted_count: 0, truncated: false });
  });

  it('bounds snapshots and notification floods', () => {
    const collector = new PushDiagnosticCollector('file:///a.py', 1);
    collector.didOpen();
    collector.accept({ method: 'textDocument/publishDiagnostics', params: { uri: 'file:///a.py', diagnostics: Array.from({ length: 101 }, () => ({ message: 'x' })) } });
    expect(collector.snapshot().items).toHaveLength(100);
    expect(collector.snapshot().omitted_count).toBe(1);
    for (let i = 0; i < 4095; i++) collector.accept({});
    expect(() => collector.accept({})).toThrow('lsp_notification_limit');
  });
});
