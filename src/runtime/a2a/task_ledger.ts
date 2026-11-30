import { randomUUID } from 'node:crypto';
import { canonicalJson, sha256Hex } from './canonical';
import type { A2AAgentBinding, FrozenA2AClientConfig } from './config';

/**
 * Local, version-neutral task states. Mapping wire states to these names is
 * the per-version codec's job; nothing here knows a wire literal.
 */
export type A2ATaskState =
  | 'submitted'
  | 'working'
  | 'input_required'
  | 'auth_required'
  | 'completed'
  | 'failed'
  | 'canceled'
  | 'rejected'
  | 'unknown';

const TERMINAL: ReadonlySet<A2ATaskState> = new Set(['completed', 'failed', 'canceled', 'rejected']);
const FAILURE_LIKE: ReadonlySet<A2ATaskState> = new Set(['failed', 'canceled', 'rejected']);
const TASK_REF = /^rt_[1-9][0-9]{0,8}$/;

export function isTerminalA2AState(state: A2ATaskState): boolean {
  return TERMINAL.has(state);
}

/** Run-scoped record of one remote task. remoteTaskId is host-side only. */
export interface RemoteTaskRecord {
  task_ref: string;
  agent_id: string;
  remoteTaskId: string;
  textDigest: string;
  messageIds: string[];
  state: A2ATaskState;
  lastPollCallId: string | null;
  polls: number;
  messages: number;
}

export type A2ARefusalReason =
  | 'a2a_task_limit'
  | 'a2a_message_limit'
  | 'a2a_poll_limit'
  | 'a2a_unknown_task'
  | 'a2a_not_input_required'
  | 'a2a_agent_disabled'
  | 'a2a_agent_unreachable'
  | 'a2a_duplicate_after_failure'
  | 'authorization_denied';

export interface A2ARefusal {
  allowed: false;
  started: false;
  reason: A2ARefusalReason;
  detail?: string;
}

export interface A2APendingSend {
  allowed: true;
  kind: 'start' | 'reply';
  agent_id: string;
  origin: string;
  /** Runtime-minted; never model-supplied. */
  messageId: string;
  textDigest: string;
  /** Exact bytes the host authorizer must approve for purpose='a2a_message'. */
  canonicalBytes: Uint8Array;
  bytesDigest: string;
  /** True when the existing Approver must be asked (followUpSendTier='ask'). */
  requiresApproval: boolean;
  task_ref: string | null;
  remoteTaskId: string | null;
}

export interface A2APendingPoll {
  allowed: true;
  task_ref: string;
  agent_id: string;
  remoteTaskId: string;
}

export interface A2AEnvelope {
  remote_tasks: {
    task_ref: string;
    agent_id: string;
    state: A2ATaskState;
    last_poll_call_id: string | null;
    remote_task_open: boolean;
  }[];
  send_unknown: {
    agent_id: string;
    messageId_sha256: string;
    call_id: string;
    task_handle: null;
    note: string;
  }[];
  disabled_agents: { agent_id: string; reason: string }[];
}

interface AgentRunState {
  binding: Readonly<A2AAgentBinding>;
  disabledReason: string | null;
  notSent: number;
  blockedByUnknownSend: boolean;
  failedTextDigests: Set<string>;
}

function refuse(reason: A2ARefusalReason, detail?: string): A2ARefusal {
  return detail === undefined
    ? { allowed: false, started: false, reason }
    : { allowed: false, started: false, reason, detail };
}

/**
 * Admission and bookkeeping for A2A tool calls. Pure in-memory policy: it
 * performs no I/O. A transport reports what happened through the record*
 * methods; the ledger decides what may be dispatched next.
 */
export class A2ATaskLedger {
  private readonly config: FrozenA2AClientConfig;
  private readonly mintMessageId: () => string;
  private readonly agents = new Map<string, AgentRunState>();
  private readonly tasks = new Map<string, RemoteTaskRecord>();
  private readonly unknownSends: A2AEnvelope['send_unknown'] = [];
  private readonly deniedBytes = new Set<string>();
  private startsUsed = 0;
  private handleCounter = 0;
  private remoteOutputIngested = false;

  constructor(config: FrozenA2AClientConfig, mintMessageId: () => string = randomUUID) {
    this.config = config;
    this.mintMessageId = mintMessageId;
    for (const binding of config.agents) {
      this.agents.set(binding.agent_id, {
        binding,
        disabledReason: null,
        notSent: 0,
        blockedByUnknownSend: false,
        failedTextDigests: new Set(),
      });
    }
  }

