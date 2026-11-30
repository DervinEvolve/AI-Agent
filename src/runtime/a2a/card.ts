import { canonicalCardDigest } from './canonical';
import type { A2AAgentBinding } from './config';

/**
 * Version-neutral view of an agent card. Producing this view from the wire
 * card is the job of a per-version codec. No codec ships in this module,
 * because the card field names for a pinned A2A version have not been
 * confirmed from the first-party specification (see docs/a2a-client-88-status.md).
 */
export interface A2ACardView {
  /** Every service interface the card offers. */
  interfaces: { url: string; binding: string; protocolVersion?: string }[];
  /**
   * Normalised auth requirements: 'none', 'static_header', or any other
   * string for a scheme this slice does not support (e.g. OAuth).
   */
  requiredAuthSchemes: string[];
}

export type A2ACardReader = (card: unknown) => A2ACardView | null;

export type A2ACardDisableReason = 'a2a_card_drift' | 'a2a_auth_unsupported';

export type A2ACardValidation =
  | { ok: true; serviceUrl: string }
  | { ok: false; reason: A2ACardDisableReason; detail: string };

export interface ValidateAgentCardOptions {
  /** Per-version codec that reads the wire card. */
  reader: A2ACardReader;
  /** Binding name, in the reader's vocabulary, that the host pinned (the JSON-RPC binding). */
  pinnedBinding: string;
}

function sameOrigin(a: string, b: string): boolean {
  try {
    const left = new URL(a);
    const right = new URL(b);
    // URL.origin normalises default ports, so scheme, host and port are all compared.
    return left.origin === right.origin && left.origin !== 'null';
  } catch {
    return false;
  }
}

/**
 * Startup check of a fetched card against its host pin. Order matters: the
 * digest is checked before the card is interpreted at all, so an unpinned card
 * is never read. Card text is never returned (details are fixed codes).
 */
export function validateAgentCard(
  card: unknown,
  binding: A2AAgentBinding,
  options: ValidateAgentCardOptions,
): A2ACardValidation {
  let digest: string;
  try {
    digest = canonicalCardDigest(card);
  } catch {
    return { ok: false, reason: 'a2a_card_drift', detail: 'card_not_canonicalizable' };
  }
  if (digest !== binding.card_sha256) {
    return { ok: false, reason: 'a2a_card_drift', detail: 'digest_mismatch' };
  }

  let view: A2ACardView | null;
  try {
    view = options.reader(card);
  } catch {
    view = null;
  }
  if (!view || !Array.isArray(view.interfaces) || !Array.isArray(view.requiredAuthSchemes)) {
    return { ok: false, reason: 'a2a_card_drift', detail: 'card_shape_unreadable' };
  }

  const offered = view.interfaces.filter(
    (entry) =>
      entry.binding === options.pinnedBinding &&
      (entry.protocolVersion === undefined || entry.protocolVersion === binding.protocol_version),
  );
  const first = offered[0];
  if (!first) {
    return { ok: false, reason: 'a2a_card_drift', detail: 'binding_not_offered' };
  }
  for (const entry of offered) {
    if (typeof entry.url !== 'string' || !sameOrigin(entry.url, binding.origin)) {
      return { ok: false, reason: 'a2a_card_drift', detail: 'service_url_off_origin' };
    }
  }

  for (const scheme of view.requiredAuthSchemes) {
    if (scheme === 'none') continue;
    if (scheme === 'static_header' && binding.staticAuthHeader !== undefined) continue;
    return { ok: false, reason: 'a2a_auth_unsupported', detail: 'auth_scheme_unsupported' };
  }

  return { ok: true, serviceUrl: first.url };
}
