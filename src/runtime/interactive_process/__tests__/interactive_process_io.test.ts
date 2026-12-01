import { describe, expect, it } from 'vitest';
import { TextEncoder } from 'node:util';
import {
  AgentRuntime,
  type ModelAdapter,
  type ToolRegistryLike,
} from '../../agent_runtime';
import {
  INTERACTIVE_PROCESS_DEFAULTS,
  INTERACTIVE_PROCESS_HARD_LIMITS,
  JobOutputBuffer,
  READ_JOB_OUTPUT_SCHEMA,
  WRITE_JOB_INPUT_SCHEMA,
  mountInteractiveProcess,
  normalizeInteractiveProcessConfig,
  readJobOutputTool,
  writeJobInputTool,
  type InteractiveProcessConfig,
  type JobInputPort,
  type JobInputState,
} from '../interactive_process_io';

class ScriptedAdapter implements ModelAdapter {
  private index = 0;
  public calls = 0;

  constructor(private readonly script: Array<{ response: unknown; usage?: { tokens?: number; cost?: number } }>) {}

  async complete(): Promise<{ response: unknown; usage?: { tokens?: number; cost?: number } }> {
    this.calls += 1;
    const item = this.script[this.index];
    this.index += 1;
    if (!item) {
      throw new Error('ScriptedAdapter exhausted');
    }
    return item;
  }
}

class FakeJobInputPort implements JobInputPort {
  public state: JobInputState;
  public writes: Array<{ bytes: Uint8Array; eof: boolean }> = [];
  public failNext = false;

  constructor(overrides: Partial<JobInputState> = {}) {
    this.state = {
      exists: true,
      interactive: true,
      stdinOpen: true,
      eofClosed: false,
      writesUsed: 0,
      writeLimit: 16,
      ...overrides,
    };
  }

  async getState(_jobId: string): Promise<JobInputState> {
    return { ...this.state };
  }

  async write(_jobId: string, bytes: Uint8Array, eof: boolean): Promise<{ ok: boolean; bytesWritten: number; eofClosed: boolean }> {
    if (this.failNext) {
      throw new Error('disconnect');
    }
    this.writes.push({ bytes, eof });
    this.state.writesUsed += 1;
    if (eof) {
      this.state.eofClosed = true;
    }
    return {
      ok: true,
      bytesWritten: bytes.length,
      eofClosed: eof ? true : false,
    };
  }
}

function enabledConfig(): InteractiveProcessConfig {
  return { enabled: true, stdinMode: 'pipe' };
}

function outputOf(result: { output: Record<string, unknown> }): Record<string, any> {
  return result.output as Record<string, any>;
}

function createTestRegistry(
  tools: Record<
    string,
    {
      schema: { name: string; description?: string; idempotent?: boolean; inputSchema: Record<string, unknown> };
      idempotent?: boolean;
      fn: (args: Record<string, unknown>) => Promise<any>;
    }
  >,
): ToolRegistryLike {
  return {
    listSchemas: () => Object.values(tools).map((tool) => tool.schema),
    isIdempotent: (name: string) => tools[name]?.idempotent ?? true,
    call: async (name: string, args: Record<string, unknown>) => tools[name].fn(args),
  };
}

describe('interactive process I/O config', () => {
  it('normalizes defaults and clamps hard limits', () => {
    const normalized = normalizeInteractiveProcessConfig({ enabled: true });
    expect(normalized.enabled).toBe(true);
    expect(normalized.stdinMode).toBe('none');
    expect(normalized.maxInputBytesPerWrite).toBe(INTERACTIVE_PROCESS_DEFAULTS.maxInputBytesPerWrite);
    expect(normalized.maxOutputBufferBytesPerStream).toBe(
      INTERACTIVE_PROCESS_DEFAULTS.maxOutputBufferBytesPerStream,
    );

    const clamped = normalizeInteractiveProcessConfig({
      enabled: true,
      maxInputBytesPerWrite: 999999,
      outputWaitMs: 999999,
    });
    expect(clamped.maxInputBytesPerWrite).toBe(INTERACTIVE_PROCESS_HARD_LIMITS.maxInputBytesPerWrite);
    expect(clamped.outputWaitMs).toBe(INTERACTIVE_PROCESS_HARD_LIMITS.outputWaitMs);
  });

  it('keeps {enabled:false} typechecking and exposes schemas', () => {
    const port = new FakeJobInputPort();
    const buffer = new JobOutputBuffer();
    const mounted = mountInteractiveProcess({ enabled: false }, { inputPort: port, outputBuffer: buffer });
    expect(mounted.schemas).toEqual([WRITE_JOB_INPUT_SCHEMA, READ_JOB_OUTPUT_SCHEMA]);
  });
});

