import { TextDecoder, TextEncoder } from 'node:util';

export type JobOutputStreamName = 'stdout' | 'stderr';

export interface InteractiveProcessConfig {
  enabled: boolean;
  stdinMode?: 'none' | 'pipe';
  maxInputBytesPerWrite?: number;
  maxInputWritesPerJob?: number;
  maxOutputBufferBytesPerStream?: number;
  maxReadBytes?: number;
  outputWaitMs?: number;
  inputWriteTimeoutMs?: number;
}

export const INTERACTIVE_PROCESS_DEFAULTS = {
  stdinMode: 'none',
  maxInputBytesPerWrite: 4096,
  maxInputWritesPerJob: 16,
  maxOutputBufferBytesPerStream: 65536,
  maxReadBytes: 4096,
  outputWaitMs: 1000,
  inputWriteTimeoutMs: 5000,
} as const;

export const INTERACTIVE_PROCESS_HARD_LIMITS = {
  maxInputBytesPerWrite: 16384,
  maxInputWritesPerJob: 64,
  maxOutputBufferBytesPerStream: 262144,
  maxReadBytes: 16384,
  outputWaitMs: 5000,
  inputWriteTimeoutMs: 15000,
} as const;

export interface NormalizedInteractiveProcessConfig {
  enabled: boolean;
  stdinMode: 'none' | 'pipe';
  maxInputBytesPerWrite: number;
  maxInputWritesPerJob: number;
  maxOutputBufferBytesPerStream: number;
  maxReadBytes: number;
  outputWaitMs: number;
  inputWriteTimeoutMs: number;
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, Math.floor(value)));
}

export function normalizeInteractiveProcessConfig(
  config: InteractiveProcessConfig,
): NormalizedInteractiveProcessConfig {
  return {
    enabled: config.enabled,
    stdinMode: config.stdinMode ?? INTERACTIVE_PROCESS_DEFAULTS.stdinMode,
    maxInputBytesPerWrite: clampInt(
      config.maxInputBytesPerWrite ?? INTERACTIVE_PROCESS_DEFAULTS.maxInputBytesPerWrite,
      1,
      INTERACTIVE_PROCESS_HARD_LIMITS.maxInputBytesPerWrite,
    ),
    maxInputWritesPerJob: clampInt(
      config.maxInputWritesPerJob ?? INTERACTIVE_PROCESS_DEFAULTS.maxInputWritesPerJob,
      1,
      INTERACTIVE_PROCESS_HARD_LIMITS.maxInputWritesPerJob,
    ),
    maxOutputBufferBytesPerStream: clampInt(
      config.maxOutputBufferBytesPerStream ?? INTERACTIVE_PROCESS_DEFAULTS.maxOutputBufferBytesPerStream,
      1,
      INTERACTIVE_PROCESS_HARD_LIMITS.maxOutputBufferBytesPerStream,
    ),
    maxReadBytes: clampInt(
      config.maxReadBytes ?? INTERACTIVE_PROCESS_DEFAULTS.maxReadBytes,
      1,
      INTERACTIVE_PROCESS_HARD_LIMITS.maxReadBytes,
    ),
    outputWaitMs: clampInt(
      config.outputWaitMs ?? INTERACTIVE_PROCESS_DEFAULTS.outputWaitMs,
      1,
      INTERACTIVE_PROCESS_HARD_LIMITS.outputWaitMs,
    ),
    inputWriteTimeoutMs: clampInt(
      config.inputWriteTimeoutMs ?? INTERACTIVE_PROCESS_DEFAULTS.inputWriteTimeoutMs,
      1,
      INTERACTIVE_PROCESS_HARD_LIMITS.inputWriteTimeoutMs,
    ),
  };
}

export interface JobInputState {
  exists: boolean;
  interactive: boolean;
  stdinOpen: boolean;
  eofClosed: boolean;
  writesUsed: number;
  writeLimit: number;
}

export interface JobInputWriteOutcome {
  ok: boolean;
  bytesWritten: number;
  eofClosed: boolean;
}

export interface JobInputPort {
  getState(jobId: string): Promise<JobInputState>;
  write(jobId: string, input: Uint8Array, eof: boolean): Promise<JobInputWriteOutcome>;
}

