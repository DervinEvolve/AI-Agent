/**
 * cap_role_arbitration_126 - deterministic kernel.
 *
 * This module is the runtime-owned, non-LLM part of role arbitration: startup
 * validation, strict ballot parsing, the ordered arbiter rules, the revision
 * rule (3a/3b), the run-scoped refusal set keyed by an RFC 8785 argument
 * digest, the per-turn order decision, hold-unit settlement and the bounded
 * ArbitrationRecord.
 *
 * It performs no inference and no I/O. It is NOT mounted into AgentRuntime or
 * ToolRegistry.call; see docs/role-arbitration-126-status.md for why.
 */
import { createHash } from 'node:crypto';

// ---------------------------------------------------------------------------
// RFC 8785 (JCS) canonicalization and digests
// ---------------------------------------------------------------------------

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** RFC 8785 canonical JSON. Throws on values JSON cannot represent. */
export function canonicalizeJcs(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('jcs_non_finite_number');
    return JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) parts.push(canonicalizeJcs(item));
    return '[' + parts.join(',') + ']';
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value);
    // Default string comparison orders by UTF-16 code units, as RFC 8785 requires.
    entries.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
    const parts: string[] = [];
    for (const [key, item] of entries) {
      if (item === undefined) throw new Error('jcs_undefined_member');
      parts.push(JSON.stringify(key) + ':' + canonicalizeJcs(item));
    }
    return '{' + parts.join(',') + '}';
  }
  throw new Error('jcs_unsupported_type');
}

export function jcsArgsDigest(args: unknown): string {
  return sha256Hex(canonicalizeJcs(args));
}

export function roleInstructionDigest(instruction: string): string {
  return sha256Hex(instruction);
}

// ---------------------------------------------------------------------------
// Configuration and startup validation
// ---------------------------------------------------------------------------

export type TriggerSignal =
  | 'final_answer_candidate'
  | 'non_idempotent_tool_candidate'
  | 'recovery_slot_open'
  | 'first_action_after_stall_notice';

/** Closed list, in the fixed order used to name the trigger in a record. */
export const TRIGGER_SIGNALS: readonly TriggerSignal[] = Object.freeze([
  'final_answer_candidate',
  'non_idempotent_tool_candidate',
  'recovery_slot_open',
  'first_action_after_stall_notice',
]);

export const MAX_ROLE_INSTRUCTION_CHARS = 1200;
export const DEFAULT_MAX_ARBITRATIONS_PER_RUN = 3;
export const HARD_MAX_ARBITRATIONS_PER_RUN = 8;
export const DEFAULT_BALLOT_MAX_TOKENS = 512;
export const HARD_BALLOT_MAX_TOKENS = 4096;
export const MAX_BALLOT_BODY_BYTES = 4096;
export const MAX_CONCERNS = 3;
export const MAX_CONCERN_CHARS = 240;
export const MAX_SUGGESTION_CHARS = 400;
export const QUORUM = 2;

/** Mounts that are startup-rejected alongside arbitration (first slice). */
export const REJECTED_CO_MOUNTS: readonly string[] = Object.freeze([
  'cap_answer_self_review_33',
  'cap_claim_support_68',
  'cap_adaptive_effort_72',
  'cap_semantic_compaction_74',
  'cap_structured_deliberation_76',
  'cap_verifier_repair_78',
  'cap_test_synthesis_79',
  'cap_structured_output_80',
  'cap_goal_planner_83',
  'cap_diff_review_98',
  'cap_held_candidate_pipeline_101',
  'cap_reserved_wrapup_102',
  'cap_parallel_tool_dispatch_48',
  'cap_model_router_50',
]);

/**
 * Interceptors known to be compatible. Empty: no inference-producing
 * interceptor on main was inspected for this slice, so every mounted
 * interceptor is rejected.
 */
export const COMPATIBILITY_MANIFEST: readonly string[] = Object.freeze([]);

export interface RoleSpec {
  role_id: string;
  instruction: string;
  digest: string;
}

