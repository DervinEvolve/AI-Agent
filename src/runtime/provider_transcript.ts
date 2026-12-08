import {
  DigestCompactor,
  measureRequestBytes,
  type TurnGroup,
} from '../context/digest_compaction';
import type { ProviderToolCall } from './action_decoder';

export interface ProviderAdapterIdentity {
  adapterDestination: string;
  model: string;
  allowHistoryTruncation?: boolean;
}

export interface ProviderCompositionFlags {
  routingOrFailover?: boolean;
  durableRun?: boolean;
  interactiveSession?: boolean;
  semanticCompaction?: boolean;
  auxiliaryInference?: boolean;
  reasoningDetailsExclusionEnforced?: boolean;
}

export type CompositionCheckResult =
  | { ok: true }
  | { ok: false; reason: string };

export function validateProviderContinuationComposition(
  flags: ProviderCompositionFlags,
): CompositionCheckResult {
  if (flags.routingOrFailover) {
    return { ok: false, reason: 'unsupported_composition:routing_or_failover' };
  }
  if (flags.durableRun) {
    return { ok: false, reason: 'unsupported_composition:durable_run' };
  }
  if (flags.interactiveSession) {
    return { ok: false, reason: 'unsupported_composition:interactive_session' };
  }
  if (
    (flags.semanticCompaction || flags.auxiliaryInference) &&
    flags.reasoningDetailsExclusionEnforced !== true
  ) {
    return { ok: false, reason: 'unsupported_composition:reasoning_details_exclusion_not_enforced' };
  }
  return { ok: true };
}

export interface ProviderAssistantWireMessage {
  role: 'assistant';
  content: string | null;
  tool_calls: ProviderToolCall[];
  reasoning_details?: unknown;
}

export interface ProviderToolWireMessage {
  role: 'tool';
  tool_call_id: string;
  content: string;
}

export interface ProviderTurnEnvelope {
  readonly runId: string;
  readonly identity: ProviderAdapterIdentity;
  readonly assistantMessage: ProviderAssistantWireMessage;
}

export function buildExecutionToolMessage(
  providerToolCallId: string,
  output: unknown,
): ProviderToolWireMessage {
  return {
    role: 'tool',
    tool_call_id: providerToolCallId,
    content: typeof output === 'string' ? output : JSON.stringify(output),
  };
}

export function buildNonexecutionToolMessage(
  providerToolCallId: string,
  reason: string,
  started = false,
): ProviderToolWireMessage {
  return {
    role: 'tool',
    tool_call_id: providerToolCallId,
    content: JSON.stringify({
      ok: false,
      executed: false,
      started,
      reason: reason.slice(0, 256),
    }),
  };
}

export function redactReasoningDetails<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactReasoningDetails(item)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === 'reasoning_details') continue;
    out[k] = redactReasoningDetails(v);
  }
  return out as T;
}

export interface ProviderTranscriptGroup {
  readonly id: string;
  readonly step: number;
  readonly envelope: ProviderTurnEnvelope;
  readonly toolMessages: ProviderToolWireMessage[];
  readonly completed: boolean;
}

export interface RenderTranscriptOptions {
  hardLimitBytes: number;
  responseHeadroomBytes?: number;
  keepRecentGroups?: number;
}

export type RenderTranscriptResult =
  | {
      ok: true;
      messages: unknown[];
      bytes: number;
      digest: string | null;
      compactedGroups: number;
    }
  | {
      ok: false;
      reason: 'context_limit_exceeded' | 'incomplete_group_present';
      bytes: number;
    };

export class ProviderTranscriptManager {
  readonly runId: string;
  readonly identity: ProviderAdapterIdentity;
  private readonly groups: ProviderTranscriptGroup[] = [];

  constructor(runId: string, identity: ProviderAdapterIdentity) {
    this.runId = runId;
    this.identity = { ...identity };
  }

  beginAssistantTurn(
    groupId: string,
    step: number,
    assistant: {
      content: string | null;
      tool_calls: ProviderToolCall[];
      reasoning_details?: unknown;
    },
    identity: ProviderAdapterIdentity,
  ): ProviderTranscriptGroup {
    if (
      identity.adapterDestination !== this.identity.adapterDestination ||
      identity.model !== this.identity.model
    ) {
      throw new Error('provider_identity_mismatch');
    }
    const clonedMessage: ProviderAssistantWireMessage = {
      role: 'assistant',
      content: assistant.content,
      tool_calls: JSON.parse(JSON.stringify(assistant.tool_calls)) as ProviderToolCall[],
    };
    if (assistant.reasoning_details !== undefined) {
      clonedMessage.reasoning_details = JSON.parse(
        JSON.stringify(assistant.reasoning_details),
      );
    }
    const group: ProviderTranscriptGroup = {
      id: groupId,
      step,
      envelope: {
        runId: this.runId,
        identity: { ...identity },
        assistantMessage: clonedMessage,
      },
      toolMessages: [],
      completed: false,
    };
    this.groups.push(group);
    return group;
  }

