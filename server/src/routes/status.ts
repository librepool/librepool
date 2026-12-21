import { Router } from 'express';
import type { Request, Response } from 'express';
import type { Platform } from '@librepool/shared/types.js';
import { getDb, getUnifiedApiKey, isKeyStoreDecryptable } from '../db/index.js';
import { isEncryptionKeyInitialized } from '../lib/crypto.js';
import { extractApiToken, timingSafeStringEqual } from './proxy.js';
import { getProvider } from '../providers/index.js';
import { evaluateModelGateFanout, hasRateLimitedKeyForModel, hasUsableKeyForModel } from '../services/router.js';
import { getSoonestCooldownExpiry } from '../services/ratelimit.js';
import { getQuotaStateForKeys } from '../services/provider-quota.js';
import { visibleHealthError } from '../services/health.js';
import { normalizeBaseUrl } from '../lib/endpoint-scope.js';
import { providerDisplayName, providerIdFor } from '../lib/provider-identity.js';
import {
  getQuotaForecast,
  LOW_BALANCE_THRESHOLD,
  LOW_BALANCE_ABSOLUTE,
  LOW_BALANCE_ABSOLUTE_MIN_LIMIT,
} from '../services/quota-forecast.js';
import { openapiSpec } from '../docs/openapi.js';

// Machine-readable operational endpoints for meta-gateways / orchestrators that
// run this proxy as one upstream lane (LibreChat, LiteLLM Proxy, OmniRoute — see
// #433). `/livez` and `/readyz` are unauthenticated so a load balancer can probe
// them; `/v1/providers` sits behind the same unified API key as the rest of /v1.

export const statusRouter = Router();
export const providersRouter = Router();

// Cheap "is the SQLite connection answering" probe. getDb() throws before initDb
// has run, and prepare/get throws if the handle is closed — either way the
// server is not serviceable, which is exactly the /livez and /readyz 503 signal.
function isDbReachable(): boolean {
  try {
    getDb().prepare('SELECT 1').get();
    return true;
  } catch {
    return false;
  }
}

// GET /livez — liveness. 200 when the process can serve at all: the DB answers
// and the encryption key is loaded (without it, stored provider keys can't be
// decrypted, so no request can be routed). 503 otherwise.
statusRouter.get('/livez', (_req: Request, res: Response) => {
  const db = isDbReachable();
  const encryptionKey = isEncryptionKeyInitialized();
  const storedKeysDecryptable = isKeyStoreDecryptable();
  const uptime_s = Math.floor(process.uptime());
  const version = openapiSpec.info.version;

  if (!db || !encryptionKey) {
    res.status(503).json({
      status: 'unavailable',
      version,
      uptime_s,
      checks: { db, encryption_key: encryptionKey },
    });
    return;
  }

  // A loaded key that cannot open the stored ciphertext leaves the instance
  // just as unable to route as a missing key, but the process itself is fine.
  // Report it without a 503 so a wrong key file cannot restart-loop a container.
  res.json({ status: 'ok', version, uptime_s, stored_keys_decryptable: storedKeysDecryptable });
});

interface ServiceabilityCandidate {
  id: number;
  platform: string;
  endpoint_scope: string;
  model_id: string;
  rpm_limit: number | null;
  rpd_limit: number | null;
  tpm_limit: number | null;
  tpd_limit: number | null;
  key_id: number | null;
}

/**
 * Enabled models with at least one enabled healthy/unprobed key that could
 * route to them (including custom-endpoint scope). Models with no active
 * cooldown row come first, so a platform that can serve is usually settled by
 * its first model; the full scan only runs for a platform that really is
 * blocked.
 */
function serviceabilityCandidates(db: ReturnType<typeof getDb>, now: number): ServiceabilityCandidate[] {
  return db.prepare(`
    SELECT m.id, m.platform, m.endpoint_scope, m.model_id,
           m.rpm_limit, m.rpd_limit, m.tpm_limit, m.tpd_limit, m.key_id
    FROM models m
    WHERE m.enabled = 1
      AND EXISTS (
        SELECT 1 FROM api_keys k
        WHERE k.platform = m.platform AND k.enabled = 1 AND k.status IN ('healthy', 'unknown')
          AND (m.platform <> 'custom' OR COALESCE(rtrim(trim(k.base_url), '/'), '') = COALESCE(m.endpoint_scope, ''))
      )
    ORDER BY m.platform,
             CASE WHEN m.platform = 'custom' THEN m.endpoint_scope ELSE '' END,
             EXISTS (
               SELECT 1 FROM rate_limit_cooldowns c
               JOIN api_keys ck ON ck.id = c.key_id
               WHERE c.platform = m.platform AND c.model_id = m.model_id AND c.expires_at_ms > ?
                 AND (m.platform <> 'custom' OR COALESCE(rtrim(trim(ck.base_url), '/'), '') = COALESCE(m.endpoint_scope, ''))
             ), m.id
  `).all(now) as ServiceabilityCandidate[];
}

