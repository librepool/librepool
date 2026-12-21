import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { endpointScopeForBaseUrl } from '../../lib/endpoint-scope.js';
import { deleteUnusedCustomEndpointKey } from '../../lib/custom-provider-cleanup.js';
import { NO_KEY, resolveCustomEndpointKey } from '../../services/custom-endpoint.js';
import { applyDeclarativeConfig } from '../../services/declarative-config.js';
import { routeRequest, setRoutingStrategy } from '../../services/router.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';

// #111: the router decrypted-key cache must not retain plaintext after a key is
// deleted or its stored ciphertext is rotated. The cache is keyed by key id +
// ciphertext, so replaying the old ciphertext with a deliberately mismatched
// iv/auth_tag exposes whether a stale entry still answers: a cache hit returns
// the old plaintext without decrypting, while an evicted entry must fail.
async function request(app: Express, method: string, path: string, body?: any) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(isGatedApiPath(path) ? { Authorization: `Bearer ${dashToken}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: data };
}

let app: Express;
let dashToken = '';

describe('router decrypt cache eviction (#111)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
  });

  beforeEach(() => {
    const db = getDb();
    setRoutingStrategy('priority');
    db.prepare('DELETE FROM api_keys').run();
    db.prepare("DELETE FROM settings WHERE key = 'active_profile_id'").run();
    db.prepare("DELETE FROM fallback_config WHERE model_db_id IN (SELECT id FROM models WHERE platform = 'custom')").run();
    db.prepare("DELETE FROM models WHERE platform = 'custom'").run();
    const models = db.prepare('SELECT id FROM models ORDER BY intelligence_rank ASC').all() as { id: number }[];
    const update = db.prepare('UPDATE fallback_config SET priority = ? WHERE model_db_id = ?');
    for (let i = 0; i < models.length; i++) update.run(i + 1, models[i].id);
  });

  function insertGroqKey(secret: string) {
    const { encrypted, iv, authTag } = encrypt(secret);
    const id = Number(getDb().prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
      VALUES ('groq', 'cache-test', ?, ?, ?, 'healthy', 1)
    `).run(encrypted, iv, authTag).lastInsertRowid);
    return { id, encrypted };
  }

  it('evicts cached plaintext when a key is deleted via DELETE /api/keys/:id', async () => {
    const { id, encrypted } = insertGroqKey('sk-groq-delete-cache');
    expect(routeRequest().apiKey).toBe('sk-groq-delete-cache');

    const { status } = await request(app, 'DELETE', `/api/keys/${id}`);
    expect(status).toBe(200);

    // Same id and ciphertext, but an iv/auth_tag that cannot decrypt it. A
    // surviving cache entry would still return the old plaintext.
    getDb().prepare(`
      INSERT INTO api_keys (id, platform, label, encrypted_key, iv, auth_tag, status, enabled)
      VALUES (?, 'groq', 'reused', ?, ?, ?, 'healthy', 1)
    `).run(id, encrypted, '00'.repeat(12), '00'.repeat(16));

    expect(() => routeRequest()).toThrow(/exhausted/i);
  });

  it('evicts cached plaintext when a key credential is rotated via PATCH /api/keys/:id', async () => {
    const { id, encrypted } = insertGroqKey('sk-groq-old-cache');
    expect(routeRequest().apiKey).toBe('sk-groq-old-cache');

    const patched = await request(app, 'PATCH', `/api/keys/${id}`, { key: 'sk-groq-new-cache' });
    expect(patched.status).toBe(200);

    // Put the old ciphertext back under the row's NEW iv/auth_tag. If the old
    // plaintext is still cached under (id, old ciphertext), routing answers
    // from cache and ignores the mismatch.
    getDb().prepare('UPDATE api_keys SET encrypted_key = ? WHERE id = ?').run(encrypted, id);

    expect(() => routeRequest()).toThrow(/exhausted/i);
  });

  it('evicts cached plaintext when custom-provider cleanup deletes a key', () => {
    const db = getDb();
    const baseUrl = 'http://127.0.0.1:11434/v1';
    const { encrypted, iv, authTag } = encrypt('sk-custom-cache');
    const keyId = Number(db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
      VALUES ('custom', 'cache-test', ?, ?, ?, 'healthy', 1, ?)
    `).run(encrypted, iv, authTag, baseUrl).lastInsertRowid);
    const insertCustomModel = () => Number(db.prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank,
                          size_label, monthly_token_budget, enabled, key_id, endpoint_scope)
      VALUES ('custom', 'cache-model', 'Cache Model', 50, 50, '', '~1M', 1, ?, ?)
    `).run(keyId, endpointScopeForBaseUrl(baseUrl)).lastInsertRowid);

    const modelId = insertCustomModel();
    db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, 0, 1)').run(modelId);
    expect(routeRequest().apiKey).toBe('sk-custom-cache');

    db.prepare('DELETE FROM fallback_config WHERE model_db_id = ?').run(modelId);
    db.prepare('DELETE FROM models WHERE id = ?').run(modelId);
    deleteUnusedCustomEndpointKey(db, keyId);
    expect(db.prepare('SELECT 1 FROM api_keys WHERE id = ?').get(keyId)).toBeUndefined();

    db.prepare(`
      INSERT INTO api_keys (id, platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
      VALUES (?, 'custom', 'reused', ?, ?, ?, 'healthy', 1, ?)
    `).run(keyId, encrypted, '00'.repeat(12), '00'.repeat(16), baseUrl);
    const reusedModelId = insertCustomModel();
    db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, 0, 1)').run(reusedModelId);

    expect(() => routeRequest()).toThrow(/exhausted/i);
  });

  it('evicts cached sentinel when a custom endpoint placeholder is upgraded', () => {
    const db = getDb();
    const baseUrl = 'http://127.0.0.1:11435/v1';
    const sentinel = encrypt(NO_KEY);
    const keyId = Number(db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
      VALUES ('custom', 'cache-test', ?, ?, ?, 'healthy', 1, ?)
    `).run(sentinel.encrypted, sentinel.iv, sentinel.authTag, baseUrl).lastInsertRowid);
    const modelId = Number(db.prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank,
                          size_label, monthly_token_budget, enabled, key_id, endpoint_scope)
      VALUES ('custom', 'cache-model', 'Cache Model', 50, 50, '', '~1M', 1, ?, ?)
    `).run(keyId, endpointScopeForBaseUrl(baseUrl)).lastInsertRowid);
    db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, 0, 1)').run(modelId);
    expect(routeRequest().apiKey).toBe(NO_KEY);

    const resolved = resolveCustomEndpointKey(db, baseUrl, 'sk-custom-upgraded', undefined);
    expect(resolved.keyId).toBe(keyId);
    db.prepare('UPDATE api_keys SET encrypted_key = ? WHERE id = ?').run(sentinel.encrypted, keyId);

    expect(() => routeRequest()).toThrow(/exhausted/i);
  });

  it('evicts cached plaintext when declarative config rotates a key', () => {
    const db = getDb();
    applyDeclarativeConfig({ keys: [{ platform: 'groq', key: 'sk-decl-old' }] });
    const row = db.prepare("SELECT id, encrypted_key FROM api_keys WHERE platform = 'groq'").get() as { id: number; encrypted_key: string };
    expect(routeRequest().apiKey).toBe('sk-decl-old');

    applyDeclarativeConfig({ keys: [{ platform: 'groq', key: 'sk-decl-new' }] });
    db.prepare('UPDATE api_keys SET encrypted_key = ? WHERE id = ?').run(row.encrypted_key, row.id);

    expect(() => routeRequest()).toThrow(/exhausted/i);
  });
});
