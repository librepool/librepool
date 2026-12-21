import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';

async function request(app: Express, method: string, path: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: { Authorization: `Bearer ${getUnifiedApiKey()}` },
  });
  const body = await res.json();
  server.close();
  return { status: res.status, body };
}

function insertKey(platform: string, opts: { status?: string; enabled?: number } = {}): void {
  const { encrypted, iv, authTag } = encrypt(`key-${platform}`);
  getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(platform, `${platform}-key`, encrypted, iv, authTag, opts.status ?? 'healthy', opts.enabled ?? 1);
}

function insertModel(platform: string, modelId: string, contextWindow: number): number {
  const inserted = getDb().prepare(`
    INSERT INTO models (
      platform, model_id, display_name, intelligence_rank, speed_rank, size_label,
      context_window, enabled, supports_tools
    ) VALUES (?, ?, ?, 100, 100, 'Small', ?, 1, 1)
  `).run(platform, modelId, `Model ${modelId}`, contextWindow);
  return Number(inserted.lastInsertRowid);
}

function insertProfile(name: string, sortOrder: number, modelIds: number[]): void {
  const profileId = Number(getDb().prepare(`
    INSERT INTO profiles (name, emoji, color, type, sort_order) VALUES (?, '', '#6366f1', 'custom', ?)
  `).run(name, sortOrder).lastInsertRowid);
  for (const modelId of modelIds) {
    getDb().prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, 1, 1)')
      .run(profileId, modelId);
  }
}

describe('auto:<profile> advertised context window (#223)', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
  });

  beforeEach(() => {
    getDb().prepare('DELETE FROM profile_models WHERE profile_id IN (SELECT id FROM profiles WHERE type = \'custom\')').run();
    getDb().prepare("DELETE FROM profiles WHERE type = 'custom'").run();
    getDb().prepare("DELETE FROM api_keys WHERE platform IN ('groq', 'cerebras')").run();
  });

  it('excludes unkeyed models and models with disabled keys from the chain window', async () => {
    insertKey('groq');
    insertKey('cerebras', { enabled: 0 });

    const unkeyedA = insertModel('cerebras', 'big-unkeyed-a', 1_000_000);
    const unkeyedB = insertModel('cerebras', 'big-unkeyed-b', 1_000_000);
    const keyed = insertModel('groq', 'small-keyed', 8192);
    insertProfile('mostly-unkeyed', 50, [unkeyedA, unkeyedB, keyed]);

    const listed = await request(app, 'GET', '/v1/models');
    expect(listed.status).toBe(200);
    const chain = listed.body.data.find((m: any) => m.id === 'auto:mostly-unkeyed');
    expect(chain).toBeDefined();
    expect(chain.available).toBe(true);
    // Only the keyed 8192 model is servable → advertised 8192 / 1.25 = 6553.
    expect(chain.context_window).toBe(6553);
    expect(chain.context_length).toBe(6553);
  });

  it('uses the upper median of the keyed servable models', async () => {
    insertKey('groq');
    const small = insertModel('groq', 'keyed-8k', 8192);
    const medium = insertModel('groq', 'keyed-32k', 32_768);
    insertProfile('two-keyed', 51, [medium, small]);

    const listed = await request(app, 'GET', '/v1/models');
    expect(listed.status).toBe(200);
    const chain = listed.body.data.find((m: any) => m.id === 'auto:two-keyed');
    expect(chain.available).toBe(true);
    // Upper median of [32768, 8192] is 8192 → advertised 6553.
    expect(chain.context_window).toBe(6553);
  });

  it('reports unavailable and no window when the profile has no usable models', async () => {
    const unkeyed = insertModel('cerebras', 'only-unkeyed', 1_000_000);
    insertProfile('no-usable', 52, [unkeyed]);

    const listed = await request(app, 'GET', '/v1/models');
    expect(listed.status).toBe(200);
    const chain = listed.body.data.find((m: any) => m.id === 'auto:no-usable');
    expect(chain).toBeDefined();
    expect(chain.available).toBe(false);
    expect(chain.unavailable_reason).toBe('no_models');
    expect(chain.context_window).toBeNull();
    expect(chain.context_length).toBeNull();
  });
});
