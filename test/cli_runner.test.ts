import { describe, it, expect, vi } from "vitest";
import { LiveCLIRunner } from "../src/runtime/cli_runner.js";

describe("LiveCLIRunner (cap_live_cli_runner_134)", () => {
  it("executes deterministic localhost fixture replay with round-trip tool_calls and reasoning_details", async () => {
    let callStep = 0;
    const customFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      callStep++;
      const body = JSON.parse(init?.body as string);
      if (callStep === 1) {
        // Step 1: Model issues tool call with reasoning_details
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  reasoning_details: "Inspect divisibility properties of 17",
                  tool_calls: [
                    {
                      id: "call_17",
                      type: "function",
                      function: {
                        name: "check_primality",
                        arguments: JSON.stringify({ n: 17 }),
                      },
                      reasoning_details: "Evaluate prime candidate",
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      } else {
        // Step 2: Tool output returned to model, model finalizes
        const lastMsg = body.messages[body.messages.length - 1];
        expect(lastMsg.role).toBe("tool");
        expect(JSON.parse(lastMsg.content)).toEqual({ isPrime: true });

        // Assert assistant message kept reasoning_details
        const assistantMsg = body.messages.find((m: any) => m.role === "assistant");
        expect(assistantMsg.reasoning_details).toBe("Inspect divisibility properties of 17");

        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "17 is indeed prime.",
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    }) as unknown as typeof fetch;

    const summary = await LiveCLIRunner.run({
      query: "Check if 17 is prime",
      fixtureReplay: true,
      customFetch,
    });

    expect(summary.exit_code).toBe(0);
    expect(summary.status).toBe("completed");
    expect(summary.turns).toBe(2);
    expect(summary.tool_calls).toBe(1);
    expect(summary.tokens).toBe("unavailable");
    expect(summary.cost).toBe("unavailable");
    expect(summary.score_available).toBe(false);
    expect(summary.endpoint_live).toBe(false);
    expect(summary.verdict).toBe("17 is indeed prime.");
    expect(summary.mounted_set).toEqual(["calculate", "check_primality", "compute_lcm"]);
    expect(summary.omitted_gates).toEqual([]);
  });

  it("blocks live execution when continuation gate fails", async () => {
    const summary = await LiveCLIRunner.run({
      query: "Perform live calc",
      apiKey: "test-key",
      baseUrl: "https://api.openai.com/v1",
      fixtureReplay: false,
      mockGateResult: {
        passed: false,
        gate: "beh_probe_continuation_gate_110",
        reason: "Provider transcript parity check failed",
      },
    });

    expect(summary.status).toBe("blocked");
    expect(summary.exit_code).toBe(2);
    expect(summary.verdict).toContain("Live execution blocked by gate");
    expect(summary.tokens).toBe("unavailable");
    expect(summary.cost).toBe("unavailable");
    expect(summary.score_available).toBe(false);
  });

  it("handles abort timeout and drains before exit", async () => {
    const customFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      // Hanging fetch to simulate timeout
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("AbortError");
          err.name = "AbortError";
          reject(err);
        });
      });
    }) as unknown as typeof fetch;

    const summary = await LiveCLIRunner.run({
      query: "Long running task",
      fixtureReplay: true,
      timeoutMs: 50,
      customFetch,
    });

    expect(summary.status).toBe("timeout");
    expect(summary.exit_code).toBe(124);
    expect(summary.verdict).toContain("Execution timed out");
    expect(summary.tokens).toBe("unavailable");
    expect(summary.cost).toBe("unavailable");
  });
});