export interface JobOutputBufferOptions {
  maxOutputBufferBytesPerStream?: number;
  outputWaitMs?: number;
}

export interface JobOutputStreamSlice {
  new_bytes: string;
  next_cursor: number;
  eof: boolean;
  dropped_bytes: number;
  clamped: boolean;
}

export interface JobOutputReadResult {
  ok: boolean;
  error?: string;
  stdout: JobOutputStreamSlice;
  stderr: JobOutputStreamSlice;
  wait_expired: boolean;
}

interface StreamBuffer {
  bytes: number[];
  headOffset: number;
  tailOffset: number;
  droppedBytes: number;
  eof: boolean;
  lastCursor: number | undefined;
}

interface JobBuffer {
  streams: Record<JobOutputStreamName, StreamBuffer>;
  version: number;
  outputAvailable: boolean;
}

function createStreamBuffer(): StreamBuffer {
  return {
    bytes: [],
    headOffset: 0,
    tailOffset: 0,
    droppedBytes: 0,
    eof: false,
    lastCursor: undefined,
  };
}

function isUtf8Continuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

function isValidUtf8At(bytes: number[], index: number, length: number): boolean {
  if (index + length > bytes.length) {
    return false;
  }

  const first = bytes[index];
  if (length === 2) {
    if (first < 0xc2 || first > 0xdf) {
      return false;
    }
  } else if (length === 3) {
    if (first < 0xe0 || first > 0xef) {
      return false;
    }
    const second = bytes[index + 1];
    if (first === 0xe0 && second < 0xa0) {
      return false;
    }
    if (first === 0xed && second > 0x9f) {
      return false;
    }
  } else if (length === 4) {
    if (first < 0xf0 || first > 0xf4) {
      return false;
    }
    const second = bytes[index + 1];
    if (first === 0xf0 && second < 0x90) {
      return false;
    }
    if (first === 0xf4 && second > 0x8f) {
      return false;
    }
  } else {
    return false;
  }

  for (let offset = 1; offset < length; offset += 1) {
    if (!isUtf8Continuation(bytes[index + offset])) {
      return false;
    }
  }

  return true;
}

function codePointLengthAt(bytes: number[], index: number): number {
  const byte = bytes[index];
  if (byte <= 0x7f) {
    return 1;
  }
  if (byte >= 0xc2 && byte <= 0xdf) {
    return 2;
  }
  if (byte >= 0xe0 && byte <= 0xef) {
    return 3;
  }
  if (byte >= 0xf0 && byte <= 0xf4) {
    return 4;
  }
  return 0;
}

function completeUtf8PrefixLength(bytes: number[]): number {
  let index = 0;
  while (index < bytes.length) {
    const byte = bytes[index];
    if (byte <= 0x7f) {
      index += 1;
      continue;
    }

    const length = codePointLengthAt(bytes, index);
    if (length === 0) {
      return index;
    }

    if (!isValidUtf8At(bytes, index, length)) {
      return index;
    }

    index += length;
  }
  return index;
}

function decodeUtf8(bytes: number[]): string {
  if (bytes.length === 0) {
    return '';
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes));
}

