import { getDb } from '../db/index.js';
import { normalizeBaseUrl } from '../lib/endpoint-scope.js';
import { parseModelScope, scopeAllows } from '../lib/model-scope.js';
import { checkMonthlyBudget } from './key-budget.js';
import {
  canMakeRequest,
  canUseProvider,
  canUseProviderMinute,
  canUseProviderTokens,
  canUseTokens,
  getProviderDailyTokenCap,
  isOnCooldown,
  providerDailyTokenCount,
} from './ratelimit.js';

/**
 * Global degraded-mode state machine (#904).
 *
 * When a large share of enabled providers fails at once, per-request probing
 * and bandit exploration just burn retry budget on dead routes. This module
 * tracks the healthy-provider ratio (driven by the scheduled health pass) and
 * flips the gateway into a degraded state once the ratio stays below a
 * threshold for a sustained period. While degraded, the router skips
 * exploration and sticks to the scored order of remaining healthy providers;
 * the health endpoint reports the state so operators can see it.
 *
 * Recovery is the mirror image: the ratio must stay at or above the threshold
 * for a sustained period before the gateway exits degraded mode, so a single
 * flickering pass doesn't flap the state.
 */

export type DegradationState = 'normal' | 'degraded';

export interface HealthSnapshot {
  /** Enabled providers that still have at least one usable key. */
  healthyProviders: number;
  /** Enabled providers with at least one key, usable or not. */
  totalProviders: number;
  /** healthyProviders / totalProviders, 1 when there are no providers. */
  ratio: number;
}

export interface DegradationStatus extends HealthSnapshot {
  state: DegradationState;
  /** ms since epoch when degraded mode was entered; null while normal. */
  degradedAt: number | null;
}

// Healthy keys are the ones the router can actually use. 'unknown' counts as
// healthy: an unprobed key is treated as usable until a probe says otherwise
// (the router does the same for skip/fallback decisions).
const HEALTHY_STATUSES = new Set(['healthy', 'unknown']);

function positiveEnv(raw: string | undefined, fallback: number, max?: number): number {
  if (raw !== undefined && raw.trim() !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0 && (max === undefined || n <= max)) return n;
  }
  return fallback;
}

// Sane ceilings so a typo cannot silently disable degraded mode: ratio must
// be a real fraction in [1%, 100%], min-providers cannot exceed the provider
// catalog by an order of magnitude, and graces are capped at 24 hours.
const MIN_DEGRADED_HEALTHY_RATIO = 0.01;
const MAX_DEGRADED_MIN_PROVIDERS = 1000;
const MAX_DEGRADED_GRACE_MS = 24 * 60 * 60 * 1000;

function ratioEnv(raw: string | undefined, fallback: number): number {
  if (raw !== undefined && raw.trim() !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= MIN_DEGRADED_HEALTHY_RATIO && n <= 1) return n;
  }
  return fallback;
}

// Fraction of providers that must remain healthy to stay out of degraded mode.
const DEGRADED_HEALTHY_RATIO = ratioEnv(process.env.DEGRADED_HEALTHY_RATIO, 0.5);
// Only meaningful when there are at least this many enabled providers — a
// single-provider deployment shouldn't flap degraded mode every outage.
const DEGRADED_MIN_PROVIDERS = positiveEnv(process.env.DEGRADED_MIN_PROVIDERS, 3, MAX_DEGRADED_MIN_PROVIDERS);
// How long the ratio must stay below the threshold before entering degraded
// mode, so a transient bad pass doesn't flip the gateway.
const DEGRADED_ENTRY_GRACE_MS = positiveEnv(process.env.DEGRADED_ENTRY_GRACE_MS, 60_000, MAX_DEGRADED_GRACE_MS);
// How long the ratio must stay at/above the threshold before exiting degraded
// mode. Longer than the entry grace: exiting prematurely re-enters quickly.
const DEGRADED_EXIT_GRACE_MS = positiveEnv(process.env.DEGRADED_EXIT_GRACE_MS, 120_000, MAX_DEGRADED_GRACE_MS);

interface State {
  state: DegradationState;
  degradedAt: number | null;
  /** ms since epoch the ratio first dropped below the threshold (streak start). */
  belowSince: number | null;
  /** ms since epoch the ratio first recovered to the threshold (streak start). */
  recoveredSince: number | null;
}

const state: State = {
  state: 'normal',
  degradedAt: null,
  belowSince: null,
  recoveredSince: null,
};

let lastSnapshot: HealthSnapshot | null = null;

interface KeyInfo {
  id: number;
  platform: string;
  status: string;
  base_url: string | null;
  model_scope_json: string | null;
}

interface ModelInfo {
  id: number;
  platform: string;
  model_id: string;
  enabled: number;
  rpm_limit: number | null;
  rpd_limit: number | null;
  tpm_limit: number | null;
  tpd_limit: number | null;
  key_id: number | null;
  endpoint_scope: string | null;
}