  /** Startup only: a2a_card_drift, a2a_card_unreachable or a2a_auth_unsupported. */
  disableAgent(agentId: string, reason: string): void {
    const agent = this.agents.get(agentId);
    if (agent && agent.disabledReason === null) agent.disabledReason = reason;
  }

  hasIngestedRemoteOutput(): boolean {
    return this.remoteOutputIngested;
  }

  markRemoteOutputIngested(): void {
    this.remoteOutputIngested = true;
  }

  getTask(taskRef: string): RemoteTaskRecord | undefined {
    const record = this.tasks.get(taskRef);
    return record ? { ...record, messageIds: [...record.messageIds] } : undefined;
  }

  admitSend(args: { agent_id: string; text: string; task_ref?: string }): A2APendingSend | A2ARefusal {
    const agent = this.agents.get(args.agent_id);
    if (!agent) return refuse('a2a_agent_disabled', 'unknown_agent');
    if (agent.disabledReason !== null) return refuse('a2a_agent_disabled', agent.disabledReason);
    if (agent.blockedByUnknownSend) return refuse('a2a_agent_disabled', 'send_outcome_unknown');
    if (agent.notSent >= this.config.maxNotSentPerAgent) return refuse('a2a_agent_unreachable');
    if (typeof args.text !== 'string' || args.text.length === 0) {
      return refuse('a2a_message_limit', 'empty_text');
    }
    if (Buffer.byteLength(args.text, 'utf8') > this.config.maxMessageBytes) {
      return refuse('a2a_message_limit', 'message_bytes');
    }

    let textDigest: string;
    let canonical: string;
    try {
      textDigest = sha256Hex(canonicalJson(args.text));
      canonical = canonicalJson({
        agent_id: agent.binding.agent_id,
        origin: agent.binding.origin,
        task_binding: args.task_ref ?? null,
        text: args.text,
      });
    } catch {
      return refuse('a2a_message_limit', 'text_not_canonicalizable');
    }

    let kind: 'start' | 'reply' = 'start';
    let remoteTaskId: string | null = null;
    if (args.task_ref !== undefined) {
      kind = 'reply';
      const record = TASK_REF.test(String(args.task_ref)) ? this.tasks.get(args.task_ref) : undefined;
      if (!record || record.agent_id !== args.agent_id) return refuse('a2a_unknown_task');
      if (record.state !== 'input_required') return refuse('a2a_not_input_required');
      if (record.messages >= this.config.maxMessagesPerTask) {
        return refuse('a2a_message_limit', 'messages_per_task');
      }
      remoteTaskId = record.remoteTaskId;
    } else {
      if (this.startsUsed >= this.config.maxTasksPerRun) return refuse('a2a_task_limit');
      if (agent.failedTextDigests.has(textDigest)) return refuse('a2a_duplicate_after_failure');
    }

    const canonicalBytes = new TextEncoder().encode(canonical);
    const bytesDigest = sha256Hex(canonicalBytes);
    if (this.deniedBytes.has(bytesDigest)) return refuse('authorization_denied');

    return {
      allowed: true,
      kind,
      agent_id: agent.binding.agent_id,
      origin: agent.binding.origin,
      messageId: this.mintMessageId(),
      textDigest,
      canonicalBytes,
      bytesDigest,
      requiresApproval:
        this.config.followUpSendTier === 'ask' && (kind === 'reply' || this.remoteOutputIngested),
      task_ref: args.task_ref ?? null,
      remoteTaskId,
    };
  }

  /** Host authorizer said no: terminal for those exact bytes, nothing was written. */
  recordAuthorizationDenied(pending: A2APendingSend): A2ARefusal {
    this.deniedBytes.add(pending.bytesDigest);
    return refuse('authorization_denied');
  }

  /** Failure before any request byte was written: known, slot-exempt, bounded per agent. */
  recordNotSent(pending: A2APendingSend): { reason: 'a2a_not_sent'; agentUnreachable: boolean } {
    const agent = this.agents.get(pending.agent_id);
    if (!agent) return { reason: 'a2a_not_sent', agentUnreachable: true };
    agent.notSent += 1;
    return {
      reason: 'a2a_not_sent',
      agentUnreachable: agent.notSent >= this.config.maxNotSentPerAgent,
    };
  }

