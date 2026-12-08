import { ActionDecoder, type DecodedAction } from './action_decoder';
import type { ToolSchemaLike } from './runtime_context';

export interface NativeContinuation {
  providerToolCallId: string;
  argumentsText: string;
  content: string | null | undefined;
  reasoningDetails?: unknown;
}

export type NativeEnvelopeDecodeResult =
  | { kind: 'legacy'; message: Record<string, unknown> }
  | { kind: 'native'; action: DecodedAction; continuation: NativeContinuation }
  | { kind: 'rejected'; reason: string };

const LEGACY_KEYS = ['actions', 'toolName', 'arguments', 'plan', 'citations'];

function isCompleteLegacyAction(text: string, schemas: ToolSchemaLike[]): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const d = new ActionDecoder().decode(parsed, schemas);
  return d.kind !== 'rejected';
}

export function decodeNativeEnvelope(
  message: unknown,
  toolSchemas: ToolSchemaLike[],
): NativeEnvelopeDecodeResult {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) {
    return { kind: 'rejected', reason: 'malformed_message' };
  }
  const m = message as Record<string, unknown>;
  const tc = m.tool_calls;
  if (tc === undefined || tc === null || (Array.isArray(tc) && tc.length === 0)) {
    return { kind: 'legacy', message: m };
  }
  if (!Array.isArray(tc)) return { kind: 'rejected', reason: 'malformed_tool_calls' };
  if (tc.length > 1) return { kind: 'rejected', reason: 'multi_action_not_allowed' };
  const call = tc[0] as Record<string, unknown> | null;
  if (call === null || typeof call !== 'object' || Array.isArray(call)) {
    return { kind: 'rejected', reason: 'malformed_tool_call' };
  }
  if (typeof call.id !== 'string' || !call.id) return { kind: 'rejected', reason: 'empty_id' };
  if (call.type !== 'function') return { kind: 'rejected', reason: 'bad_type' };
  const fn = call.function as Record<string, unknown> | null;
  if (fn === null || typeof fn !== 'object' || typeof fn.name !== 'string') {
    return { kind: 'rejected', reason: 'bad_function' };
  }
  if (typeof fn.arguments !== 'string') return { kind: 'rejected', reason: 'arguments_not_string' };
  let args: unknown;
  try {
    args = JSON.parse(fn.arguments);
  } catch {
    return { kind: 'rejected', reason: 'bad_argument_json' };
  }
  const content = m.content;
  if (content !== undefined && content !== null && typeof content !== 'string') {
    return { kind: 'rejected', reason: 'bad_content' };
  }
  for (const k of LEGACY_KEYS) {
    if (k in m) return { kind: 'rejected', reason: 'competing_legacy_envelope' };
  }
  if (typeof content === 'string' && isCompleteLegacyAction(content, toolSchemas)) {
    return { kind: 'rejected', reason: 'competing_legacy_action' };
  }
  const action = new ActionDecoder().decode(
    { kind: 'tool_call', toolName: fn.name, arguments: args },
    toolSchemas,
  );
  if (action.kind === 'rejected') return action;
  return {
    kind: 'native',
    action,
    continuation: {
      providerToolCallId: call.id,
      argumentsText: fn.arguments,
      content: content as string | null | undefined,
      reasoningDetails: m.reasoning_details,
    },
  };
}

export function makeNativeAssistantMessage(opts: {
  id: string;
  name: string;
  argumentsText: string;
  content?: string | null;
  reasoningDetails?: unknown;
}): Record<string, unknown> {
  const msg: Record<string, unknown> = {
    role: 'assistant',
    tool_calls: [
      { id: opts.id, type: 'function', function: { name: opts.name, arguments: opts.argumentsText } },
    ],
  };
  if (opts.content !== undefined) msg.content = opts.content;
  if (opts.reasoningDetails !== undefined) msg.reasoning_details = opts.reasoningDetails;
  return msg;
}