// Custom endpoints all share platform='custom' in api_keys/models, but each
// base_url is its own provider for degradation purposes (#666). Built-in
// platforms group by platform name.
function customProviderId(scope: string): string | null {
  return scope ? `custom:${scope}` : null;
}

function keyProviderId(key: KeyInfo): string {
  if (key.platform !== 'custom') return key.platform;
  return customProviderId(normalizeBaseUrl(key.base_url ?? '')) ?? `custom-key:${key.id}`;
}

function modelProviderId(model: ModelInfo, customKeyScopes: Map<number, string>): string {
  if (model.platform !== 'custom') return model.platform;
  const raw = model.endpoint_scope || (model.key_id != null ? customKeyScopes.get(model.key_id) ?? '' : '');
  // Normalize the scope exactly like keyProviderId normalizes base_url:
  // a stored trailing-slash variant must group with its key, or the
  // key's group finds no model rows and falls back to api_keys.status,
  // silently reintroducing #666 for that endpoint.
  const scope = normalizeBaseUrl(raw);
  return customProviderId(scope) ?? (model.key_id != null ? `custom-key:${model.key_id}` : 'custom:unscoped');
}

/** Compute the current healthy-provider ratio from the key/model tables.
 *  A provider counts as healthy only when at least one of its enabled models
 *  has an eligible key right now (healthy/unknown, in model scope, not
 *  cooling, inside its request/token windows, provider caps and monthly
 *  budget) — the router's own hasUsableKeyForModel rule. Providers with no
 *  model rows at all fall back to the key-status rule so a fresh install
 *  (keys configured before any catalog/models exist) still reports sensibly.
 *  Exported for tests to inject a fake DB; callers use updateDegradationState. */
export function computeHealthSnapshot(): HealthSnapshot {
  const db = getDb();
  const now = Date.now();
  const keyRows = db.prepare(`
    SELECT id, platform, status, base_url, model_scope_json
    FROM api_keys
    WHERE enabled = 1
  `).all() as KeyInfo[];

  // Model rows may bind a legacy unscoped custom model by key_id; map every
  // custom key to its normalized base_url scope. Include disabled keys too:
  // a custom endpoint whose only key is disabled still exists as a provider.
  const customKeyScopes = new Map<number, string>();
  const allCustomProviderIds = new Set<string>();
  for (const row of db.prepare(
    "SELECT id, base_url FROM api_keys WHERE platform = 'custom'",
  ).all() as Array<{ id: number; base_url: string | null }>) {
    const scope = normalizeBaseUrl(row.base_url ?? '');
    customKeyScopes.set(row.id, scope);
    allCustomProviderIds.add(customProviderId(scope) ?? `custom-key:${row.id}`);
  }

  const groups = new Map<string, { keys: KeyInfo[]; healthyKeys: KeyInfo[] }>();
  for (const row of keyRows) {
    const id = keyProviderId(row);
    let group = groups.get(id);
    if (!group) {
      group = { keys: [], healthyKeys: [] };
      groups.set(id, group);
    }
    group.keys.push(row);
    if (HEALTHY_STATUSES.has(row.status)) group.healthyKeys.push(row);
  }

  const modelsByProvider = new Map<string, { any: boolean; enabled: ModelInfo[] }>();
  for (const model of db.prepare(`
    SELECT id, platform, model_id, enabled, rpm_limit, rpd_limit, tpm_limit, tpd_limit,
           key_id, endpoint_scope
      FROM models
  `).all() as ModelInfo[]) {
    const id = modelProviderId(model, customKeyScopes);
    let entry = modelsByProvider.get(id);
    if (!entry) {
      entry = { any: true, enabled: [] };
      modelsByProvider.set(id, entry);
    }
    if (model.enabled === 1) entry.enabled.push(model);
  }

  let healthyProviders = 0;
  for (const [id, group] of groups) {
    const modelInfo = modelsByProvider.get(id);
    // No model rows for this provider (fresh install / catalog not loaded):
    // keep the old key-status signal rather than calling every provider dead.
    if (!modelInfo || !modelInfo.any) {
      if (group.healthyKeys.length > 0) healthyProviders++;
      continue;
    }
    // Key-level eligibility that does not depend on the model row (provider
    // request/minute/token caps, monthly budget): evaluate it once per key
    // outside the models loop so an outage over many models x keys doesn't
    // multiply persisted-counter queries. The exact provider token check stays
    // in the inner loop because its billed-token multiplier is per model; the
    // prefilter here drops keys that can never pass canUseProviderTokens
    // (it returns `used + positive estimate <= cap`, so `used >= cap` is
    // already exhausted for every model).
    const eligibleKeys: Array<{ id: number; platform: string; scope: ReturnType<typeof parseModelScope> }> = [];
    for (const key of group.healthyKeys) {
      if (!canUseProvider(key.platform, key.id, now)) continue;
      if (!canUseProviderMinute(key.platform, key.id, now)) continue;
      const providerTokenCap = getProviderDailyTokenCap(key.platform);
      if (providerTokenCap !== null && providerDailyTokenCount(key.platform, key.id, now) >= providerTokenCap) continue;
      if (!checkMonthlyBudget(key.id, 1, now).allowed) continue;
      eligibleKeys.push({ id: key.id, platform: key.platform, scope: parseModelScope(key.model_scope_json) });
    }
    if (eligibleKeys.length === 0) continue;
    let usable = false;
    for (const model of modelInfo.enabled) {
      const limits = {
        rpm: model.rpm_limit, rpd: model.rpd_limit,
        tpm: model.tpm_limit, tpd: model.tpd_limit,
      };
      for (const key of eligibleKeys) {
        if (!scopeAllows(key.scope, model.model_id)) continue;
        if (isOnCooldown(model.platform, model.model_id, key.id)) continue;
        if (!canMakeRequest(model.platform, model.model_id, key.id, limits)) continue;
        if (!canUseTokens(model.platform, model.model_id, key.id, 1, limits)) continue;
        if (!canUseProviderTokens(model.platform, key.id, model.model_id, 1, now)) continue;
        usable = true;
        break;
      }
      if (usable) break;
    }
    if (usable) healthyProviders++;
  }

  // Count custom endpoints that have model rows but no enabled key too: as
  // long as at least one key row (of any enabled state) defines the endpoint,
  // it still exists and sits in the denominator as unhealthy. Stale/orphaned
  // model rows with no key row at all are ignored so they cannot permanently
  // depress the ratio. Built-in catalog platforms without keys are left out,
  // as before.
  const providerIds = new Set<string>(groups.keys());
  for (const id of modelsByProvider.keys()) {
    if (allCustomProviderIds.has(id)) providerIds.add(id);
  }
  const totalProviders = providerIds.size;
  const ratio = totalProviders === 0 ? 1 : healthyProviders / totalProviders;
  const snapshot: HealthSnapshot = { healthyProviders, totalProviders, ratio };
  lastSnapshot = snapshot;
  return snapshot;
}