function isWellFormedUtf16(input: string): boolean {
  const maybeWellFormed = (input as string & { isWellFormed?: () => boolean }).isWellFormed;
  if (typeof maybeWellFormed === 'function') {
    return maybeWellFormed.call(input);
  }

  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (index + 1 >= input.length) {
        return false;
      }
      const next = input.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) {
        return false;
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }

  return true;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('input_write_timeout'));
    }, timeoutMs);

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export class JobOutputBuffer {
  private readonly maxBytesPerStream: number;
  private readonly outputWaitMs: number;
  private readonly jobs = new Map<string, JobBuffer>();
  private readonly waiters = new Map<string, Set<() => void>>();

  constructor(options: JobOutputBufferOptions = {}) {
    this.maxBytesPerStream = clampInt(
      options.maxOutputBufferBytesPerStream ?? INTERACTIVE_PROCESS_DEFAULTS.maxOutputBufferBytesPerStream,
      1,
      INTERACTIVE_PROCESS_HARD_LIMITS.maxOutputBufferBytesPerStream,
    );
    this.outputWaitMs = clampInt(
      options.outputWaitMs ?? INTERACTIVE_PROCESS_DEFAULTS.outputWaitMs,
      1,
      INTERACTIVE_PROCESS_HARD_LIMITS.outputWaitMs,
    );
  }

  registerJob(jobId: string): void {
    if (this.jobs.has(jobId)) {
      return;
    }
    this.jobs.set(jobId, {
      streams: {
        stdout: createStreamBuffer(),
        stderr: createStreamBuffer(),
      },
      version: 0,
      outputAvailable: true,
    });
  }

  unregisterJob(jobId: string): void {
    this.jobs.delete(jobId);
    this.waiters.delete(jobId);
  }

  hasJob(jobId: string): boolean {
    return this.jobs.has(jobId);
  }

  isOutputAvailable(jobId: string): boolean {
    return this.jobs.get(jobId)?.outputAvailable ?? false;
  }

  append(jobId: string, stream: JobOutputStreamName, bytes: Uint8Array): void {
    if (bytes.length === 0) {
      return;
    }

    const job = this.jobs.get(jobId);
    if (!job) {
      return;
    }

    const streamBuffer = job.streams[stream];
    for (const byte of bytes) {
      streamBuffer.bytes.push(byte);
    }
    streamBuffer.tailOffset += bytes.length;
    this.trimToLimit(streamBuffer);
    job.version += 1;
    this.notify(jobId);
  }

  markEof(jobId: string, stream: JobOutputStreamName): void {
    const job = this.jobs.get(jobId);
    if (!job) {
      return;
    }

    const streamBuffer = job.streams[stream];
    if (streamBuffer.eof) {
      return;
    }

    streamBuffer.eof = true;
    job.version += 1;
    this.notify(jobId);
  }

  async read(
    jobId: string,
    stdoutCursor?: number,
    stderrCursor?: number,
    maxBytes = INTERACTIVE_PROCESS_DEFAULTS.maxReadBytes,
  ): Promise<JobOutputReadResult> {
    const job = this.jobs.get(jobId);
    if (!job) {
      return this.emptyReadResult('job_not_found');
    }
    if (!job.outputAvailable) {
      return this.emptyReadResult('job_output_not_available');
    }

    const stdoutStart = stdoutCursor ?? job.streams.stdout.lastCursor ?? 0;
    const stderrStart = stderrCursor ?? job.streams.stderr.lastCursor ?? 0;

    const firstAttempt = this.tryRead(job, stdoutStart, stderrStart, maxBytes);
    if (!firstAttempt.ok) {
      return firstAttempt;
    }

    const firstHasNew =
      firstAttempt.stdout.new_bytes.length > 0 || firstAttempt.stderr.new_bytes.length > 0;
    const firstBothEof = firstAttempt.stdout.eof && firstAttempt.stderr.eof;
    if (firstHasNew || firstBothEof) {
      this.updateLastCursors(job, firstAttempt);
      return { ...firstAttempt, wait_expired: false };
    }

    const timedOut = await this.waitForNotify(jobId, this.outputWaitMs, job.version);
    const finalAttempt = this.tryRead(job, stdoutStart, stderrStart, maxBytes);
    if (!finalAttempt.ok) {
      return finalAttempt;
    }

    this.updateLastCursors(job, finalAttempt);
    const finalHasNew =
      finalAttempt.stdout.new_bytes.length > 0 || finalAttempt.stderr.new_bytes.length > 0;
    const finalBothEof = finalAttempt.stdout.eof && finalAttempt.stderr.eof;

    return {
      ...finalAttempt,
      wait_expired: timedOut && !finalHasNew && !finalBothEof,
    };
  }

  private trimToLimit(streamBuffer: StreamBuffer): void {
    if (streamBuffer.bytes.length <= this.maxBytesPerStream) {
      return;
    }

    let dropCount = streamBuffer.bytes.length - this.maxBytesPerStream;
    while (dropCount < streamBuffer.bytes.length && isUtf8Continuation(streamBuffer.bytes[dropCount])) {
      dropCount += 1;
    }

    if (dropCount <= 0) {
      return;
    }

    streamBuffer.bytes.splice(0, dropCount);
    streamBuffer.headOffset += dropCount;
    streamBuffer.droppedBytes += dropCount;
  }

  private tryRead(
    job: JobBuffer,
    stdoutStart: number,
    stderrStart: number,
    maxBytes: number,
  ): JobOutputReadResult {
    const stdout = this.buildSlice(job, 'stdout', stdoutStart, maxBytes);
    if (stdout.invalid) {
      return this.emptyReadResult('invalid_cursor');
    }

    const stderr = this.buildSlice(job, 'stderr', stderrStart, maxBytes);
    if (stderr.invalid) {
      return this.emptyReadResult('invalid_cursor');
    }

    return {
      ok: true,
      stdout: stdout.slice,
      stderr: stderr.slice,
      wait_expired: false,
    };
  }

  private buildSlice(
    job: JobBuffer,
    stream: JobOutputStreamName,
    cursor: number,
    maxBytes: number,
  ): { slice: JobOutputStreamSlice; invalid: boolean } {
    const streamBuffer = job.streams[stream];
    const readableTail = completeUtf8PrefixLength(streamBuffer.bytes);
    const currentHead = streamBuffer.headOffset + readableTail;

    let effectiveCursor = cursor;
    let clamped = false;
    if (effectiveCursor < streamBuffer.headOffset) {
      effectiveCursor = streamBuffer.headOffset;
      clamped = true;
    }

    if (effectiveCursor > currentHead) {
      return {
        slice: this.emptySlice(streamBuffer),
        invalid: true,
      };
    }

    const relativeStart = effectiveCursor - streamBuffer.headOffset;
    if (!this.isReadableBoundary(streamBuffer.bytes, relativeStart, readableTail)) {
      return {
        slice: this.emptySlice(streamBuffer),
        invalid: true,
      };
    }

    let relativeEnd = relativeStart;
    let used = 0;
    let index = relativeStart;
    while (index < readableTail) {
      const length = codePointLengthAt(streamBuffer.bytes, index);
      if (length === 0 || used + length > maxBytes) {
        break;
      }
      used += length;
      index += length;
      relativeEnd = index;
    }

    const newBytes = decodeUtf8(streamBuffer.bytes.slice(relativeStart, relativeEnd));
    const nextCursor = streamBuffer.headOffset + relativeEnd;

    return {
      slice: {
        new_bytes: newBytes,
        next_cursor: nextCursor,
        eof: streamBuffer.eof,
        dropped_bytes: streamBuffer.droppedBytes,
        clamped,
      },
      invalid: false,
    };
  }

  private isReadableBoundary(bytes: number[], index: number, readableTail: number): boolean {
    if (index === readableTail) {
      return true;
    }
    if (index < 0 || index > readableTail) {
      return false;
    }
    if (isUtf8Continuation(bytes[index])) {
      return false;
    }
    return codePointLengthAt(bytes, index) > 0;
  }

  private emptySlice(streamBuffer: StreamBuffer): JobOutputStreamSlice {
    return {
      new_bytes: '',
      next_cursor: streamBuffer.headOffset,
      eof: streamBuffer.eof,
      dropped_bytes: streamBuffer.droppedBytes,
      clamped: false,
    };
  }

  private emptyReadResult(error: string): JobOutputReadResult {
    const empty = createStreamBuffer();
    return {
      ok: false,
      error,
      stdout: this.emptySlice(empty),
      stderr: this.emptySlice(empty),
      wait_expired: false,
    };
  }

  private updateLastCursors(job: JobBuffer, result: JobOutputReadResult): void {
    job.streams.stdout.lastCursor = result.stdout.next_cursor;
    job.streams.stderr.lastCursor = result.stderr.next_cursor;
  }

  private waitForNotify(jobId: string, timeoutMs: number, sinceVersion: number): Promise<boolean> {
    const job = this.jobs.get(jobId);
    if (!job || job.version !== sinceVersion) {
      return Promise.resolve(false);
    }

    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout>;

      const waiter = () => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        this.removeWaiter(jobId, waiter);
        resolve(false);
      };

      timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        this.removeWaiter(jobId, waiter);
        resolve(true);
      }, timeoutMs);

      this.addWaiter(jobId, waiter);
    });
  }

  private addWaiter(jobId: string, waiter: () => void): void {
    const existing = this.waiters.get(jobId);
    if (existing) {
      existing.add(waiter);
    } else {
      this.waiters.set(jobId, new Set([waiter]));
    }
  }

  private removeWaiter(jobId: string, waiter: () => void): void {
    const existing = this.waiters.get(jobId);
    if (!existing) {
      return;
    }
    existing.delete(waiter);
    if (existing.size === 0) {
      this.waiters.delete(jobId);
    }
  }

  private notify(jobId: string): void {
    const waiters = this.waiters.get(jobId);
    if (!waiters) {
      return;
    }
    this.waiters.delete(jobId);
    for (const waiter of Array.from(waiters)) {
      waiter();
    }
  }
}

