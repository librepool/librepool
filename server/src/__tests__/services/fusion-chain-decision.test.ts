import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Request, Response } from 'express';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { clearAllCooldowns } from '../../services/ratelimit.js';
import { clientContextMiddleware, setRequestRoutingStrategy } from '../../lib/client-context.js';
import { getOrderedFusionChain, refreshStatsCache, setRoutingStrategy } from '../../services/router.js';
import { seedDecisionModels } from '../helpers/decision-models.js';

// #1354 follow-up: with the 'decision' strategy active, the fusion panel's
// auto-pick (getOrderedFusionChain) must follow the preset the decision model
// picked for THIS request — the same effectiveRoutingStrategy() seam the chat
// router already uses. Reading the raw setting instead scored every
// decision-strategy request as plain Balanced, so a 'smartest' request got its
// chat answer from the big model and its panel slots from the Balanced order.

function addKey(platform: string, raw = `${platform}-test-key`): void {
  const { encrypted, iv, authTag } = encrypt(raw);
  getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, 'fusion-decision', ?, ?, ?, 'healthy', 1)
  `).run(platform, encrypted, iv, authTag);
}

function addModel(modelId: string, sizeLabel: string, speedRank: number, intelligenceRank = 1): void {
  const db = getDb();
  const id = Number(db.prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label,
                        monthly_token_budget, context_window, enabled, supports_vision, supports_tools)
    VALUES ('groq', ?, ?, ?, ?, ?, '~1M', 128000, 1, 0, 1)
  `).run(modelId, modelId, intelligenceRank, speedRank, sizeLabel).lastInsertRowid);
  db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, ?, 1)').run(id, id);
  const profile = db.prepare("SELECT value FROM settings WHERE key = 'active_profile_id'").get() as { value: string } | undefined;
  if (profile) {
    db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, ?, 1)').run(Number(profile.value), id, id);
  }
}

function seedHistory(modelId: string, latencyMs: number, ttfbMs: number): void {
  const insert = getDb().prepare(`
    INSERT INTO requests (platform, model_id, status, input_tokens, output_tokens, latency_ms, ttfb_ms)
    VALUES ('groq', ?, 'success', 50, 300, ?, ?)
  `);
  for (let i = 0; i < 20; i++) insert.run(modelId, latencyMs, ttfbMs);
}

/** Run `fn` inside a request scope, optionally pre-tagged with a decision pick. */
function inRequest<T>(strategy: 'smartest' | 'fastest' | undefined, fn: () => T): T {
  const req = { headers: {}, ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' } } as unknown as Request;
  let out!: T;
  clientContextMiddleware(req, {} as Response, () => {
    if (strategy) setRequestRoutingStrategy(strategy);
    out = fn();
  });
  return out;
}

describe('fusion panel chain under decision routing (#1354)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    getDb().prepare('UPDATE models SET enabled = 0').run();
    addModel('big-slow', 'Frontier', 11);
    addModel('small-fast', 'Small', 1);
    seedHistory('big-slow', 15_000, 4_000);
    seedHistory('small-fast', 400, 100);
    refreshStatsCache(getDb(), true);
    seedDecisionModels();
    addKey('groq', 'gsk-fusion-decision');
    clearAllCooldowns(Number.MAX_SAFE_INTEGER);
    setRoutingStrategy('decision');
  });

  afterEach(() => {
    setRoutingStrategy('balanced');
  });

  const firstModelId = (strategy: 'smartest' | 'fastest' | undefined) => {
    const chain = inRequest(strategy, () => getOrderedFusionChain(1000));
    return chain[0]?.modelId;
  };

  it('orders the panel chain by the preset picked for the request, not the raw setting', () => {
    // A 'smartest' request puts the big model first; a 'fastest' one the small
    // model. If the panel read the raw 'decision' setting both calls would fall
    // back to Balanced and the two orders would be identical.
    expect(firstModelId('smartest')).toBe('big-slow');
    expect(firstModelId('fastest')).toBe('small-fast');
  });

  it('orders the panel by the active chain preset before the global strategy (#322)', () => {
    const db = getDb();
    db.prepare('UPDATE models SET enabled = 0').run();
    const chain = db.prepare(
      "INSERT INTO profiles (name, type, routing_strategy, sort_order) VALUES ('smart-panel', 'custom', 'smartest', 1) RETURNING id",
    ).get() as { id: number };
    db.prepare(
      "INSERT INTO settings (key, value) VALUES ('active_profile_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(String(chain.id));
    addModel('panel-fast-dull', 'Small', 1, 90);
    addModel('panel-smart-slow', 'Frontier', 11, 1);
    seedHistory('panel-fast-dull', 400, 100);
    seedHistory('panel-smart-slow', 15_000, 4_000);
    // Make the smart model noticeably less reliable so Balanced picks the fast
    // one while Smartest still picks the smart one.
    const insertError = db.prepare(`
      INSERT INTO requests (platform, model_id, status, input_tokens, output_tokens, latency_ms, ttfb_ms)
      VALUES ('groq', 'panel-smart-slow', 'error', 0, 0, 15000, 4000)
    `);
    for (let i = 0; i < 20; i++) insertError.run();
    refreshStatsCache(db, true);
    setRoutingStrategy('balanced');

    expect(getOrderedFusionChain(1000)[0]?.modelId).toBe('panel-smart-slow');
  });

  it('outside any request scope, decision scores as Balanced (the documented fallback)', () => {
    // With these ranks the Balanced preset scores the frontier model first —
    // the point is that the call is accepted and deterministic outside a
    // request scope, exactly like the weightsWithPeak('balanced') fallthrough.
    const chain = getOrderedFusionChain(1000);
    expect(chain[0]?.modelId).toBe('big-slow');
  });
});
