// ── Endpoint identity for custom relay models (#651) ────────────────────────
//
// Every custom relay is stored under platform = 'custom', so two relays that
// both offer `deepseek-v3.1` used to collapse into ONE `models` row: one
// enabled flag, one reliability/speed bucket, one binding anchor. Disabling the
// model because relay A was broken disabled it for relay B too, and relay A's
// timeouts dragged down the copy relay B served just fine (#619).
//
// The discriminator is `models.endpoint_scope`: the normalized base_url of the
// endpoint the row belongs to, '' for every catalog platform. Uniqueness is
// (platform, model_id, endpoint_scope), so catalog rows keep exactly their old
// (platform, model_id) semantics — '' is the same value for all of them — while
// two relays can each hold their own row for the same model id.
//
// Why base_url and not key_id: #640 settled that an endpoint is a base_url
// holding a POOL of credentials, and a model rotates across that pool. Keying
// identity on key_id would split one relay's model into one row per credential
// and undo that. Why a TEXT token and not a foreign key: the scope is opaque to
// everything except this module, so the per-key model groups of #657 can later
// refine it (`<base_url>#<group>`) without a second identity migration.

import { createHash } from 'crypto';
import type { Db } from '../db/types.js';

/** Trailing-slash-insensitive endpoint identity, matching how base_url is stored. */
export function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

/** The scope token for a custom endpoint; '' means "not endpoint-scoped". */
export function endpointScopeForBaseUrl(baseUrl: string | null | undefined): string {
  return baseUrl ? normalizeBaseUrl(baseUrl) : '';
}

/**
 * The scope a model bound to `keyId` belongs to. '' when the key is gone or
 * carries no base_url — a legacy custom row that predates per-endpoint binding
 * keeps the un-scoped identity it has always had, so nothing about it changes.
 */
export function endpointScopeOfKey(db: Db, keyId: number | null | undefined): string {
  if (keyId == null) return '';
  const row = db.prepare("SELECT base_url FROM api_keys WHERE id = ? AND platform = 'custom'")
    .get(keyId) as { base_url: string | null } | undefined;
  return endpointScopeForBaseUrl(row?.base_url);
}

function slugifyReadable(raw: string): string {
  const withoutScheme = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const slug = withoutScheme
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return slug || 'endpoint';
}

/**
 * A short, typable handle for a scope, used only for naming. The readable part
 * keeps the scheme + host/path, and a short hash of the exact normalized URL
 * makes distinct endpoints collision-resistant even when their slugified forms
 * coincide (http vs https, `a-b` vs `a--b`, trailing punctuation, etc.).
 * Derived purely from the scope, so it is stable — adding or removing OTHER
 * endpoints never renames an existing one.
 *
 *   https://relay-a.example.com/v1  →  https-relay-a.example.com-v1-<hash>
 *   http://127.0.0.1:11434/v1       →  http-127.0.0.1-11434-v1-<hash>
 */