export interface InteractiveToolResult {
  status: 'ok' | 'error';
  output: Record<string, unknown>;
}

export type InteractiveTool = (args: Record<string, unknown>) => Promise<InteractiveToolResult>;

export type JobInputQuarantine = Map<string, boolean>;

export interface InteractiveToolSchema {
  name: string;
  description?: string;
  idempotent?: boolean;
  inputSchema: Record<string, unknown>;
}

export const WRITE_JOB_INPUT_SCHEMA: InteractiveToolSchema = {
  name: 'write_job_input',
  description: 'Send bounded UTF-8 input to an interactive job stdin pipe. Never retried after invocation.',
  idempotent: false,
  inputSchema: {
    type: 'object',
    properties: {
      job_id: { type: 'string' },
      input: { type: 'string' },
      eof: { type: 'boolean', default: false },
    },
    required: ['job_id', 'input'],
    additionalProperties: false,
  },
};

export const READ_JOB_OUTPUT_SCHEMA: InteractiveToolSchema = {
  name: 'read_job_output',
  description: 'Read complete UTF-8 output slices from the shared runtime-owned drain buffer.',
  idempotent: true,
  inputSchema: {
    type: 'object',
    properties: {
      job_id: { type: 'string' },
      stdout_cursor: { type: 'integer', minimum: 0 },
      stderr_cursor: { type: 'integer', minimum: 0 },
      max_bytes: { type: 'integer', minimum: 1 },
    },
    required: ['job_id'],
    additionalProperties: false,
  },
};

