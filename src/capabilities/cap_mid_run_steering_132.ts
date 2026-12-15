import { estimateTokens } from '../context/context_manager';
import { measureRequestBytes } from '../context/digest_compaction';

/**
 * cap_mid_run_steering_132 — non-destructive, principal-bound mid-run steering.
 *
 * This is the standalone first slice of the capability: a host-owned inbox with
 * submitter-idempotent receipts, a bounded FIFO queue, and an injection point
 * for an ordinary primary-turn request builder. It is deliberately lean: it
 * adds no inference, tool, dispatcher path, step charge, recovery charge,
 * ToolResult, call_id, exposure record, or citation.
 *
 * The runtime commits a dequeue only after the rendered request containing the
 * steering turn passes full request measurement and the optional
 * ContextManager-token fit check. If the turn cannot fit, it stays queued and
 * a bounded `never_fit` reason is recorded. Terminal publication is the
 * linearization point: queued messages not included before it are dropped and
 * the terminal envelope reports the undelivered count.
 */

export const STEERING_MAX_TEXT_BYTES = 6000;
export const DEFAULT_MAX_QUEUED = 4;
export const HARD_MAX_QUEUED = 8;
export const DEFAULT_MAX_DELIVERED = 8;
export const HARD_MAX_DELIVERED = 16;

export type SteeringPrincipal = string;
export type SteeringRunId = string;
export type SteeringMessageId = string;

export type SteeringDropReason = 'run_terminal' | 'aborted' | 'never_fit';

export type SteeringReceipt =
  | {
      status: 'queued';
      message_id: SteeringMessageId;
      queued_position: number;
    }
  | {
      status: 'included_in_request';
      message_id: SteeringMessageId;
      turn: number;
      sequence: number;
    }
  | {
      status: 'dropped';
      message_id: SteeringMessageId;
      reason: SteeringDropReason;
    };

export type SteeringSubmitErrorCode =
  | 'stale_run'
  | 'run_terminal'
  | 'aborted'
  | 'over_capacity'
  | 'max_delivered_reached'
  | 'too_long'
  | 'conflicting_message_id';

export type SteeringSubmitResult =
  | { ok: true; receipt: SteeringReceipt }
  | { ok: false; code: SteeringSubmitErrorCode; message: string };

export interface SteeringInboxOptions {
  /** Bounded 1..HARD_MAX_QUEUED. Defaults to DEFAULT_MAX_QUEUED. */
  maxQueued?: number;
  /** Bounded 1..HARD_MAX_DELIVERED. Defaults to DEFAULT_MAX_DELIVERED. */
  maxDelivered?: number;
}

export interface SteeringDropEnvelope {
  undeliveredCount: number;
  dropped: Array<{
    message_id: SteeringMessageId;
    reason: SteeringDropReason;
  }>;
}

/**
 * Read-only host-facing view of an inbox. The host owns the inbox; this is the
 * bounded surface that a run can present back to its host.
 */
export interface SteeringInboxState {
  principal: SteeringPrincipal;
  runId: SteeringRunId;
  state: 'running' | 'terminal' | 'aborted';
  queuedCount: number;
  deliveredCount: number;
  maxQueued: number;
  maxDelivered: number;
}

/**
 * The authenticated user turn produced at the primary-turn injection point.
 * Principal and run identity come from the host-bound inbox, never from
 * message content. `sequence` is the runtime-owned delivery position.
 */
export interface SteeringMessage {
  role: 'user';
  content: string;
  steering: {
    principal: SteeringPrincipal;
    run_id: SteeringRunId;
    message_id: SteeringMessageId;
    sequence: number;
  };
}

/**
 * Request builders for steering-aware mounts must render the delivered
 * steering turn in their returned request. A builder that ignores the turn
 * fails the startup preflight.
 */
export type SteeringRequestBuilder = (steering: SteeringMessage | null) => unknown;

export interface SteeringDeliveryPolicy {
  requestBuilder: SteeringRequestBuilder;
  /** Full request measurement, e.g. measureRequestBytes(request). */
  measureRequest: (request: unknown) => number;
  maxRequestBytes: number;
  /** Optional ContextManager token budget for the steering pin itself. */
  contextTokenBudget?: number;
}

