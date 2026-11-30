import { canonicalJson, deepFreeze, sha256Hex } from './canonical';
import type { A2ATaskState } from './task_ledger';

/** Version-neutral part, as produced by a per-version codec. */
export type A2APartInput =
  | { kind: 'text'; text: string }
  | { kind: 'data'; data: unknown }
  | { kind: 'file'; name?: string; mediaType?: string };

export type A2AStoredPart =
  | { kind: 'text' | 'data'; text: string; incomplete: boolean }
  | { kind: 'file'; name: string | null; media_type: string | null; omitted: true };

export interface A2ASnapshot {
  call_id: string;
  task_ref: string;
  agent_id: string;
  state: A2ATaskState;
  artifacts: { artifact_id_sha256: string; parts: A2AStoredPart[] }[];
  snapshot_sha256: string;
}

/** Citation shape a2a_artifact. Offsets are UTF-16 code units, end exclusive. */
export interface A2AArtifactCitation {
  call_id: string;
  snapshot_sha256: string;
  artifact_index: number;
  part_index: number;
  char_start: number;
  char_end: number;
}

export type A2ACitationResult =
  | {
      valid: true;
      /** The only statement such a citation supports. */
      supports: string;
      superseded_by_later_poll: boolean;
      claim_support: 'support_shape_unavailable';
    }
  | { valid: false; reason: string };

export type A2AReadResult =
  | { found: false; reason: string }
  | {
      found: true;
      snapshot_sha256: string;
      text: string;
      char_start: number;
      char_end: number;
      total_chars: number;
      incomplete: boolean;
      has_more: boolean;
    };

export const A2A_READ_LIMIT_MAX = 4096;

function cutUtf8(text: string, maxBytes: number): string {
  let used = 0;
  let end = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (used + size > maxBytes) break;
    used += size;
    end += ch.length;
  }
  return text.slice(0, end);
}

function isIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * Run-scoped immutable store: one snapshot per successful poll, keyed by that
 * poll's call_id. A later poll never rewrites an earlier snapshot. File parts
 * are recorded as omitted and nothing is fetched. No network access here.
 */
export class A2ASnapshotStore {
  private readonly maxArtifactBytes: number;
  private readonly snapshots = new Map<string, A2ASnapshot>();
  private readonly latestByTask = new Map<string, string>();
  private readonly exposed = new Map<string, [number, number][]>();

  constructor(maxArtifactBytesPerSnapshot: number) {
    this.maxArtifactBytes = maxArtifactBytesPerSnapshot;
  }

  put(input: {
    call_id: string;
    task_ref: string;
    agent_id: string;
    state: A2ATaskState;
    artifacts: { remoteArtifactId: string; parts: A2APartInput[] }[];
  }): A2ASnapshot {
    if (this.snapshots.has(input.call_id)) throw new Error('a2a_snapshot_exists');
    let budget = this.maxArtifactBytes;
    const artifacts = input.artifacts.map((artifact) => ({
      artifact_id_sha256: sha256Hex(String(artifact.remoteArtifactId)),
      parts: artifact.parts.map((part): A2AStoredPart => {
        if (part.kind === 'file') {
          return {
            kind: 'file',
            name: typeof part.name === 'string' ? part.name.slice(0, 256) : null,
            media_type: typeof part.mediaType === 'string' ? part.mediaType.slice(0, 128) : null,
            omitted: true,
          };
        }
        let text: string;
        let incomplete = false;
        if (part.kind === 'data') {
          try {
            text = canonicalJson(part.data);
          } catch {
            text = '';
            incomplete = true;
          }
        } else {
          text = String(part.text);
        }
        const bytes = Buffer.byteLength(text, 'utf8');
        if (bytes > budget) {
          text = cutUtf8(text, budget);
          incomplete = true;
          budget = 0;
        } else {
          budget -= bytes;
        }
        return { kind: part.kind, text, incomplete };
      }),
    }));
    const body = {
      call_id: input.call_id,
      task_ref: input.task_ref,
      agent_id: input.agent_id,
      state: input.state,
      artifacts,
    };
    const snapshot: A2ASnapshot = deepFreeze({
      ...body,
      snapshot_sha256: sha256Hex(canonicalJson(body)),
    });
    this.snapshots.set(snapshot.call_id, snapshot);
    this.latestByTask.set(snapshot.task_ref, snapshot.call_id);
    return snapshot;
  }