// GET /readyz — readiness. 200 when at least one enabled platform has an
// enabled model the router can serve right now (hasUsableKeyForModel, so
// cooldowns, rate windows and monthly caps all count). 503 with a
// machine-readable reason otherwise, so a meta-gateway can skip this instance
// instead of eating a failover on every call.
statusRouter.get('/readyz', (_req: Request, res: Response) => {
  if (!isDbReachable()) {
    res.status(503).json({ status: 'unavailable', reason: 'db_unreachable' });
    return;
  }

  const db = getDb();
  const now = Date.now();
  const enabledKeys = (db.prepare(
    'SELECT COUNT(*) AS n FROM api_keys WHERE enabled = 1',
  ).get() as { n: number }).n ?? 0;

  const readyPlatforms = new Set<string>();
  let blockedByRateLimit = false;
  for (const m of serviceabilityCandidates(db, now)) {
    if (readyPlatforms.has(m.platform)) continue;
    if (hasUsableKeyForModel(m.id)) {
      readyPlatforms.add(m.platform);
    } else if (!blockedByRateLimit && hasRateLimitedKeyForModel(m.id)) {
      // A key that permits this model (scope and endpoint) exists, so only the
      // router's transient gates (cooldown, rate/token window, monthly cap)
      // are blocking it.
      blockedByRateLimit = true;
    }
  }

  if (readyPlatforms.size > 0) {
    res.json({ status: 'ok', ready_upstreams: readyPlatforms.size });
    return;
  }

  // Distinguish "nothing configured" from "everything cooling down" from
  // "everything unhealthy" so the caller can act on the specific reason.
  let reason: string;
  if (enabledKeys === 0) {
    reason = 'no_upstreams_configured';
  } else if (blockedByRateLimit || getSoonestCooldownExpiry() != null) {
    reason = 'all_upstreams_rate_limited';
  } else {
    reason = 'all_upstreams_unhealthy';
  }

  res.status(503).json({ status: 'unavailable', reason });
});

// One identity per provider entry: catalog platforms stay the bare slug,
// custom endpoints split by normalized base_url so two relays never merge (#355).
function endpointIdentity(platform: string, baseUrl: string | null | undefined): string {
  return providerIdFor(platform, platform === 'custom' ? normalizeBaseUrl(baseUrl ?? '') : null);
}

/**
 * Platforms that have at least one enabled model a key could route to, but
 * where no enabled model has a key that can serve right now (the router's
 * hasUsableKeyForModel). Platforms with no routable model at all are left
 * out: they are not rate limited, they have nothing to serve.
 *
 * Models with no active cooldown row go first, so a platform that can serve
 * is usually settled by its first model; the full scan only runs for a
 * platform that really is blocked.
 */
function platformsThatCannotServe(db: ReturnType<typeof getDb>, now: number): Set<string> {
  const candidates = serviceabilityCandidates(db, now);
  // One batched gate scan for every candidate model: keys, cooldowns, rate
  // windows and monthly budgets are loaded once instead of per (model, key).
  const verdicts = evaluateModelGateFanout(candidates, now);

  const servable = new Set<string>();
  const blocked = new Map<string, number[]>();
  for (const m of candidates) {
    const identity = endpointIdentity(m.platform, m.endpoint_scope);
    if (servable.has(identity)) continue;
    if (verdicts.get(m.id)?.hasUsableKey) {
      servable.add(identity);
      blocked.delete(identity);
    } else {
      const ids = blocked.get(identity);
      if (ids) ids.push(m.id); else blocked.set(identity, [m.id]);
    }
  }

  // A model no key may route to at all (scoped away, another custom
  // endpoint's model) is "needs a key", not "rate limited".
  const unservable = new Set<string>();
  for (const [identity, ids] of blocked) {
    if (ids.some(id => (verdicts.get(id)?.routableKeyIds.length ?? 0) > 0)) unservable.add(identity);
  }
  return unservable;
}

interface PlatformKeyRow {
  platform: string;
  endpoint_scope: string;
  enabled_keys: number;
  healthy_keys: number;
  unknown_keys: number;
  invalid_keys: number;
  error_keys: number;
}

