export interface ParsedToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  reasoning_details?: unknown;
}

export interface DecodedAction {
  isFinal: boolean;
  message?: string;
  toolCalls?: ParsedToolCall[];
  reasoning_details?: unknown;
}

export class ActionDecoder {
  decode(modelOutput: {
    content?: string | null;
    tool_calls?: Array<{
      id: string;
      type?: string;
      function: {
        name: string;
        arguments: string;
      };
      reasoning_details?: unknown;
    }>;
    reasoning_details?: unknown;
  }): DecodedAction {
    if (modelOutput.tool_calls && modelOutput.tool_calls.length > 0) {
      const parsedCalls: ParsedToolCall[] = modelOutput.tool_calls.map((tc) => {
        let args = {};
        try {
          args = JSON.parse(tc.function.arguments);
        } catch {
          args = { raw: tc.function.arguments };
        }
        return {
          id: tc.id,
          name: tc.function.name,
          arguments: args,
          reasoning_details: tc.reasoning_details ?? modelOutput.reasoning_details,
        };
      });

      return {
        isFinal: false,
        toolCalls: parsedCalls,
        reasoning_details: modelOutput.reasoning_details,
      };
    }

    return {
      isFinal: true,
      message: modelOutput.content ?? "",
      reasoning_details: modelOutput.reasoning_details,
    };
  }
}