function errorResult(error: string): InteractiveToolResult {
  return {
    status: 'error',
    output: {
      ok: false,
      error,
    },
  };
}

function uncertainWriteResult(error: string): InteractiveToolResult {
  return {
    status: 'error',
    output: {
      ok: false,
      delivered: false,
      quarantined: true,
      error,
    },
  };
}

function parseOptionalCursor(value: unknown): number | undefined | null {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    return null;
  }
  return value;
}

function parseOptionalPositiveInt(value: unknown): number | undefined | null {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    return null;
  }
  return value;
}

export function writeJobInputTool(
  config: InteractiveProcessConfig,
  inputPort: JobInputPort,
  quarantine: JobInputQuarantine = new Map<string, boolean>(),
): InteractiveTool {
  const normalized = normalizeInteractiveProcessConfig(config);

  return async (args: Record<string, unknown>): Promise<InteractiveToolResult> => {
    if (!normalized.enabled) {
      return errorResult('interactive_disabled');
    }

    const jobId = typeof args.job_id === 'string' ? args.job_id : '';
    if (!jobId) {
      return errorResult('job_not_found');
    }

    if (normalized.stdinMode !== 'pipe') {
      return errorResult('job_not_interactive');
    }

    if (quarantine.get(jobId) === true) {
      return errorResult('stdin_quarantined');
    }

    let state: JobInputState;
    try {
      state = await inputPort.getState(jobId);
    } catch {
      return errorResult('job_not_found');
    }

    if (!state.exists) {
      return errorResult('job_not_found');
    }
    if (!state.interactive) {
      return errorResult('job_not_interactive');
    }
    if (state.eofClosed) {
      return errorResult('eof_already_sent');
    }
    if (state.writesUsed >= state.writeLimit) {
      return errorResult('input_write_limit_exceeded');
    }
    if (!state.stdinOpen && !state.eofClosed) {
      return errorResult('job_not_interactive');
    }

    if (typeof args.input !== 'string') {
      return errorResult('input_not_utf8');
    }
    if (!isWellFormedUtf16(args.input)) {
      return errorResult('input_not_utf8');
    }

    const bytes = new TextEncoder().encode(args.input);
    if (bytes.length > normalized.maxInputBytesPerWrite) {
      return errorResult('input_too_large');
    }

    const eof = args.eof === true;
    if (args.eof !== undefined && typeof args.eof !== 'boolean') {
      return errorResult('input_not_utf8');
    }

    let outcome: JobInputWriteOutcome;
    try {
      outcome = await withTimeout(
        inputPort.write(jobId, bytes, eof),
        normalized.inputWriteTimeoutMs,
      );
    } catch {
      quarantine.set(jobId, true);
      return uncertainWriteResult('uncertain_write');
    }

    const delivered =
      outcome.ok &&
      outcome.bytesWritten === bytes.length &&
      (!eof || outcome.eofClosed === true);

    if (!delivered) {
      quarantine.set(jobId, true);
      return uncertainWriteResult('partial_delivery_or_unconfirmed_eof');
    }

    return {
      status: 'ok',
      output: {
        ok: true,
        delivered: true,
        bytes_written: bytes.length,
        eof_closed: eof ? true : undefined,
        job_id: jobId,
      },
    };
  };
}

