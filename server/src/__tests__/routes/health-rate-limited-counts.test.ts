import { describe, it, expect, beforeEach } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey, setSetting } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { setCooldown } from '../../services/ratelimit.js';
import { mintDashboardToken } from '../helpers/auth.js';

let app: Express;
let dashToken = '';

async function request(method: string, path: string, body?: unknown, token = dashToken) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      Authorization: `Bearer ${token}`,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: data as any };
}

function toolResult(body: any): any {
  return JSON.parse(body.result.content[0].text);
}

describe('rate_limited key counts reflect active cooldowns (#557)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
    setSetting('enable_mcp', '1');
  });

  it('reports cooled keys as rate_limited in /api/health and MCP provider tools', async () => {
    const db = getDb();
    const enc = encrypt('groq-secret');
    const insertKey = (label: string, status: string) => Number(db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, enabled, status)
      VALUES ('groq', ?, ?, ?, ?, 1, ?)
    `).run(label, enc.encrypted, enc.iv, enc.authTag, status).lastInsertRowid);
    const cooledId = insertKey('Cooled Groq', 'healthy');
    const healthyId = insertKey('Fresh Groq', 'healthy');
    // Legacy status=rate_limited rows count once, whether also cooled or not.
    const legacyCooledId = insertKey('Legacy Cooled Groq', 'rate_limited');
    insertKey('Legacy Rate-limited Groq', 'rate_limited');
    setCooldown('groq', 'llama-test', cooledId, 120_000);
    setCooldown('groq', 'llama-other', legacyCooledId, 120_000);
    // An expired cooldown row must not count.
    db.prepare(`
      INSERT INTO rate_limit_cooldowns (platform, model_id, key_id, expires_at_ms, source, set_at_ms)
      VALUES ('groq', 'llama-test', ?, ?, 'heuristic', ?)
    `).run(healthyId, Date.now() - 1_000, Date.now() - 61_000);

    const health = await request('GET', '/api/health');
    expect(health.status).toBe(200);
    expect(health.body.platforms.find((p: any) => p.platform === 'groq')).toMatchObject({
      totalKeys: 4,
      healthyKeys: 1,
      rateLimitedKeys: 3,
    });

    const unified = getUnifiedApiKey();
    const rpc = (name: string) => request('POST', '/mcp', {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} },
    }, unified);

    const providerHealth = await rpc('provider_health');
    expect(providerHealth.status).toBe(200);
    expect(toolResult(providerHealth.body).groq.keys).toMatchObject({ healthy: 1, rate_limited: 3 });
    expect(toolResult(providerHealth.body).groq.active_cooldowns).toBe(2);

    const providerList = await rpc('provider_list');
    expect(providerList.status).toBe(200);
    expect(toolResult(providerList.body).find((p: any) => p.platform === 'groq')).toMatchObject({
      total_keys: 4,
      healthy: 1,
      rate_limited: 3,
      invalid: 0,
      error: 0,
    });
  });
});