// GET /v1/providers — aggregate per-upstream state a smart router needs to
// decide "route here or skip", with no key material and no PII. Behind the
// unified API key (like the rest of /v1); mounted before the proxy rate limiter
// so status polling doesn't draw down a caller's request budget.
providersRouter.get('/providers', (req: Request, res: Response) => {
  const token = extractApiToken(req);
  const unifiedKey = getUnifiedApiKey();
  if (!token || !timingSafeStringEqual(token, unifiedKey)) {
    res.status(401).json({ error: { message: 'Invalid API key', type: 'authentication_error' } });
    return;
  }

  const db = getDb();

  // Per-platform key-status rollup (only enabled keys count toward serviceability).
  // Custom endpoints are split by normalized base_url (#355).
  const platformRows = db.prepare(`
    SELECT
      platform,
      CASE WHEN platform = 'custom' THEN COALESCE(rtrim(trim(base_url), '/'), '') ELSE '' END AS endpoint_scope,
      SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END) AS enabled_keys,
      SUM(CASE WHEN enabled = 1 AND status = 'healthy' THEN 1 ELSE 0 END) AS healthy_keys,
      SUM(CASE WHEN enabled = 1 AND status = 'unknown' THEN 1 ELSE 0 END) AS unknown_keys,
      SUM(CASE WHEN enabled = 1 AND status = 'invalid' THEN 1 ELSE 0 END) AS invalid_keys,
      SUM(CASE WHEN enabled = 1 AND status = 'error' THEN 1 ELSE 0 END) AS error_keys
    FROM api_keys
    GROUP BY platform, endpoint_scope
  `).all() as PlatformKeyRow[];

  // Active cooldowns (rate limiting) rolled up to the platform. A cooldown row
  // is per (platform, model, key), so it blocks one route, not the provider.
  // Only rows on a route that could otherwise serve count: an enabled,
  // healthy/unprobed key and an enabled model. The MIN is the earliest moment
  // one of those cooling routes frees up.
  const now = Date.now();
  const cooldownRows = db.prepare(`
    SELECT c.platform,
           CASE WHEN c.platform = 'custom' THEN COALESCE(rtrim(trim(k.base_url), '/'), '') ELSE '' END AS endpoint_scope,
           MIN(c.expires_at_ms) AS resume_ms, COUNT(*) AS routes
    FROM rate_limit_cooldowns c
    JOIN api_keys k ON k.id = c.key_id AND k.enabled = 1 AND k.status IN ('healthy', 'unknown')
    WHERE c.expires_at_ms > ?
      AND EXISTS (
        SELECT 1 FROM models m
        WHERE m.platform = c.platform AND m.model_id = c.model_id AND m.enabled = 1
          AND (c.platform <> 'custom' OR COALESCE(m.endpoint_scope, '') = COALESCE(rtrim(trim(k.base_url), '/'), ''))
      )
    GROUP BY c.platform, endpoint_scope
  `).all(now) as Array<{ platform: string; endpoint_scope: string; resume_ms: number; routes: number }>;
  const coolingByPlatform = new Map(
    cooldownRows.map(r => [endpointIdentity(r.platform, r.endpoint_scope), r]),
  );

  // #2271: a provider is rate_limited only when it cannot serve now, i.e. no
  // enabled model of it has a usable key. "Usable" is the router's own test
  // (hasUsableKeyForModel: key enabled + healthy/unknown, in the key's model
  // scope, on the model's own custom endpoint, not cooling, inside its rate
  // and token windows), the same one /v1/models uses for execution_status.
  // Every provider with a key that could route is checked, not only those
  // with a cooldown row: a full rpm/rpd/tpm/tpd window, a provider-wide cap
  // or a spent monthly budget makes the router skip the key without writing
  // a cooldown, so a cooldown-only check said `healthy` while /v1/models
  // listed every model of the provider as exhausted.
  const unservable = platformsThatCannotServe(db, now);

  // Most recent probe error per platform (enabled keys, newest first).
  const errorRows = db.prepare(`
    SELECT platform, base_url, last_health_error
    FROM api_keys
    WHERE enabled = 1 AND last_health_error IS NOT NULL
    ORDER BY last_checked_at DESC
  `).all() as Array<{ platform: string; base_url: string | null; last_health_error: string }>;
  const lastErrorByPlatform = new Map<string, string>();
  for (const row of errorRows) {
    // #1545: a never-probed provider's stored error is stale, not a failure.
    const visible = visibleHealthError(row.platform, row.base_url, row.last_health_error);
    const identity = endpointIdentity(row.platform, row.base_url);
    if (visible && !lastErrorByPlatform.has(identity)) {
      lastErrorByPlatform.set(identity, visible);
    }
  }

  // Best-effort request-quota headroom from observed quota state. Only surfaced
  // when a provider actually reported a `requests` limit; absent otherwise.
  const keyIdentityById = new Map(
    (db.prepare('SELECT id, platform, base_url FROM api_keys').all() as Array<{ id: number; platform: string; base_url: string | null }>)
      .map(k => [k.id, endpointIdentity(k.platform, k.base_url)]),
  );
  const requestsRemainingByPlatform = new Map<string, number>();
  for (const q of getQuotaStateForKeys()) {
    if (q.metric !== 'requests' || typeof q.limit !== 'number' || q.limit <= 0) continue;
    if (typeof q.remaining !== 'number') continue;
    const pct = Math.max(0, Math.min(100, Math.round((q.remaining / q.limit) * 100)));
    const identity = keyIdentityById.get(q.keyId) ?? endpointIdentity(q.platform, null);
    const prev = requestsRemainingByPlatform.get(identity);
    // Keep the tightest (lowest) headroom seen for the provider/endpoint.
    if (prev === undefined || pct < prev) requestsRemainingByPlatform.set(identity, pct);
  }

  const counts = { healthy: 0, rate_limited: 0, invalid: 0, unknown: 0 };

  const providers = platformRows
    .filter(p => p.enabled_keys > 0)
    .map(p => {
      const identity = endpointIdentity(p.platform, p.endpoint_scope);
      const onCooldown = unservable.has(identity);
      const cooling = coolingByPlatform.get(identity);
      let status: 'healthy' | 'rate_limited' | 'invalid' | 'unknown';
      if (p.healthy_keys > 0 && !onCooldown) {
        status = 'healthy';
      } else if (onCooldown) {
        status = 'rate_limited';
      } else if (p.unknown_keys > 0) {
        status = 'unknown';
      } else if (p.invalid_keys > 0 || p.error_keys > 0) {
        status = 'invalid';
      } else {
        status = 'unknown';
      }
      counts[status] += 1;

      const provider = getProvider(p.platform as Platform);
      const entry: Record<string, unknown> = {
        platform: p.platform,
        name: p.platform === 'custom'
          ? providerDisplayName('custom', p.endpoint_scope || null)
          : provider?.name ?? p.platform,
        status,
        keys: p.enabled_keys,
      };
      if (p.platform === 'custom') {
        entry.provider_id = identity;
        entry.endpoint = p.endpoint_scope;
      }
      if (status === 'rate_limited' && cooling) {
        entry.resume_at = new Date(cooling.resume_ms).toISOString();
      }
      // Additive: how many (model, key) routes are cooling right now. Present
      // only when some are, so a healthy provider with some benched routes is
      // visible without a new status value.
      if (cooling && cooling.routes > 0) entry.cooling_routes = cooling.routes;
      if (status === 'invalid') {
        const lastError = lastErrorByPlatform.get(identity);
        if (lastError) entry.last_error = lastError;
      }
      const requestsRemaining = requestsRemainingByPlatform.get(identity);
      if (requestsRemaining != null) entry.requests_remaining_pct = requestsRemaining;
      return entry;
    });

  res.json({ providers, counts });
});

// GET /quota-forecast — per-pool daily headroom + low-balance warning (#1104).
// Machine-readable sibling of /v1/providers: same unified-key auth, no key
// material, no PII. A meta-gateway can gate its own routing on `low_balance`
// BEFORE spending a request that would 429, and know `seconds_until_reset` for
// "the window resets soon, hold off" scheduling.
providersRouter.get('/quota-forecast', (req: Request, res: Response) => {
  const token = extractApiToken(req);
  const unifiedKey = getUnifiedApiKey();
  if (!token || !timingSafeStringEqual(token, unifiedKey)) {
    res.status(401).json({ error: { message: 'Invalid API key', type: 'authentication_error' } });
    return;
  }

  const forecast = getQuotaForecast();
  res.json({
    generated_at: new Date().toISOString(),
    low_balance_threshold: {
      pct: LOW_BALANCE_THRESHOLD,
      absolute: LOW_BALANCE_ABSOLUTE,
      absolute_min_limit: LOW_BALANCE_ABSOLUTE_MIN_LIMIT,
    },
    pools: forecast,
  });
});