describe('write_job_input', () => {
  it('delivers a bounded UTF-8 write and reports bytes_written', async () => {
    const port = new FakeJobInputPort();
    const tool = writeJobInputTool(enabledConfig(), port);

    const result = await tool({ job_id: 'j1', input: 'hello' });
    expect(result.status).toBe('ok');
    expect(outputOf(result).ok).toBe(true);
    expect(outputOf(result).delivered).toBe(true);
    expect(outputOf(result).bytes_written).toBe(5);
    expect(port.writes).toHaveLength(1);
    expect(new TextDecoder().decode(port.writes[0].bytes)).toBe('hello');
  });

  it('quarantines after a post-invoke throw and never retries', async () => {
    const port = new FakeJobInputPort();
    port.failNext = true;
    const tool = writeJobInputTool(enabledConfig(), port);

    const first = await tool({ job_id: 'j1', input: 'x' });
    expect(first.status).toBe('error');
    expect(outputOf(first).delivered).toBe(false);
    expect(outputOf(first).quarantined).toBe(true);

    const second = await tool({ job_id: 'j1', input: 'y' });
    expect(second.status).toBe('error');
    expect(outputOf(second).error).toBe('stdin_quarantined');
    expect(port.writes).toHaveLength(0);
  });

  it('confirms eof and then refuses further writes with eof_already_sent', async () => {
    const port = new FakeJobInputPort();
    const tool = writeJobInputTool(enabledConfig(), port);

    const eofResult = await tool({ job_id: 'j1', input: '', eof: true });
    expect(eofResult.status).toBe('ok');
    expect(outputOf(eofResult).eof_closed).toBe(true);

    const afterEof = await tool({ job_id: 'j1', input: 'x' });
    expect(afterEof.status).toBe('error');
    expect(outputOf(afterEof).error).toBe('eof_already_sent');
  });

  it('refuses pre-write states without opening or debiting a slot', async () => {
    const notFound = new FakeJobInputPort({ exists: false });
    const notFoundTool = writeJobInputTool(enabledConfig(), notFound);
    const notFoundResult = await notFoundTool({ job_id: 'missing', input: 'x' });
    expect(outputOf(notFoundResult).error).toBe('job_not_found');

    const nonInteractive = new FakeJobInputPort({ interactive: false });
    const nonInteractiveTool = writeJobInputTool(enabledConfig(), nonInteractive);
    const nonInteractiveResult = await nonInteractiveTool({ job_id: 'j1', input: 'x' });
    expect(outputOf(nonInteractiveResult).error).toBe('job_not_interactive');

    const exhausted = new FakeJobInputPort({ writesUsed: 16, writeLimit: 16 });
    const exhaustedTool = writeJobInputTool(enabledConfig(), exhausted);
    const exhaustedResult = await exhaustedTool({ job_id: 'j1', input: 'x' });
    expect(outputOf(exhaustedResult).error).toBe('input_write_limit_exceeded');

    const tooLarge = new FakeJobInputPort();
    const tooLargeTool = writeJobInputTool(
      { enabled: true, stdinMode: 'pipe', maxInputBytesPerWrite: 2 },
      tooLarge,
    );
    const tooLargeResult = await tooLargeTool({ job_id: 'j1', input: 'abc' });
    expect(outputOf(tooLargeResult).error).toBe('input_too_large');
  });
});