  /** Bytes may have been sent and the outcome is not known: never resent, agent blocked. */
  recordSendUnknown(pending: A2APendingSend, callId: string): void {
    const agent = this.agents.get(pending.agent_id);
    if (agent) agent.blockedByUnknownSend = true;
    if (pending.kind === 'start') {
      this.startsUsed += 1;
    } else if (pending.task_ref !== null) {
      const record = this.tasks.get(pending.task_ref);
      if (record) record.messages += 1;
    }
    this.unknownSends.push({
      agent_id: pending.agent_id,
      messageId_sha256: sha256Hex(pending.messageId),
      call_id: callId,
      task_handle: null,
      note: 'send outcome unknown; a remote task may exist',
    });
  }

  /**
   * A schema-valid response arrived. remoteTaskId null means the peer answered
   * with a message and no task: no handle is minted, but the start slot is used.
   */
  recordSendAccepted(
    pending: A2APendingSend,
    result: { remoteTaskId: string | null; state: A2ATaskState | null },
  ): { task_ref: string | null } {
    this.remoteOutputIngested = true;
    if (pending.kind === 'reply') {
      const record = pending.task_ref !== null ? this.tasks.get(pending.task_ref) : undefined;
      if (!record) return { task_ref: null };
      record.messages += 1;
      record.messageIds.push(pending.messageId);
      if (result.state !== null) this.setState(record, result.state);
      return { task_ref: record.task_ref };
    }
    this.startsUsed += 1;
    if (result.remoteTaskId === null) return { task_ref: null };
    this.handleCounter += 1;
    const record: RemoteTaskRecord = {
      task_ref: `rt_${this.handleCounter}`,
      agent_id: pending.agent_id,
      remoteTaskId: result.remoteTaskId,
      textDigest: pending.textDigest,
      messageIds: [pending.messageId],
      state: 'unknown',
      lastPollCallId: null,
      polls: 0,
      messages: 1,
    };
    this.tasks.set(record.task_ref, record);
    this.setState(record, result.state ?? 'unknown');
    return { task_ref: record.task_ref };
  }

  /** Admits one poll and counts the attempt (a poll that later times out still counts). */
  admitPoll(taskRef: unknown): A2APendingPoll | A2ARefusal {
    const record =
      typeof taskRef === 'string' && TASK_REF.test(taskRef) ? this.tasks.get(taskRef) : undefined;
    if (!record) return refuse('a2a_unknown_task');
    const agent = this.agents.get(record.agent_id);
    if (!agent || agent.disabledReason !== null) {
      return refuse('a2a_agent_disabled', agent?.disabledReason ?? 'unknown_agent');
    }
    if (record.polls >= this.config.maxPollsPerTask) return refuse('a2a_poll_limit');
    record.polls += 1;
    return {
      allowed: true,
      task_ref: record.task_ref,
      agent_id: record.agent_id,
      remoteTaskId: record.remoteTaskId,
    };
  }

  /** A poll returned a schema-valid task: record the remote-reported state. */
  recordPoll(taskRef: string, callId: string, state: A2ATaskState): void {
    const record = this.tasks.get(taskRef);
    if (!record) return;
    this.remoteOutputIngested = true;
    record.lastPollCallId = callId;
    this.setState(record, state);
  }

  /** Terminal envelope data, kept outside answer bytes. Contains no remote ids. */
  envelope(): A2AEnvelope {
    return {
      remote_tasks: [...this.tasks.values()].map((record) => ({
        task_ref: record.task_ref,
        agent_id: record.agent_id,
        state: record.state,
        last_poll_call_id: record.lastPollCallId,
        remote_task_open: !TERMINAL.has(record.state),
      })),
      send_unknown: this.unknownSends.map((entry) => ({ ...entry })),
      disabled_agents: [...this.agents.values()]
        .filter((agent) => agent.disabledReason !== null)
        .map((agent) => ({ agent_id: agent.binding.agent_id, reason: String(agent.disabledReason) })),
    };
  }

  private setState(record: RemoteTaskRecord, state: A2ATaskState): void {
    // A terminal task cannot restart; keep the first terminal report.
    if (TERMINAL.has(record.state)) return;
    record.state = state;
    if (FAILURE_LIKE.has(state)) {
      this.agents.get(record.agent_id)?.failedTextDigests.add(record.textDigest);
    }
  }
}