export interface RoleArbitrationConfig {
  enabled?: boolean;
  panel?: readonly RoleSpec[];
  triggers?: readonly string[];
  maxArbitrationsPerRun?: number;
  ballotMaxTokens?: number;
}

export type RuntimeMode = 'single' | 'durable' | 'session' | 'composed' | 'child' | 'worker';

/** Facts about the host runtime that the host must state at startup. */
export interface StartupEnvironment {
  admissionOwnerMultiCallHold: boolean;
  rawEnvelopeRetention: boolean;
  mountedInterceptors: readonly string[];
  delegationMounted: boolean;
  ifcEnabled: boolean;
  ifcNonStoreIngestSeam: boolean;
  mode: RuntimeMode;
}

export interface FrozenArbitrationConfig {
  readonly panel: readonly RoleSpec[];
  readonly panelDigest: string;
  readonly triggers: readonly TriggerSignal[];
  readonly maxArbitrationsPerRun: number;
  readonly ballotMaxTokens: number;
  /** panel size + one revision. */
  readonly holdUnits: number;
}

function startupError(code: string): Error {
  return new Error('role_arbitration_startup: ' + code);
}

function toTriggerSignal(name: string): TriggerSignal | null {
  for (const signal of TRIGGER_SIGNALS) {
    if (signal === name) return signal;
  }
  return null;
}

export function panelDigest(panel: readonly RoleSpec[]): string {
  return sha256Hex(
    canonicalizeJcs(panel.map((role) => ({ role_id: role.role_id, digest: role.digest }))),
  );
}

/**
 * Validates and freezes the configuration. Absent or `enabled: false` returns
 * null without inspecting anything else. Throws `role_arbitration_startup: <code>`.
 */
export function mountRoleArbitration(
  config: RoleArbitrationConfig | undefined,
  env: StartupEnvironment,
): FrozenArbitrationConfig | null {
  if (config === undefined || config.enabled !== true) return null;

  if (env.mode !== 'single') throw startupError('mode_rejected:' + env.mode);
  if (env.delegationMounted) throw startupError('delegation_mount_rejected');
  if (!env.admissionOwnerMultiCallHold) throw startupError('admission_owner_hold_unavailable');
  if (!env.rawEnvelopeRetention) throw startupError('raw_envelope_retention_unavailable');
  if (env.ifcEnabled && !env.ifcNonStoreIngestSeam) throw startupError('ifc_ingest_seam_unavailable');
  for (const name of env.mountedInterceptors) {
    if (REJECTED_CO_MOUNTS.includes(name)) throw startupError('co_mount_rejected:' + name);
    if (!COMPATIBILITY_MANIFEST.includes(name)) throw startupError('interceptor_not_in_manifest:' + name);
  }

  const panel = config.panel ?? [];
  if (panel.length !== 2 && panel.length !== 3) throw startupError('panel_size');
  const ids = new Set<string>();
  const digests = new Set<string>();
  const frozenPanel: RoleSpec[] = [];
  for (const role of panel) {
    if (typeof role.role_id !== 'string' || role.role_id.length === 0) throw startupError('role_id');
    if (typeof role.instruction !== 'string' || role.instruction.length === 0) {
      throw startupError('role_instruction_empty');
    }
    if (role.instruction.length > MAX_ROLE_INSTRUCTION_CHARS) throw startupError('role_instruction_too_long');
    if (role.digest !== roleInstructionDigest(role.instruction)) throw startupError('role_digest_mismatch');
    if (ids.has(role.role_id)) throw startupError('duplicate_role_id');
    if (digests.has(role.digest)) throw startupError('duplicate_role_digest');
    ids.add(role.role_id);
    digests.add(role.digest);
    frozenPanel.push(
      Object.freeze({ role_id: role.role_id, instruction: role.instruction, digest: role.digest }),
    );
  }

  const chosen = new Set<TriggerSignal>();
  for (const name of config.triggers ?? []) {
    const signal = toTriggerSignal(name);
    if (signal === null) throw startupError('unknown_trigger:' + String(name));
    chosen.add(signal);
  }
  const triggers = TRIGGER_SIGNALS.filter((signal) => chosen.has(signal));

  const max = config.maxArbitrationsPerRun ?? DEFAULT_MAX_ARBITRATIONS_PER_RUN;
  if (!Number.isInteger(max) || max < 1 || max > HARD_MAX_ARBITRATIONS_PER_RUN) {
    throw startupError('max_arbitrations_per_run');
  }
  const ballotMaxTokens = config.ballotMaxTokens ?? DEFAULT_BALLOT_MAX_TOKENS;
  if (!Number.isInteger(ballotMaxTokens) || ballotMaxTokens < 1 || ballotMaxTokens > HARD_BALLOT_MAX_TOKENS) {
    throw startupError('ballot_max_tokens');
  }

  return Object.freeze({
    panel: Object.freeze(frozenPanel),
    panelDigest: panelDigest(frozenPanel),
    triggers: Object.freeze(triggers),
    maxArbitrationsPerRun: max,
    ballotMaxTokens,
    holdUnits: frozenPanel.length + 1,
  });
}

