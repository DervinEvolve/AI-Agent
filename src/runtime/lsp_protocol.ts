import { createHash } from 'node:crypto';

export const LSP_MAX_FRAME_BYTES = 4 * 1024 * 1024;
export const LSP_MAX_TRAFFIC_BYTES = 16 * 1024 * 1024;
const MAX_HEADER_BYTES = 8192;

/** Incremental, fail-closed LSP framing. Retained storage is bounded independently of chunk size. */
export class LspFrameDecoder {
  private header = Buffer.alloc(MAX_HEADER_BYTES);
  private headerLength = 0;
  private body: Buffer | undefined;
  private bodyLength = 0;
  private traffic = 0;
  private failed = false;

  constructor(private readonly receive: (message: unknown) => void) {}

  push(chunk: Uint8Array): void {
    if (this.failed) throw new Error('lsp_decoder_failed');
    try {
      this.traffic += chunk.byteLength;
      if (this.traffic > LSP_MAX_TRAFFIC_BYTES) throw new Error('lsp_traffic_limit');
      let offset = 0;
      while (offset < chunk.byteLength) {
        if (this.body === undefined) {
          if (this.headerLength === MAX_HEADER_BYTES) throw new Error('lsp_header_limit');
          this.header[this.headerLength++] = chunk[offset++]!;
          if (this.headerLength < 4 || this.header.readUInt32BE(this.headerLength - 4) !== 0x0d0a0d0a) continue;
          const raw = this.header.subarray(0, this.headerLength - 4);
          if (raw.some(byte => byte > 127 || (byte < 32 && byte !== 13 && byte !== 10))) {
            throw new Error('lsp_invalid_header');
          }
          let length: number | undefined;
          for (const line of raw.toString('ascii').split('\r\n')) {
            const match = /^([A-Za-z-]+):[ \t]*(.*)$/.exec(line);
            if (!match) throw new Error('lsp_invalid_header');
            if (match[1]!.toLowerCase() === 'content-length') {
              if (length !== undefined || !/^[0-9]+$/.test(match[2]!)) throw new Error('lsp_invalid_length');
              length = Number(match[2]);
            }
          }
          if (length === undefined || !Number.isSafeInteger(length) || length < 1 || length > LSP_MAX_FRAME_BYTES) {
            throw new Error('lsp_frame_limit');
          }
          this.body = Buffer.alloc(length);
          this.bodyLength = 0;
          this.headerLength = 0;
        } else {
          const count = Math.min(this.body.length - this.bodyLength, chunk.byteLength - offset);
          this.body.set(chunk.subarray(offset, offset + count), this.bodyLength);
          offset += count;
          this.bodyLength += count;
          if (this.bodyLength === this.body.length) {
            const text = new TextDecoder('utf-8', { fatal: true }).decode(this.body);
            this.body = undefined;
            this.bodyLength = 0;
            const message: unknown = JSON.parse(text);
            this.receive(message);
          }
        }
      }
    } catch (error) {
      this.failed = true;
      this.body = undefined;
      throw error;
    }
  }

  finish(): void {
    if (this.failed || this.headerLength !== 0 || this.body !== undefined) throw new Error('lsp_incomplete_stream');
  }
}

export function encodeLspFrame(message: unknown): Buffer {
  const json = JSON.stringify(message);
  if (json === undefined) throw new Error('lsp_invalid_message');
  const length = Buffer.byteLength(json, 'utf8');
  if (length > LSP_MAX_FRAME_BYTES) throw new Error('lsp_frame_limit');
  return Buffer.concat([Buffer.from(`Content-Length: ${length}\r\n\r\n`), Buffer.from(json)]);
}

export function isLspObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export interface LspPosition { line: number; character: number }

/** Pure validation only: filesystem authorization and symlink checks must precede launch separately. */
export function validateLspDocument(path: string, bytes: Uint8Array, position?: LspPosition): {
  text: string; languageId: 'typescript' | 'typescriptreact' | 'python'; sha256: string;
} {
  if (!path || path.startsWith('/') || /[\\:\u0000-\u001f\u007f]/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('lsp_invalid_path');
  }
  const languageId = path.endsWith('.tsx') ? 'typescriptreact' : path.endsWith('.ts') ? 'typescript' : path.endsWith('.py') ? 'python' : undefined;
  if (!languageId) throw new Error('lsp_unsupported_extension');
  if (bytes.byteLength > 1024 * 1024) throw new Error('lsp_source_limit');
  // Preserve a BOM rather than silently changing the opened document.
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  if (position !== undefined) {
    const { line, character } = position;
    if (!Number.isSafeInteger(line) || !Number.isSafeInteger(character) || line < 0 || character < 0) throw new Error('lsp_invalid_position');
    const lines = text.split(/\r\n|\r|\n/);
    const sourceLine = lines[line];
    if (sourceLine === undefined || character > sourceLine.length) throw new Error('lsp_invalid_position');
    const before = sourceLine.charCodeAt(character - 1);
    const after = sourceLine.charCodeAt(character);
    if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) throw new Error('lsp_split_surrogate');
  }
  return { text, languageId, sha256: createHash('sha256').update(bytes).digest('hex') };
}

export interface PushDiagnosticObservation {
  analysis_state: 'not_received' | 'received';
  received: boolean;
  completeness: 'unproven';
  items?: unknown[];
  omitted_count: number | null;
  truncated: boolean;
}

/** Stores replacement snapshots, not merged publications. Caller collects until its fixed deadline. */
export class PushDiagnosticCollector {
  private opened = false;
  private notifications = 0;
  private observation: PushDiagnosticObservation = {
    analysis_state: 'not_received', received: false, completeness: 'unproven', omitted_count: null, truncated: false,
  };

  constructor(private readonly uri: string, private readonly version: number) {}

  didOpen(): void { this.opened = true; }

  accept(message: unknown): void {
    if (++this.notifications > 4096) throw new Error('lsp_notification_limit');
    if (!this.opened || !isLspObject(message) || message.method !== 'textDocument/publishDiagnostics') return;
    const params = message.params;
    if (!isLspObject(params) || params.uri !== this.uri) return;
    if (params.version !== undefined && params.version !== this.version) return;
    if (!Array.isArray(params.diagnostics)) throw new Error('lsp_invalid_diagnostics');
    const items: unknown[] = [];
    let bytes = 0;
    for (const diagnostic of params.diagnostics) {
      if (items.length >= 100) break;
      const encoded = JSON.stringify(diagnostic);
      if (encoded === undefined) throw new Error('lsp_invalid_diagnostics');
      const size = Buffer.byteLength(encoded) + 1;
      if (bytes + size > 48 * 1024) break;
      bytes += size;
      // Own the retained snapshot; callers cannot mutate protocol input afterward.
      const copy: unknown = JSON.parse(encoded);
      items.push(copy);
    }
    const omitted = params.diagnostics.length - items.length;
    this.observation = {
      analysis_state: 'received', received: true, completeness: 'unproven', items,
      omitted_count: omitted, truncated: omitted > 0,
    };
  }

  snapshot(): PushDiagnosticObservation {
    return { ...this.observation, ...(this.observation.items === undefined ? {} : { items: structuredClone(this.observation.items) }) };
  }
}
