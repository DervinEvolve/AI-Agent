import { describe, it, expect, vi } from "vitest";
import { verifyContinuationGate } from "../src/runtime/continuation_gate.js";
import { ActionDecoder } from "../src/runtime/action_decoder.js";
import { Finalizer } from "../src/runtime/finalizer.js";

describe("continuation_gate (beh_probe_continuation_gate_110)", () => {
  it("fails with missing credentials when neither apiKey nor baseUrl is provided", async () => {
    const originalEnv = { ...process.env };
    delete process.env.LAB_MODEL_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.LAB_MODEL_BASE_URL;
    delete process.env.OPENAI_BASE_URL;

    try {
      const result = await verifyContinuationGate();
      expect(result.gate).toBe("beh_probe_continuation_gate_110");
      expect(result.passed).toBe(false);
      expect(result.reason).toContain("Missing live credentials");
    } finally {
      process.env = originalEnv;
    }
  });

  it("passes when model probe endpoint responds with HTTP 200", async () => {
    const mockFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://api.example.com/models");
      expect(init?.headers).toMatchObject({
        Authorization: "Bearer test-key",
      });
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    });

    const result = await verifyContinuationGate({
      apiKey: "test-key",
      baseUrl: "https://api.example.com/",
      fetchFn: mockFetch as unknown as typeof fetch,
    });

    expect(result.gate).toBe("beh_probe_continuation_gate_110");
    expect(result.passed).toBe(true);
    expect(result.reason).toBeUndefined();
  });

  it("fails cleanly when model probe returns non-ok status code", async () => {
    const mockFetch = vi.fn(async () => {
      return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
    });

    const result = await verifyContinuationGate({
      apiKey: "bad-key",
      baseUrl: "https://api.example.com",
      fetchFn: mockFetch as unknown as typeof fetch,
    });

    expect(result.gate).toBe("beh_probe_continuation_gate_110");
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("401");
  });
});

describe("ActionDecoder with fallback parsing", () => {
  it("parses malformed json arguments as raw text", () => {
    const decoder = new ActionDecoder();
    const decoded = decoder.decode({
      tool_calls: [
        {
          id: "call_abc",
          function: {
            name: "calculate",
            arguments: "{not-valid-json}",
          },
        },
      ],
    });

    expect(decoded.isFinal).toBe(false);
    expect(decoded.toolCalls).toHaveLength(1);
    expect(decoded.toolCalls![0].arguments).toEqual({ raw: "{not-valid-json}" });
    expect(decoded.toolCalls![0].id).toBe("call_abc");
    expect(decoded.toolCalls![0].name).toBe("calculate");
  });
});

describe("Finalizer", () => {
  it("falls back to default message if verdict content is blank", () => {
    const finalizer = new Finalizer();
    const res = finalizer.finalize("   ", []);
    expect(res.verdict).toBe("Task concluded");
    expect(res.unresolved).toEqual([]);
  });
});
