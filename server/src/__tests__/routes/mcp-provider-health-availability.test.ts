import { describe, it, expect, beforeEach } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey, setSetting } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { clearAllCooldowns, setCooldown } from '../../services/ratelimit.js';

let app: Express;

async function rpc(name: string, token: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  try {
    const res = await fetch(`http://127.0.0.1:${addr.port}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} },
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    return JSON.parse(body.result.content[0].text);
  } finally {
    server.close();
  }
}

function seedModel(platform: string, modelId: string) {
  getDb().prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled)
    VALUES (?, ?, ?, 50, 50, 'Small', 1)
  `).run(platform, modelId, modelId);
}

function seedKey(platform: string, status: string): number {
  const enc = encrypt(`${platform}-secret`);
  return Number(getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, enabled, status)
    VALUES (?, ?, ?, ?, ?, 1, ?)
  `).run(platform, `${platform}-${status}`, enc.encrypted, enc.iv, enc.authTag, status).lastInsertRowid);
}

describe('MCP provider_health available_models uses router availability (#357)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    setSetting('enable_mcp', '1');
    clearAllCooldowns();
    getDb().prepare('UPDATE models SET enabled = 0').run();
  });

  it('counts zero models when the only enabled key is invalid or cooling', async () => {
    const token = getUnifiedApiKey();
    seedModel('groq', 'llama-a');
    seedModel('groq', 'llama-b');
    const keyId = seedKey('groq', 'invalid');

    let health = await rpc('provider_health', token);
    expect(health.groq.available_models).toBe(0);

    // A healthy key whose cooldown covers one model still serves the other;
    // cooling both models leaves none available.
    getDb().prepare("UPDATE api_keys SET status = 'healthy' WHERE id = ?").run(keyId);
    setCooldown('groq', 'llama-a', keyId, 60_000);
    health = await rpc('provider_health', token);
    expect(health.groq.available_models).toBe(1);

    setCooldown('groq', 'llama-b', keyId, 60_000);
    health = await rpc('provider_health', token);
    expect(health.groq.available_models).toBe(0);
  });

  it('counts healthy usable models for a healthy-keyed platform', async () => {
    const token = getUnifiedApiKey();
    seedModel('groq', 'llama-a');
    seedModel('groq', 'llama-b');
    seedKey('groq', 'healthy');
    const health = await rpc('provider_health', token);
    expect(health.groq.available_models).toBe(2);
  });
});