  get(callId: string): A2ASnapshot | undefined {
    return this.snapshots.get(callId);
  }

  /** call_id of the most recent snapshot for a task. */
  latestCallId(taskRef: string): string | undefined {
    return this.latestByTask.get(taskRef);
  }

  /** Paginated read of one stored part; the returned span becomes citable. */
  read(args: {
    call_id: string;
    artifact_index: number;
    part_index: number;
    offset?: number;
    limit?: number;
  }): A2AReadResult {
    const snapshot = this.snapshots.get(String(args.call_id));
    if (!snapshot) return { found: false, reason: 'a2a_unknown_snapshot' };
    if (!isIndex(args.artifact_index) || !isIndex(args.part_index)) {
      return { found: false, reason: 'a2a_unknown_part' };
    }
    const part = snapshot.artifacts[args.artifact_index]?.parts[args.part_index];
    if (!part) return { found: false, reason: 'a2a_unknown_part' };
    if (part.kind === 'file') return { found: false, reason: 'a2a_file_part_omitted' };
    const offset = args.offset ?? 0;
    const limit = args.limit ?? 1024;
    if (!isIndex(offset) || offset > part.text.length) {
      return { found: false, reason: 'a2a_offset_out_of_range' };
    }
    if (!isIndex(limit) || limit < 1 || limit > A2A_READ_LIMIT_MAX) {
      return { found: false, reason: 'a2a_limit_out_of_range' };
    }
    const end = Math.min(part.text.length, offset + limit);
    this.markExposed(snapshot.call_id, args.artifact_index, args.part_index, offset, end);
    return {
      found: true,
      snapshot_sha256: snapshot.snapshot_sha256,
      text: part.text.slice(offset, end),
      char_start: offset,
      char_end: end,
      total_chars: part.text.length,
      incomplete: part.incomplete,
      has_more: end < part.text.length,
    };
  }

  /** Records that [start, end) of a part was shown to the model (e.g. an a2a_get preview). */
  markExposed(callId: string, artifactIndex: number, partIndex: number, start: number, end: number): void {
    if (end <= start) return;
    const key = `${callId}/${artifactIndex}/${partIndex}`;
    const ranges = this.exposed.get(key) ?? [];
    ranges.push([start, end]);
    this.exposed.set(key, ranges);
  }

  validateCitation(citation: A2AArtifactCitation): A2ACitationResult {
    const snapshot = this.snapshots.get(String(citation.call_id));
    if (!snapshot) return { valid: false, reason: 'a2a_unknown_snapshot' };
    if (citation.snapshot_sha256 !== snapshot.snapshot_sha256) {
      return { valid: false, reason: 'a2a_snapshot_mismatch' };
    }
    if (!isIndex(citation.artifact_index) || !isIndex(citation.part_index)) {
      return { valid: false, reason: 'a2a_unknown_part' };
    }
    const part = snapshot.artifacts[citation.artifact_index]?.parts[citation.part_index];
    if (!part) return { valid: false, reason: 'a2a_unknown_part' };
    if (part.kind === 'file') return { valid: false, reason: 'a2a_file_part_omitted' };
    const start = citation.char_start;
    const end = citation.char_end;
    if (!isIndex(start) || !isIndex(end) || start >= end || end > part.text.length) {
      return { valid: false, reason: 'a2a_span_out_of_range' };
    }
    const key = `${snapshot.call_id}/${citation.artifact_index}/${citation.part_index}`;
    const ranges = [...(this.exposed.get(key) ?? [])].sort((a, b) => a[0] - b[0]);
    let covered = start;
    for (const [from, to] of ranges) {
      if (from > covered) break;
      covered = Math.max(covered, to);
      if (covered >= end) break;
    }
    if (covered < end) return { valid: false, reason: 'a2a_span_not_exposed' };
    return {
      valid: true,
      supports: `agent ${snapshot.agent_id} reported at poll ${snapshot.call_id}`,
      superseded_by_later_poll: this.latestByTask.get(snapshot.task_ref) !== snapshot.call_id,
      claim_support: 'support_shape_unavailable',
    };
  }
}