export function endpointHandle(scope: string): string {
  const raw = scope.trim();
  const normalized = normalizeBaseUrl(raw);
  // Matching treats URL refs case-insensitively, so the handle hash must too;
  // otherwise case-variant scopes get distinct handles that exact-match the
  // same URL ref (#773).
  const hash = createHash('sha256').update(normalized.toLowerCase()).digest('hex').slice(0, 10);
  const schemeMatch = normalized.match(/^([a-z][a-z0-9+.-]*):\/\//i);
  const scheme = schemeMatch ? slugifyReadable(schemeMatch[1]) : '';
  const slug = slugifyReadable(normalized);
  return `${scheme ? `${scheme}-` : ''}${slug}-${hash}`;
}

/**
 * The bucket key for reliability/speed stats and the routing round-robin.
 * Unchanged (`platform:model_id`) for every catalog model and for un-scoped
 * legacy custom rows; endpoint-qualified only for rows that actually carry a
 * scope, so a single-endpoint install keeps its existing history verbatim.
 */
export function modelStatsKey(
  platform: string,
  modelId: string,
  endpointScope: string | null | undefined,
): string {
  return endpointScope ? `${platform}:${modelId}@${endpointScope}` : `${platform}:${modelId}`;
}

// The separator between a member id and its endpoint handle. '#' reads as a
// fragment and — unlike ':', '@' or '/' — does not occur in provider model ids.
export const ENDPOINT_ID_SEPARATOR = '#';

/**
 * The endpoint-qualified model id a client can send to pin ONE relay's copy:
 * `custom:deepseek-v3.1#<endpointHandle(endpoint_scope)>`. Null for rows with no scope,
 * whose plain `platform:model_id` member id is already unambiguous — which is
 * why a single-endpoint install never sees a qualified id anywhere.
 */
export function qualifiedModelMemberId(
  platform: string,
  modelId: string,
  endpointScope: string | null | undefined,
): string | null {
  if (!endpointScope) return null;
  return `${platform}:${modelId}${ENDPOINT_ID_SEPARATOR}${endpointHandle(endpointScope)}`;
}

/**
 * How strongly `requested` names this row's endpoint after the separator.
 *
 * 'exact' covers refs that cannot collide between distinct endpoints: a URL
 * with a scheme (case-insensitive normalized equality) or the scope's current
 * hash-qualified handle. 'legacy' covers the pre-#323 forms — a scheme-less
 * host/path or the old readable slug — which drop the scheme and collapse
 * punctuation, so one legacy ref can name several rows. Callers must only
 * accept a legacy match when it is unique across the rows being resolved.
 */
export function endpointRefMatchStrength(
  requested: string,
  endpointScope: string,
): 'exact' | 'legacy' | null {
  const ref = requested.trim();
  if (!ref || !endpointScope) return null;
  const scope = normalizeBaseUrl(endpointScope);
  // Compare the exact normalized URL (case-insensitively, as the old slug
  // comparison did), but only for refs that actually look like URLs (contain a
  // scheme): group labels are also compared against endpoint references, and a
  // label that happens to equal the scope string must not win over the
  // documented endpoint-handle precedence. Then compare against the scope's
  // handle directly — no syntactic "looks like a handle" shortcut, so a raw
  // URL that happens to resemble one can never be mistaken for a produced
  // handle.
  if (ref.includes('://')) {
    return normalizeBaseUrl(ref).toLowerCase() === scope.toLowerCase() ? 'exact' : null;
  }
  if (ref.toLowerCase() === endpointHandle(endpointScope).toLowerCase()) return 'exact';
  // Scheme-less host/path references (relay-a.example.com/v1) and old readable
  // slugs (relay-a.example.com-v1) still resolve, but only uniquely.
  const bareScope = scope.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const normalizedRef = normalizeBaseUrl(ref);
  if (normalizedRef.toLowerCase() === bareScope.toLowerCase()) return 'legacy';
  if (normalizedRef.toLowerCase() === slugifyReadable(endpointScope).toLowerCase()) return 'legacy';
  return null;
}

/**
 * Whether `requested` names this row's endpoint after the separator. Accepts
 * the handle or the raw base_url (with or without scheme / trailing slash), so
 * a user who pastes the endpoint URL they typed into the dashboard is right.
 */
export function endpointRefMatches(requested: string, endpointScope: string): boolean {
  return endpointRefMatchStrength(requested, endpointScope) !== null;
}

/**
 * The typable handle for an endpoint GROUP (#1176) — the operator's label run
 * through the same slug as endpoint handles, so `My Relays` is `my-relays`.
 * Used after the separator: `custom:deepseek-v3.1#my-relays`.
 */
export function groupHandle(label: string): string {
  return slugifyReadable(label);
}

/** Whether `requested` (after the separator) names the group `groupLabel`. */
export function groupRefMatches(requested: string, groupLabel: string | null | undefined): boolean {
  const ref = requested.trim();
  if (!ref || !groupLabel) return false;
  return groupHandle(ref) === groupHandle(groupLabel);
}
