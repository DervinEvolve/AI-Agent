export interface ModelMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: {
      name: string;
      arguments: string;
    };
    reasoning_details?: unknown;
  }>;
  tool_call_id?: string;
  reasoning_details?: unknown;
}

export interface LiveModelAdapterConfig {
  apiKey: string;
  baseUrl: string;
  model?: string;
  fetch?: typeof fetch;
}

export interface AdapterCompletionResponse {
  content?: string | null;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: {
      name: string;
      arguments: string;
    };
    reasoning_details?: unknown;
  }>;
  reasoning_details?: unknown;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

export class LiveModelAdapter {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly model: string;
  private fetchFn: typeof fetch;

  constructor(config: LiveModelAdapterConfig) {
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.model = config.model || "google/gemini-3.8-flash";
    this.fetchFn = config.fetch ?? globalThis.fetch;
  }

  async chatCompletions(payload: {
    messages: ModelMessage[];
    tools?: Array<{
      type: "function";
      function: {
        name: string;
        description: string;
        parameters: Record<string, unknown>;
      };
    }>;
    abortSignal?: AbortSignal;
  }): Promise<AdapterCompletionResponse> {
    const body: Record<string, unknown> = {
      model: this.model,
      messages: payload.messages,
    };

    if (payload.tools && payload.tools.length > 0) {
      body.tools = payload.tools;
    }

    const res = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: payload.abortSignal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`Model API request failed HTTP ${res.status}: ${errText}`);
    }

    const data = await res.json();
    const choice = data.choices?.[0];
    const assistantMsg = choice?.message ?? {};

    return {
      content: assistantMsg.content,
      tool_calls: assistantMsg.tool_calls,
      reasoning_details: assistantMsg.reasoning_details ?? choice?.reasoning_details,
      usage: data.usage,
    };
  }
}