export type SteeringDeliveryResult =
  | {
      kind: 'delivered';
      request: unknown;
      bytes: number;
      receipt: Extract<SteeringReceipt, { status: 'included_in_request' }>;
      message: SteeringMessage;
      turn: number;
      sequence: number;
    }
  | {
      kind: 'blocked_not_fit';
      message_id: SteeringMessageId;
      bytes: number;
      maxRequestBytes: number;
      contextTokenBudget?: number;
      tokenCost?: number;
    }
  | { kind: 'empty' }
  | { kind: 'terminal'; reason: 'run_terminal' | 'aborted' }
  | {
      kind: 'contract_violation';
      message_id: SteeringMessageId;
      error: string;
    };

interface QueuedSteering {
  messageId: SteeringMessageId;
  text: string;
  bytes: Buffer;
  receipt: SteeringReceipt;
  neverFit: boolean;
}

interface StoredReceipt {
  bytes: Buffer;
  receipt: SteeringReceipt;
}

function validateOptions(options: SteeringInboxOptions): void {
  if (options.maxQueued !== undefined) {
    const value = options.maxQueued;
    if (!Number.isInteger(value) || value < 1 || value > HARD_MAX_QUEUED) {
      throw new TypeError(`maxQueued must be an integer 1..${HARD_MAX_QUEUED}`);
    }
  }
  if (options.maxDelivered !== undefined) {
    const value = options.maxDelivered;
    if (!Number.isInteger(value) || value < 1 || value > HARD_MAX_DELIVERED) {
      throw new TypeError(`maxDelivered must be an integer 1..${HARD_MAX_DELIVERED}`);
    }
  }
}

function buildSteeringMessage(
  item: Pick<QueuedSteering, 'messageId' | 'text'>,
  principal: SteeringPrincipal,
  runId: SteeringRunId,
  sequence: number,
): SteeringMessage {
  return {
    role: 'user',
    content: item.text,
    steering: {
      principal,
      run_id: runId,
      message_id: item.messageId,
      sequence,
    },
  };
}

function getRequestMessages(request: unknown): readonly unknown[] | null {
  if (typeof request !== 'object' || request === null || Array.isArray(request)) {
    return null;
  }
  const candidate = request as { messages?: unknown };
  if (!Array.isArray(candidate.messages)) return null;
  return candidate.messages;
}

function deepEquivalent(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export class SteeringContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SteeringContractError';
  }
}

/**
 * Startup guard: a steering-aware request builder must render the exact
 * authenticated steering turn it is given. This is the co-mount rejection
 * seam; mounts that cannot honor the contract fail before the run starts.
 */
export function assertSteeringTurnRendered(
  steering: SteeringMessage,
  request: unknown,
): void {
  const messages = getRequestMessages(request);
  if (!messages) {
    throw new SteeringContractError(
      'steering request builder did not return a request with a messages array',
    );
  }
  const present = messages.some((message) => deepEquivalent(message, steering));
  if (!present) {
    throw new SteeringContractError(
      'steering request builder did not render the delivered steering turn',
    );
  }
}

/**
 * Preflights a request builder against the steering injection contract.
 * Throws SteeringContractError when the builder cannot render a given
 * steering turn.
 */
export function preflightSteeringRequestBuilder(
  builder: SteeringRequestBuilder,
): void {
  const sentinel: SteeringMessage = {
    role: 'user',
    content: '__steering_preflight__',
    steering: {
      principal: 'preflight-principal',
      run_id: 'preflight-run',
      message_id: 'preflight-message-id',
      sequence: 0,
    },
  };
  assertSteeringTurnRendered(sentinel, builder(sentinel));
}

/**
 * Host-owned, principal-bound, run-bound steering inbox.
 *
 * The queue is FIFO. `submit` is idempotent on the submitter-owned message_id:
 * the same bytes return the current receipt, while a conflicting reuse is
 * refused without changing run state.
 */