  appendToolMessage(groupId: string, message: ProviderToolWireMessage): void {
    const group = this.groups.find((g) => g.id === groupId);
    if (!group) {
      throw new Error(`unknown_transcript_group:${groupId}`);
    }
    const nextIdx = group.toolMessages.length;
    const expected = group.envelope.assistantMessage.tool_calls[nextIdx];
    if (!expected) {
      throw new Error('tool_message_exceeds_tool_calls');
    }
    if (message.tool_call_id !== expected.id) {
      throw new Error(
        `tool_call_id_order_mismatch:expected=${expected.id}:got=${message.tool_call_id}`,
      );
    }
    group.toolMessages.push({ ...message });
    if (group.toolMessages.length === group.envelope.assistantMessage.tool_calls.length) {
      (group as { completed: boolean }).completed = true;
    }
  }

  getGroups(): readonly ProviderTranscriptGroup[] {
    return this.groups;
  }

  validateResponseSize(rawBodyBytes: number, maxResponseBytes: number): boolean {
    return rawBodyBytes <= maxResponseBytes;
  }

  renderForRequest(
    baseMessages: readonly unknown[],
    options: RenderTranscriptOptions,
  ): RenderTranscriptResult {
    for (const g of this.groups) {
      if (!g.completed) {
        return {
          ok: false,
          reason: 'incomplete_group_present',
          bytes: 0,
        };
      }
    }

    const buildMessages = (digest: string | null, retained: readonly TurnGroup[]): unknown[] => {
      const msgs: unknown[] = [...baseMessages];
      if (digest) {
        msgs.push({ role: 'system', content: digest });
      }
      for (const tg of retained) {
        msgs.push(...tg.messages);
      }
      return msgs;
    };

    if (!this.identity.allowHistoryTruncation) {
      const allTurnGroups: TurnGroup[] = this.groups.map((g) => ({
        id: g.id,
        kind: 'tool_call',
        step: g.step,
        tool: g.envelope.assistantMessage.tool_calls[0]?.function.name,
        call_id: g.envelope.assistantMessage.tool_calls[0]?.id,
        outcome: 'completed',
        pinned: true,
        messages: [g.envelope.assistantMessage, ...g.toolMessages],
      }));
      const messages = buildMessages(null, allTurnGroups);
      const bytes = measureRequestBytes(
        { model: this.identity.model, messages },
        options.responseHeadroomBytes ?? 0,
      );
      if (bytes > options.hardLimitBytes) {
        return { ok: false, reason: 'context_limit_exceeded', bytes };
      }
      return {
        ok: true,
        messages,
        bytes,
        digest: null,
        compactedGroups: 0,
      };
    }

    const lastIdx = this.groups.length - 1;
    const turnGroups: TurnGroup[] = this.groups.map((g, idx) => ({
      id: g.id,
      kind: 'tool_call',
      step: g.step,
      tool: g.envelope.assistantMessage.tool_calls[0]?.function.name,
      call_id: g.envelope.assistantMessage.tool_calls[0]?.id,
      outcome: 'completed',
      pinned: idx === lastIdx,
      messages: [g.envelope.assistantMessage, ...g.toolMessages],
    }));

    const compactor = new DigestCompactor({
      hardLimitBytes: options.hardLimitBytes,
      keepRecentGroups: options.keepRecentGroups ?? 2,
      responseHeadroomBytes: options.responseHeadroomBytes ?? 0,
    });

    const rendered = compactor.render(turnGroups, (digest, retained) => ({
      model: this.identity.model,
      messages: buildMessages(digest, retained),
    }));

    if (rendered.overflow) {
      return {
        ok: false,
        reason: 'context_limit_exceeded',
        bytes: rendered.bytes,
      };
    }

    const reqObj = rendered.request as { messages: unknown[] };
    return {
      ok: true,
      messages: reqObj.messages,
      bytes: rendered.bytes,
      digest: rendered.digest,
      compactedGroups: compactor.record.groupsCompacted,
    };
  }
}
