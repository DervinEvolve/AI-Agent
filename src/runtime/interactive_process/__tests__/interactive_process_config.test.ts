import { describe, expect, it } from 'vitest';
import {
  INTERACTIVE_PROCESS_DEFAULTS,
  INTERACTIVE_PROCESS_HARD_LIMITS,
  normalizeInteractiveProcessConfig,
} from '../interactive_process_io';

describe('normalizeInteractiveProcessConfig', () => {
  it('applies defaults when only enabled is provided', () => {
    const config = normalizeInteractiveProcessConfig({ enabled: true });
    expect(config).toEqual({
      enabled: true,
      stdinMode: INTERACTIVE_PROCESS_DEFAULTS.stdinMode,
      maxInputBytesPerWrite: INTERACTIVE_PROCESS_DEFAULTS.maxInputBytesPerWrite,
      maxInputWritesPerJob: INTERACTIVE_PROCESS_DEFAULTS.maxInputWritesPerJob,
      maxOutputBufferBytesPerStream: INTERACTIVE_PROCESS_DEFAULTS.maxOutputBufferBytesPerStream,
      maxReadBytes: INTERACTIVE_PROCESS_DEFAULTS.maxReadBytes,
      outputWaitMs: INTERACTIVE_PROCESS_DEFAULTS.outputWaitMs,
      inputWriteTimeoutMs: INTERACTIVE_PROCESS_DEFAULTS.inputWriteTimeoutMs,
    });
  });

  it('passes through enabled and stdinMode', () => {
    const config = normalizeInteractiveProcessConfig({ enabled: false, stdinMode: 'pipe' });
    expect(config.enabled).toBe(false);
    expect(config.stdinMode).toBe('pipe');
  });

  it('clamps values to hard limits and floors decimals', () => {
    const config = normalizeInteractiveProcessConfig({
      enabled: true,
      maxInputBytesPerWrite: 99999,
      maxInputWritesPerJob: 99999,
      maxOutputBufferBytesPerStream: 99999,
      maxReadBytes: 99999,
      outputWaitMs: 99999,
      inputWriteTimeoutMs: 99999,
    });
    expect(config.maxInputBytesPerWrite).toBe(INTERACTIVE_PROCESS_HARD_LIMITS.maxInputBytesPerWrite);
    expect(config.maxInputWritesPerJob).toBe(INTERACTIVE_PROCESS_HARD_LIMITS.maxInputWritesPerJob);
    expect(config.maxOutputBufferBytesPerStream).toBe(INTERACTIVE_PROCESS_HARD_LIMITS.maxOutputBufferBytesPerStream);
    expect(config.maxReadBytes).toBe(INTERACTIVE_PROCESS_HARD_LIMITS.maxReadBytes);
    expect(config.outputWaitMs).toBe(INTERACTIVE_PROCESS_HARD_LIMITS.outputWaitMs);
    expect(config.inputWriteTimeoutMs).toBe(INTERACTIVE_PROCESS_HARD_LIMITS.inputWriteTimeoutMs);
  });

  it('clamps values below 1 to 1 and floors decimals', () => {
    const config = normalizeInteractiveProcessConfig({
      enabled: true,
      maxInputBytesPerWrite: 0.5,
      maxInputWritesPerJob: -2,
      maxOutputBufferBytesPerStream: 0,
      maxReadBytes: -10,
      outputWaitMs: 0,
      inputWriteTimeoutMs: -5,
    });
    expect(config.maxInputBytesPerWrite).toBe(1);
    expect(config.maxInputWritesPerJob).toBe(1);
    expect(config.maxOutputBufferBytesPerStream).toBe(1);
    expect(config.maxReadBytes).toBe(1);
    expect(config.outputWaitMs).toBe(1);
    expect(config.inputWriteTimeoutMs).toBe(1);
  });

  it('handles non-finite values by using minimum (1)', () => {
    const config = normalizeInteractiveProcessConfig({
      enabled: true,
      maxInputBytesPerWrite: NaN,
      maxInputWritesPerJob: Infinity,
      maxOutputBufferBytesPerStream: -Infinity,
      maxReadBytes: NaN,
      outputWaitMs: Infinity,
      inputWriteTimeoutMs: NaN,
    });
    expect(config.maxInputBytesPerWrite).toBe(1);
    expect(config.maxInputWritesPerJob).toBe(1);
    expect(config.maxOutputBufferBytesPerStream).toBe(1);
    expect(config.maxReadBytes).toBe(1);
    expect(config.outputWaitMs).toBe(1);
    expect(config.inputWriteTimeoutMs).toBe(1);
  });

  it('floors decimal values within range', () => {
    const config = normalizeInteractiveProcessConfig({
      enabled: true,
      maxInputBytesPerWrite: 100.9,
      maxInputWritesPerJob: 10.7,
      maxOutputBufferBytesPerStream: 200.2,
      maxReadBytes: 50.5,
      outputWaitMs: 1000.9,
      inputWriteTimeoutMs: 5000.1,
    });
    expect(config.maxInputBytesPerWrite).toBe(100);
    expect(config.maxInputWritesPerJob).toBe(10);
    expect(config.maxOutputBufferBytesPerStream).toBe(200);
    expect(config.maxReadBytes).toBe(50);
    expect(config.outputWaitMs).toBe(1000);
    expect(config.inputWriteTimeoutMs).toBe(5000);
  });
});