/** Re-evaluate the degraded state from the current key table. Called after
 *  every (scheduled or manually forced) health pass — not on the per-request
 *  routing path — and callable on demand for the dashboard/router state. */
export function updateDegradationState(now = Date.now()): DegradationStatus {
  const snapshot = computeHealthSnapshot();

  // Degradation is only meaningful with enough providers to judge.
  if (snapshot.totalProviders < DEGRADED_MIN_PROVIDERS) {
    state.state = 'normal';
    state.degradedAt = null;
    state.belowSince = null;
    state.recoveredSince = null;
    return getDegradationStatus();
  }

  const belowThreshold = snapshot.ratio < DEGRADED_HEALTHY_RATIO;

  if (belowThreshold) {
    state.recoveredSince = null;
    if (state.state === 'normal') {
      state.belowSince ??= now;
      if (now - state.belowSince >= DEGRADED_ENTRY_GRACE_MS) {
        state.state = 'degraded';
        state.degradedAt = now;
        console.warn(
          `[Degradation] Entering degraded mode: ${snapshot.healthyProviders}/${snapshot.totalProviders} providers healthy ` +
          `(${(snapshot.ratio * 100).toFixed(0)}% < ${(DEGRADED_HEALTHY_RATIO * 100).toFixed(0)}%)`,
        );
      }
    }
  } else {
    state.belowSince = null;
    if (state.state === 'degraded') {
      state.recoveredSince ??= now;
      if (now - state.recoveredSince >= DEGRADED_EXIT_GRACE_MS) {
        state.state = 'normal';
        state.degradedAt = null;
        console.log(
          `[Degradation] Exiting degraded mode: ${snapshot.healthyProviders}/${snapshot.totalProviders} providers healthy ` +
          `(${(snapshot.ratio * 100).toFixed(0)}% >= ${(DEGRADED_HEALTHY_RATIO * 100).toFixed(0)}%)`,
        );
      }
    } else {
      state.recoveredSince = null;
    }
  }

  return getDegradationStatus();
}

export function isDegraded(): boolean {
  return state.state === 'degraded';
}

export function getDegradationStatus(): DegradationStatus {
  const snapshot = lastSnapshot ?? computeHealthSnapshot();
  return {
    ...snapshot,
    state: state.state,
    degradedAt: state.degradedAt,
  };
}

/** Reset the machine (tests, and the post-start re-probe path). */
export function resetDegradationState(): void {
  state.state = 'normal';
  state.degradedAt = null;
  state.belowSince = null;
  state.recoveredSince = null;
  lastSnapshot = null;
}
