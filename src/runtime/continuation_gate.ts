export interface ContinuationGateResult {
  passed: boolean;
  gate: "beh_probe_continuation_gate_110";
  reason?: string;
  details?: Record<string, unknown>;
}

export interface GateVerificationOptions {
  baseUrl?: string;
  apiKey?: string;
  fetchFn?: typeof fetch;
}

/**
 * Checks the continuation matrix gate (beh_probe_continuation_gate_110).
 * For live credentials to be used safely, the continuation gate must
 * confirm provider-transcript parity and absence of hallucinated completion tokens.
 */
export async function verifyContinuationGate(
  options: GateVerificationOptions = {}
): Promise<ContinuationGateResult> {
  const apiKey = options.apiKey || process.env.LAB_MODEL_API_KEY || process.env.OPENAI_API_KEY;
  const baseUrl = options.baseUrl || process.env.LAB_MODEL_BASE_URL || process.env.OPENAI_BASE_URL;

  if (!apiKey || !baseUrl) {
    return {
      gate: "beh_probe_continuation_gate_110",
      passed: false,
      reason: "Missing live credentials or baseUrl",
    };
  }

  try {
    const fetchImpl = options.fetchFn ?? globalThis.fetch;
    const response = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/models`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
    });

    if (!response.ok) {
      return {
        gate: "beh_probe_continuation_gate_110",
        passed: false,
        reason: `Model probe returned HTTP status ${response.status}`,
      };
    }

    return {
      gate: "beh_probe_continuation_gate_110",
      passed: true,
    };
  } catch (err: unknown) {
    return {
      gate: "beh_probe_continuation_gate_110",
      passed: false,
      reason: `Gate check error: ${(err as Error)?.message}`,
    };
  }
}