export function readJobOutputTool(
  config: InteractiveProcessConfig,
  outputBuffer: JobOutputBuffer,
): InteractiveTool {
  const normalized = normalizeInteractiveProcessConfig(config);

  return async (args: Record<string, unknown>): Promise<InteractiveToolResult> => {
    if (!normalized.enabled) {
      return errorResult('interactive_disabled');
    }

    const jobId = typeof args.job_id === 'string' ? args.job_id : '';
    if (!jobId) {
      return errorResult('job_not_found');
    }

    if (!outputBuffer.hasJob(jobId)) {
      return errorResult('job_not_found');
    }
    if (!outputBuffer.isOutputAvailable(jobId)) {
      return errorResult('job_output_not_available');
    }

    const stdoutCursor = parseOptionalCursor(args.stdout_cursor);
    const stderrCursor = parseOptionalCursor(args.stderr_cursor);
    if (stdoutCursor === null || stderrCursor === null) {
      return errorResult('invalid_cursor');
    }

    const maxBytes = parseOptionalPositiveInt(args.max_bytes);
    if (maxBytes === null) {
      return errorResult('read_size_too_large');
    }
    if (maxBytes !== undefined && maxBytes > normalized.maxReadBytes) {
      return errorResult('read_size_too_large');
    }

    const result = await outputBuffer.read(
      jobId,
      stdoutCursor,
      stderrCursor,
      maxBytes ?? normalized.maxReadBytes,
    );

    if (!result.ok) {
      return errorResult(result.error ?? 'job_output_not_available');
    }

    return {
      status: 'ok',
      output: {
        ok: true,
        job_id: jobId,
        stdout: result.stdout,
        stderr: result.stderr,
        wait_expired: result.wait_expired,
      },
    };
  };
}

export interface MountedInteractiveProcessTools {
  writeJobInput: InteractiveTool;
  readJobOutput: InteractiveTool;
  schemas: InteractiveToolSchema[];
}

export function mountInteractiveProcess(
  config: InteractiveProcessConfig,
  dependencies: {
    inputPort: JobInputPort;
    outputBuffer: JobOutputBuffer;
  },
): MountedInteractiveProcessTools {
  const quarantine = new Map<string, boolean>();
  const writeJobInput = writeJobInputTool(config, dependencies.inputPort, quarantine);
  const readJobOutput = readJobOutputTool(config, dependencies.outputBuffer);

  return {
    writeJobInput,
    readJobOutput,
    schemas: [WRITE_JOB_INPUT_SCHEMA, READ_JOB_OUTPUT_SCHEMA],
  };
}