export class SteeringInbox {
  readonly principal: SteeringPrincipal;
  readonly runId: SteeringRunId;
  readonly maxQueued: number;
  readonly maxDelivered: number;

  private readonly queue: QueuedSteering[] = [];
  private readonly receipts = new Map<SteeringMessageId, StoredReceipt>();
  private state: 'running' | 'terminal' | 'aborted' = 'running';
  private deliveredCount = 0;
  private finalEnvelope: SteeringDropEnvelope | undefined;

  constructor(
    principal: SteeringPrincipal,
    runId: SteeringRunId,
    options: SteeringInboxOptions = {},
  ) {
    validateOptions(options);
    this.principal = principal;
    this.runId = runId;
    this.maxQueued = options.maxQueued ?? DEFAULT_MAX_QUEUED;
    this.maxDelivered = options.maxDelivered ?? DEFAULT_MAX_DELIVERED;
  }

  get status(): SteeringInboxState['state'] {
    return this.state;
  }

  get queuedCount(): number {
    return this.queue.length;
  }

  get deliveredCount(): number {
    return this.deliveredCount;
  }

  snapshot(): SteeringInboxState {
    return {
      principal: this.principal,
      runId: this.runId,
      state: this.state,
      queuedCount: this.queue.length,
      deliveredCount: this.deliveredCount,
      maxQueued: this.maxQueued,
      maxDelivered: this.maxDelivered,
    };
  }

  getReceipt(messageId: SteeringMessageId): SteeringReceipt | undefined {
    return this.receipts.get(messageId)?.receipt;
  }

  /**
   * Submit a steering message. The optional `runIdOverride` exists only for
   * stale-run detection by the host; normal callers use the bound run id.
   * It is never derived from message content.
   */
  submit(
    messageId: SteeringMessageId,
    text: string,
    runIdOverride: SteeringRunId = this.runId,
  ): SteeringSubmitResult {
    if (runIdOverride !== this.runId) {
      return {
        ok: false,
        code: 'stale_run',
        message: `steering inbox is bound to run ${this.runId}, not ${runIdOverride}`,
      };
    }

    if (this.state === 'terminal') {
      return {
        ok: false,
        code: 'run_terminal',
        message: 'this steering inbox has already published its terminal envelope',
      };
    }

    if (this.state === 'aborted') {
      return {
        ok: false,
        code: 'aborted',
        message: 'this steering inbox has been aborted',
      };
    }

    const bytes = Buffer.from(text, 'utf8');
    if (bytes.length > STEERING_MAX_TEXT_BYTES) {
      return {
        ok: false,
        code: 'too_long',
        message: `steering text is ${bytes.length} UTF-8 bytes; maximum is ${STEERING_MAX_TEXT_BYTES}`,
      };
    }

    const existing = this.receipts.get(messageId);
    if (existing) {
      if (!bytes.equals(existing.bytes)) {
        return {
          ok: false,
          code: 'conflicting_message_id',
          message: `message_id ${messageId} was already submitted with different bytes`,
        };
      }
      // Idempotent replay returns the current receipt, including a later
      // included_in_request or dropped receipt.
      return { ok: true, receipt: existing.receipt };
    }

    if (this.deliveredCount >= this.maxDelivered) {
      return {
        ok: false,
        code: 'max_delivered_reached',
        message: `per-run steering delivery limit ${this.maxDelivered} already reached`,
      };
    }

    if (this.queue.length >= this.maxQueued) {
      return {
        ok: false,
        code: 'over_capacity',
        message: `steering queue is full (${this.maxQueued})`,
      };
    }

    const item: QueuedSteering = {
      messageId,
      text,
      bytes,
      receipt: {
        status: 'queued',
        message_id: messageId,
        queued_position: this.queue.length,
      },
      neverFit: false,
    };
    this.queue.push(item);
    this.receipts.set(messageId, { bytes, receipt: item.receipt });
    return { ok: true, receipt: item.receipt };
  }