// ---------------------------------------------------------------------------
// Strict JSON (duplicate keys and trailing text are distinguishable failures)
// ---------------------------------------------------------------------------

type StrictFailure = 'malformed_json' | 'duplicate_keys' | 'trailing_text';

type StrictValue = null | boolean | number | string | StrictValue[] | Map<string, StrictValue>;

class StrictJsonError extends Error {
  readonly reason: StrictFailure;
  constructor(reason: StrictFailure) {
    super(reason);
    this.reason = reason;
  }
}

const MAX_JSON_DEPTH = 8;

class StrictParser {
  private pos = 0;
  constructor(private readonly text: string) {}

  done(): boolean {
    return this.pos >= this.text.length;
  }

  ws(): void {
    for (;;) {
      const c = this.text.charAt(this.pos);
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') this.pos++;
      else return;
    }
  }

  private fail(): never {
    throw new StrictJsonError('malformed_json');
  }

  private literal(word: string): void {
    if (this.text.startsWith(word, this.pos)) this.pos += word.length;
    else this.fail();
  }

  private str(): string {
    let i = this.pos + 1;
    for (;;) {
      const c = this.text.charAt(i);
      if (c === '') this.fail();
      if (c === '\\') i += 2;
      else if (c === '"') break;
      else i++;
    }
    const raw = this.text.slice(this.pos, i + 1);
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch {
      this.fail();
    }
    if (typeof decoded !== 'string') this.fail();
    this.pos = i + 1;
    return decoded;
  }

  value(depth: number): StrictValue {
    if (depth > MAX_JSON_DEPTH) this.fail();
    const c = this.text.charAt(this.pos);
    if (c === '{') {
      this.pos++;
      const map = new Map<string, StrictValue>();
      this.ws();
      if (this.text.charAt(this.pos) === '}') {
        this.pos++;
        return map;
      }
      for (;;) {
        this.ws();
        if (this.text.charAt(this.pos) !== '"') this.fail();
        const key = this.str();
        if (map.has(key)) throw new StrictJsonError('duplicate_keys');
        this.ws();
        if (this.text.charAt(this.pos) !== ':') this.fail();
        this.pos++;
        this.ws();
        map.set(key, this.value(depth + 1));
        this.ws();
        const sep = this.text.charAt(this.pos);
        this.pos++;
        if (sep === ',') continue;
        if (sep === '}') return map;
        this.fail();
      }
    }
    if (c === '[') {
      this.pos++;
      const items: StrictValue[] = [];
      this.ws();
      if (this.text.charAt(this.pos) === ']') {
        this.pos++;
        return items;
      }
      for (;;) {
        this.ws();
        items.push(this.value(depth + 1));
        this.ws();
        const sep = this.text.charAt(this.pos);
        this.pos++;
        if (sep === ',') continue;
        if (sep === ']') return items;
        this.fail();
      }
    }
    if (c === '"') return this.str();
    if (c === 't') {
      this.literal('true');
      return true;
    }
    if (c === 'f') {
      this.literal('false');
      return false;
    }
    if (c === 'n') {
      this.literal('null');
      return null;
    }
    const re = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
    re.lastIndex = this.pos;
    const m = re.exec(this.text);
    if (m === null) this.fail();
    this.pos += m[0].length;
    return Number(m[0]);
  }
}