describe('JobOutputBuffer and read_job_output', () => {
  it('returns complete UTF-8 code points and never fabricates U+FFFD across chunks', async () => {
    const buffer = new JobOutputBuffer({ outputWaitMs: 5 });
    buffer.registerJob('j1');
    const tool = readJobOutputTool(enabledConfig(), buffer);

    const euro = new TextEncoder().encode('€');
    buffer.append('j1', 'stdout', euro.subarray(0, 1));

    const first = await tool({ job_id: 'j1' });
    expect(first.status).toBe('ok');
    expect(outputOf(first).stdout.new_bytes).toBe('');
    expect(outputOf(first).stdout.next_cursor).toBe(0);

    buffer.append('j1', 'stdout', euro.subarray(1));
    const second = await tool({ job_id: 'j1' });
    expect(second.status).toBe('ok');
    expect(outputOf(second).stdout.new_bytes).toBe('€');
    expect(outputOf(second).stdout.next_cursor).toBe(3);
  });

  it('keeps per-stream cursors independent and continues omitted cursors', async () => {
    const buffer = new JobOutputBuffer({ outputWaitMs: 5 });
    buffer.registerJob('j1');
    const tool = readJobOutputTool(enabledConfig(), buffer);

    buffer.append('j1', 'stdout', new TextEncoder().encode('out1'));
    buffer.append('j1', 'stderr', new TextEncoder().encode('err1'));

    const first = await tool({ job_id: 'j1' });
    expect(outputOf(first).stdout.new_bytes).toBe('out1');
    expect(outputOf(first).stderr.new_bytes).toBe('err1');

    buffer.append('j1', 'stdout', new TextEncoder().encode('out2'));
    const second = await tool({ job_id: 'j1' });
    expect(outputOf(second).stdout.new_bytes).toBe('out2');
    expect(outputOf(second).stderr.new_bytes).toBe('');
  });

  it('clamps explicit cursors behind the retained head and sets clamped', async () => {
    const buffer = new JobOutputBuffer({ maxOutputBufferBytesPerStream: 5, outputWaitMs: 5 });
    buffer.registerJob('j1');
    const tool = readJobOutputTool(enabledConfig(), buffer);

    buffer.append('j1', 'stdout', new TextEncoder().encode('abcdef'));
    const result = await tool({ job_id: 'j1', stdout_cursor: 0 });

    expect(result.status).toBe('ok');
    expect(outputOf(result).stdout.new_bytes).toBe('bcdef');
    expect(outputOf(result).stdout.clamped).toBe(true);
    expect(outputOf(result).stdout.dropped_bytes).toBe(1);
  });

  it('rejects mid-code-point cursors as invalid_cursor', async () => {
    const buffer = new JobOutputBuffer({ outputWaitMs: 5 });
    buffer.registerJob('j1');
    const tool = readJobOutputTool(enabledConfig(), buffer);

    buffer.append('j1', 'stdout', new TextEncoder().encode('a😀b'));
    const result = await tool({ job_id: 'j1', stdout_cursor: 2 });

    expect(result.status).toBe('error');
    expect(outputOf(result).error).toBe('invalid_cursor');
  });

  it('returns wait_expired=true with empty new_bytes when no data arrives', async () => {
    const buffer = new JobOutputBuffer({ outputWaitMs: 5 });
    buffer.registerJob('j1');
    const tool = readJobOutputTool(enabledConfig(), buffer);

    const result = await tool({ job_id: 'j1' });
    expect(result.status).toBe('ok');
    expect(outputOf(result).ok).toBe(true);
    expect(outputOf(result).wait_expired).toBe(true);
    expect(outputOf(result).stdout.new_bytes).toBe('');
  });
});

describe('AgentRuntime integration', () => {
  it('supports pipe-mode write then read and grounds a completion on both call_ids', async () => {
    const port = new FakeJobInputPort();
    const buffer = new JobOutputBuffer({ outputWaitMs: 5 });
    buffer.registerJob('j1');

    const mounted = mountInteractiveProcess(enabledConfig(), {
      inputPort: port,
      outputBuffer: buffer,
    });

    const registry = createTestRegistry({
      write_job_input: {
        schema: WRITE_JOB_INPUT_SCHEMA,
        idempotent: false,
        fn: mounted.writeJobInput,
      },
      read_job_output: {
        schema: READ_JOB_OUTPUT_SCHEMA,
        idempotent: true,
        fn: mounted.readJobOutput,
      },
    });

    const adapter = new ScriptedAdapter([
      {
        response: {
          kind: 'tool_call',
          toolName: 'write_job_input',
          arguments: { job_id: 'j1', input: 'hello' },
        },
      },
      {
        response: {
          kind: 'tool_call',
          toolName: 'read_job_output',
          arguments: { job_id: 'j1' },
        },
      },
      {
        response: {
          kind: 'final_answer',
          text: 'done',
          citations: [
            { shape: 1, call_id: 'call_1' },
            { shape: 1, call_id: 'call_2' },
          ],
        },
      },
    ]);

    const runtime = new AgentRuntime();
    const report = await runtime.run('interactive job', adapter, {
      registry,
      max_turns: 5,
      max_steps: 5,
    });

    expect(report.outcome).toBe('completion');
    expect(report.steps).toBe(2);
    expect(report.turns).toBe(3);
  });
});