  /**
   * Injection point for one ordinary primary turn, after started dispatches
   * have settled and ToolResults are appended, and before the next primary
   * request is rendered. The host/runtime calls this with the current turn
   * number and a steering-aware request builder.
   *
   * Dequeue commits only after the rendered request passes full request
   * measurement and optional ContextManager-token fit. A non-fitting message
   * remains queued and is marked `neverFit`; at terminal publication it drops
   * with reason `never_fit`.
   */
  tryDeliverNext(
    policy: SteeringDeliveryPolicy,
    turn: number,
  ): SteeringDeliveryResult {
    if (this.state !== 'running') {
      return { kind: 'terminal', reason: this.state };
    }

    if (this.queue.length === 0) return { kind: 'empty' };

    const item = this.queue[0];
    const candidateSequence = this.deliveredCount + 1;
    const candidateMessage = buildSteeringMessage(
      item,
      this.principal,
      this.runId,
      candidateSequence,
    );

    let request: unknown;
    try {
      request = policy.requestBuilder(candidateMessage);
      assertSteeringTurnRendered(candidateMessage, request);
    } catch (error) {
      return {
        kind: 'contract_violation',
        message_id: item.messageId,
        error: (error instanceof Error ? error.message : String(error)).slice(0, 240),
      };
    }

    const bytes = policy.measureRequest(request);
    const tokenCost =
      policy.contextTokenBudget === undefined
        ? undefined
        : estimateTokens({ content: item.text });
    const fitsRequest = bytes <= policy.maxRequestBytes;
    const fitsContext =
      policy.contextTokenBudget === undefined ||
      (tokenCost !== undefined && tokenCost <= policy.contextTokenBudget);

    if (!fitsRequest || !fitsContext) {
      item.neverFit = true;
      return {
        kind: 'blocked_not_fit',
        message_id: item.messageId,
        bytes,
        maxRequestBytes: policy.maxRequestBytes,
        contextTokenBudget: policy.contextTokenBudget,
        tokenCost,
      };
    }

    this.queue.shift();
    this.deliveredCount += 1;
    const sequence = this.deliveredCount;
    const deliveredMessage = buildSteeringMessage(
      item,
      this.principal,
      this.runId,
      sequence,
    );
    const receipt: Extract<SteeringReceipt, { status: 'included_in_request' }> = {
      status: 'included_in_request',
      message_id: item.messageId,
      turn,
      sequence,
    };
    this.receipts.set(item.messageId, { bytes: item.bytes, receipt });

    return {
      kind: 'delivered',
      request,
      bytes,
      receipt,
      message: deliveredMessage,
      turn,
      sequence,
    };
  }

  /**
   * Terminal publication is the linearization point. Messages still queued
   * after this call are dropped and reported in the terminal envelope.
   */
  finalize(): SteeringDropEnvelope {
    if (this.state === 'terminal' && this.finalEnvelope) {
      return this.finalEnvelope;
    }
    if (this.state !== 'running') {
      return { undeliveredCount: 0, dropped: [] };
    }

    this.state = 'terminal';
    const dropped = this.queue.map((item) => {
      const reason: SteeringDropReason = item.neverFit ? 'never_fit' : 'run_terminal';
      const receipt: SteeringReceipt = {
        status: 'dropped',
        message_id: item.messageId,
        reason,
      };
      this.receipts.set(item.messageId, { bytes: item.bytes, receipt });
      return { message_id: item.messageId, reason };
    });
    this.queue.length = 0;
    this.finalEnvelope = {
      undeliveredCount: dropped.length,
      dropped,
    };
    return this.finalEnvelope;
  }

  /**
   * Aborts the inbox. Queued messages are dropped with `aborted`; no further
   * injection occurs.
   */
  abort(): SteeringDropEnvelope {
    if (this.state !== 'running') {
      return { undeliveredCount: 0, dropped: [] };
    }

    this.state = 'aborted';
    const dropped = this.queue.map((item) => {
      const receipt: SteeringReceipt = {
        status: 'dropped',
        message_id: item.messageId,
        reason: 'aborted',
      };
      this.receipts.set(item.messageId, { bytes: item.bytes, receipt });
      return { message_id: item.messageId, reason: 'aborted' as const };
    });
    this.queue.length = 0;
    return { undeliveredCount: dropped.length, dropped };
  }
}