function parseStrict(text: string): { ok: true; value: StrictValue } | { ok: false; reason: StrictFailure } {
  const parser = new StrictParser(text);
  try {
    parser.ws();
    const value = parser.value(0);
    parser.ws();
    if (!parser.done()) return { ok: false, reason: 'trailing_text' };
    return { ok: true, value };
  } catch (e) {
    if (e instanceof StrictJsonError) return { ok: false, reason: e.reason };
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Ballots
// ---------------------------------------------------------------------------

export type Verdict = 'endorse' | 'object' | 'alternative';

export type AbstainReason =
  | 'malformed_json'
  | 'duplicate_keys'
  | 'trailing_text'
  | 'over_size'
  | 'unknown_verdict'
  | 'tool_calls_present'
  | 'adapter_error'
  | 'not_sent';

export type BallotOutcome =
  | { kind: 'vote'; verdict: Verdict; concerns: string[]; suggestion?: string }
  | { kind: 'abstain'; reason: AbstainReason };

export interface BallotResponse {
  /** Raw assistant text of the ballot response. */
  content: string;
  /** True when the response carried any tool_calls. */
  hasToolCalls: boolean;
  /** True when the adapter failed (with known usage). */
  adapterError?: boolean;
}

function abstain(reason: AbstainReason): BallotOutcome {
  return { kind: 'abstain', reason };
}

/**
 * Parses one ballot. Anything that is not exactly the strict ballot shape
 * abstains. The suggestion is returned as prose only; nothing in this module
 * decodes it as an action.
 */
export function parseBallot(response: BallotResponse): BallotOutcome {
  if (response.adapterError === true) return abstain('adapter_error');
  if (response.hasToolCalls) return abstain('tool_calls_present');
  if (Buffer.byteLength(response.content, 'utf8') > MAX_BALLOT_BODY_BYTES) return abstain('over_size');

  const parsed = parseStrict(response.content);
  if (!parsed.ok) return abstain(parsed.reason);
  const root = parsed.value;
  if (!(root instanceof Map)) return abstain('malformed_json');
  for (const key of root.keys()) {
    if (key !== 'verdict' && key !== 'concerns' && key !== 'suggestion') return abstain('malformed_json');
  }

  const rawVerdict = root.get('verdict');
  let verdict: Verdict;
  if (rawVerdict === 'endorse' || rawVerdict === 'object' || rawVerdict === 'alternative') verdict = rawVerdict;
  else return abstain('unknown_verdict');

  const rawConcerns = root.get('concerns');
  if (!Array.isArray(rawConcerns)) return abstain('malformed_json');
  if (rawConcerns.length > MAX_CONCERNS) return abstain('over_size');
  const concerns: string[] = [];
  for (const item of rawConcerns) {
    if (typeof item !== 'string') return abstain('malformed_json');
    if (item.length > MAX_CONCERN_CHARS) return abstain('over_size');
    concerns.push(item);
  }

  if (!root.has('suggestion')) return { kind: 'vote', verdict, concerns };
  const suggestion = root.get('suggestion');
  if (typeof suggestion !== 'string') return abstain('malformed_json');
  if (suggestion.length > MAX_SUGGESTION_CHARS) return abstain('over_size');
  return { kind: 'vote', verdict, concerns, suggestion };
}

// ---------------------------------------------------------------------------
// Arbiter (rules 1-3)
// ---------------------------------------------------------------------------

export type ArbiterRule = '1_inconclusive' | '2_commit_original' | '3_revise';

export interface ArbiterDecision {
  V: number;
  O: number;
  rule: ArbiterRule;
  decision: 'commit_original' | 'revise';
}

/** Deterministic vote. Rules are evaluated in order; the first match wins. */
export function arbitrate(ballots: readonly BallotOutcome[]): ArbiterDecision {
  if (ballots.length !== 2 && ballots.length !== 3) throw new Error('role_arbitration: panel_size');
  let V = 0;
  let O = 0;
  for (const ballot of ballots) {
    if (ballot.kind !== 'vote') continue;
    V++;
    if (ballot.verdict === 'object' || ballot.verdict === 'alternative') O++;
  }
  if (V < QUORUM) return { V, O, rule: '1_inconclusive', decision: 'commit_original' };
  if (O < QUORUM) return { V, O, rule: '2_commit_original', decision: 'commit_original' };
  return { V, O, rule: '3_revise', decision: 'revise' };
}

// ---------------------------------------------------------------------------
// Candidates, refusal set, revision rule (3a / 3b)
// ---------------------------------------------------------------------------

export type CandidateFacts =
  | { kind: 'final_answer' }
  | { kind: 'plan_revision' }
  | { kind: 'tool_call'; tool_name: string; args: unknown; registered: boolean; idempotent: boolean };

export interface RefusalEntry {
  tool_name: string;
  args_digest: string;
}

function isEffectful(candidate: CandidateFacts): boolean {
  return candidate.kind === 'tool_call' && candidate.registered && !candidate.idempotent;
}

function refusalEntry(tool_name: string, args: unknown): RefusalEntry {
  return { tool_name, args_digest: jcsArgsDigest(args) };
}

/** Run-scoped, append-only. There is deliberately no way to remove an entry. */
export class RefusalSet {
  private readonly keys = new Set<string>();
  private readonly list: RefusalEntry[] = [];

  private static key(entry: RefusalEntry): string {
    return entry.tool_name + '\u0000' + entry.args_digest;
  }

  addEntry(entry: RefusalEntry): void {
    const key = RefusalSet.key(entry);
    if (this.keys.has(key)) return;
    this.keys.add(key);
    this.list.push({ tool_name: entry.tool_name, args_digest: entry.args_digest });
  }

  add(tool_name: string, args: unknown): void {
    this.addEntry(refusalEntry(tool_name, args));
  }

  has(tool_name: string, args: unknown): boolean {
    return this.keys.has(RefusalSet.key(refusalEntry(tool_name, args)));
  }

  get size(): number {
    return this.list.length;
  }

  entries(): RefusalEntry[] {
    return this.list.map((e) => ({ tool_name: e.tool_name, args_digest: e.args_digest }));
  }
}

export type RevisionOutcome =
  | { kind: 'valid'; action: CandidateFacts }
  | { kind: 'invalid' }
  | { kind: 'adapter_error' }
  | { kind: 'context_overflow' };

export type RevisionRule = '3a_withhold' | '3a_commit_revision' | '3b_revision_blocked';

export interface RevisionDecision {
  rule: RevisionRule;
  /** Entries the runtime must add to the refusal set (withhold only). */
  refusal_entries: RefusalEntry[];
  /** True when no revision request was sent (it would not fit). */
  revision_sent: boolean;
}

/** Applies rule 3a / 3b. Only valid after `arbitrate` returned `3_revise`. */
export function resolveRevision(
  original: CandidateFacts,
  vote: ArbiterDecision,
  revision: RevisionOutcome,
): RevisionDecision {
  if (vote.rule !== '3_revise') throw new Error('role_arbitration: revision_without_rule_3');
  if (revision.kind !== 'valid') {
    return {
      rule: '3b_revision_blocked',
      refusal_entries: [],
      revision_sent: revision.kind !== 'context_overflow',
    };
  }
  const action = revision.action;
  if (
    original.kind === 'tool_call' &&
    isEffectful(original) &&
    vote.O === vote.V &&
    action.kind === 'tool_call' &&
    isEffectful(action)
  ) {
    return {
      rule: '3a_withhold',
      refusal_entries: [
        refusalEntry(original.tool_name, original.args),
        refusalEntry(action.tool_name, action.args),
      ],
      revision_sent: true,
    };
  }
  return { rule: '3a_commit_revision', refusal_entries: [], revision_sent: true };
}

// ---------------------------------------------------------------------------
// Per-turn order
// ---------------------------------------------------------------------------

export interface TurnFacts {
  candidate: CandidateFacts;
  /** True when the candidate is the registered recall tool. */
  isRecallTool: boolean;
  /** True when this candidate is itself a revision response. */
  isRevision: boolean;
  recoverySlotOpen: boolean;
  firstActionAfterStallNotice: boolean;
}

/** First frozen signal that matches, or null. Recall and revisions never match. */
export function matchTrigger(frozen: readonly TriggerSignal[], facts: TurnFacts): TriggerSignal | null {
  if (facts.isRecallTool || facts.isRevision) return null;
  for (const signal of TRIGGER_SIGNALS) {
    if (!frozen.includes(signal)) continue;
    if (signal === 'final_answer_candidate' && facts.candidate.kind === 'final_answer') return signal;
    if (signal === 'non_idempotent_tool_candidate' && isEffectful(facts.candidate)) return signal;
    if (signal === 'recovery_slot_open' && facts.recoverySlotOpen) return signal;
    if (signal === 'first_action_after_stall_notice' && facts.firstActionAfterStallNotice) return signal;
  }
  return null;
}

export type TurnPlan =
  | { step: 'gate_refusal' }
  | { step: 'run_panel'; trigger: TriggerSignal }
  | {
      step: 'commit_original';
      reason: 'no_trigger' | 'cap_exhausted' | 'skipped_context' | 'skipped_budget';
      trigger: TriggerSignal | null;
      /** The original is an effectful call that commits without panel review. */
      unreviewed_effectful_commit: boolean;
    };

export interface TurnPorts {
  /** Every panel request, including the candidate, fits the context window. */
  panelRequestsFit: () => boolean;
  /** All-or-none hold for panel_size + 1 inference calls. */
  acquireHold: () => boolean;
}

/**
 * Order: refusal set first (cap exhaustion does not bypass it), then trigger,
 * arbitration cap, context fit, hold. Ports are called lazily and at most
 * once, so a hold is only requested when a panel would otherwise run.
 */
export function planTurn(
  config: FrozenArbitrationConfig,
  refusals: RefusalSet,
  arbitrationsUsed: number,
  facts: TurnFacts,
  ports: TurnPorts,
): TurnPlan {
  const candidate = facts.candidate;
  if (candidate.kind === 'tool_call' && refusals.has(candidate.tool_name, candidate.args)) {
    return { step: 'gate_refusal' };
  }
  const effectful = isEffectful(candidate);
  const trigger = matchTrigger(config.triggers, facts);
  if (trigger === null) {
    return { step: 'commit_original', reason: 'no_trigger', trigger, unreviewed_effectful_commit: effectful };
  }
  if (arbitrationsUsed >= config.maxArbitrationsPerRun) {
    return { step: 'commit_original', reason: 'cap_exhausted', trigger, unreviewed_effectful_commit: effectful };
  }
  if (!ports.panelRequestsFit()) {
    return { step: 'commit_original', reason: 'skipped_context', trigger, unreviewed_effectful_commit: effectful };
  }
  if (!ports.acquireHold()) {
    return { step: 'commit_original', reason: 'skipped_budget', trigger, unreviewed_effectful_commit: effectful };
  }
  return { step: 'run_panel', trigger };
}

// ---------------------------------------------------------------------------
// Hold settlement
// ---------------------------------------------------------------------------

export interface HoldSettlement {
  held: number;
  consumed: number;
  released: number;
}

/**
 * Units of the panel_size + 1 hold that return to the owner. Only calls that
 * were never started are released; a started call (including a failed one or
 * one with unknown usage) keeps its unit. This is bookkeeping for the record,
 * not an admission owner.
 */
export function settleHold(panelSize: number, ballotsStarted: number, revisionStarted: boolean): HoldSettlement {
  if (panelSize !== 2 && panelSize !== 3) throw new Error('role_arbitration: panel_size');
  if (!Number.isInteger(ballotsStarted) || ballotsStarted < 0 || ballotsStarted > panelSize) {
    throw new Error('role_arbitration: ballots_started');
  }
  if (revisionStarted && ballotsStarted !== panelSize) {
    throw new Error('role_arbitration: revision_before_panel_complete');
  }
  const held = panelSize + 1;
  const consumed = ballotsStarted + (revisionStarted ? 1 : 0);
  return { held, consumed, released: held - consumed };
}

// ---------------------------------------------------------------------------
// Record
// ---------------------------------------------------------------------------

export type RecordRule =
  | ArbiterRule
  | RevisionRule
  | 'skipped_context'
  | 'skipped_budget'
  | 'cap_exhausted';

export interface ArbitrationRecord {
  readonly trigger: TriggerSignal | null;
  readonly panel_digest: string;
  readonly roles: readonly { role_id: string; verdict: Verdict | null; abstain_reason: AbstainReason | null }[];
  readonly V: number;
  readonly O: number;
  readonly rule: RecordRule;
  readonly note: 'arbitration_inconclusive' | 'revision_blocked' | null;
  readonly calls_used: number;
  readonly units_released: number;
  /** An effectful original was committed without a quorum reviewing it. */
  readonly unreviewed_effectful_commit: boolean;
  /** Host metadata only: never a ToolResult, never citable, never pinned. */
  readonly citable: false;
  readonly pinned: false;
}

export interface RecordInput {
  config: FrozenArbitrationConfig;
  trigger: TriggerSignal | null;
  original: CandidateFacts;
  /** One outcome per panel role, in panel order; empty when no panel ran. */
  ballots: readonly BallotOutcome[];
  rule: RecordRule;
  settlement: HoldSettlement | null;
}

/** Bounded record: verdicts and abstain reasons only, never ballot text. */
export function buildArbitrationRecord(input: RecordInput): ArbitrationRecord {
  const ballots = input.ballots;
  if (ballots.length !== 0 && ballots.length !== input.config.panel.length) {
    throw new Error('role_arbitration: ballot_count');
  }
  let V = 0;
  let O = 0;
  const roles = input.config.panel.map((role, i) => {
    const ballot = ballots[i];
    if (ballot === undefined) return { role_id: role.role_id, verdict: null, abstain_reason: null };
    if (ballot.kind === 'abstain') return { role_id: role.role_id, verdict: null, abstain_reason: ballot.reason };
    V++;
    if (ballot.verdict !== 'endorse') O++;
    return { role_id: role.role_id, verdict: ballot.verdict, abstain_reason: null };
  });
  const rule = input.rule;
  const committedOriginalUnreviewed =
    rule === '1_inconclusive' || rule === 'skipped_context' || rule === 'skipped_budget' || rule === 'cap_exhausted';
  return Object.freeze({
    trigger: input.trigger,
    panel_digest: input.config.panelDigest,
    roles: Object.freeze(roles.map((r) => Object.freeze(r))),
    V,
    O,
    rule,
    note:
      rule === '1_inconclusive' ? 'arbitration_inconclusive' : rule === '3b_revision_blocked' ? 'revision_blocked' : null,
    calls_used: input.settlement === null ? 0 : input.settlement.consumed,
    units_released: input.settlement === null ? 0 : input.settlement.released,
    unreviewed_effectful_commit: committedOriginalUnreviewed && isEffectful(input.original),
    citable: false,
    pinned: false,
  });
}
