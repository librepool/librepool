// #651: model_monthly_usage / GET /api/fallback/token-usage counted failed
// chat attempts' estimated tokens.
import { beforeAll, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { mintDashboardToken } from '../helpers/auth.js';

let app: Express;
let token = '';
let keyId = 0;
let modelDbId = 0;
const realFetch = globalThis.fetch;

async function getTokenUsage() {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const res = await realFetch(`http://127.0.0.1:${port}/api/fallback/token-usage`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = await res.json();
  server.close();
  return { status: res.status, body };
}

function insertRequest(status: string, inputTokens: number, outputTokens: number) {
  getDb().prepare(`
    INSERT INTO requests (platform, model_id, key_id, status, input_tokens, output_tokens, latency_ms, error, request_type, model_db_id)
    VALUES ('groq', 'groq-budget-test', ?, ?, ?, ?, 10, ?, 'chat', ?)
  `).run(keyId, status, inputTokens, outputTokens, status === 'error' ? 'boom' : null, modelDbId);
}

describe('token-usage counts successful chat tokens only (#651)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    token = mintDashboardToken();
    const db = getDb();
    const secret = encrypt('groq-budget-key');
    keyId = Number(db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
      VALUES ('groq', 'budget-test', ?, ?, ?, 'healthy', 1)
    `).run(secret.encrypted, secret.iv, secret.authTag).lastInsertRowid);
    modelDbId = Number(db.prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled, tpd_limit)
      VALUES ('groq', 'groq-budget-test', 'Groq Budget Test', 1, 1, 'Small', 1, 100000)
    `).run().lastInsertRowid);
    db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, 1, 1)').run(modelDbId);
    const activeProfile = db.prepare("SELECT value FROM settings WHERE key = 'active_profile_id'").get() as { value: string } | undefined;
    if (activeProfile) {
      const profileId = Number(activeProfile.value);
      if (Number.isInteger(profileId) && profileId > 0) {
        db.prepare('INSERT OR IGNORE INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, 1, 1)').run(profileId, modelDbId);
      }
    }
  });

  it('failed hops leave used/totalUsed/cappedUsed at 0 and a success adds its tokens once', async () => {
    insertRequest('error', 5000, 0);
    insertRequest('error', 5000, 0);
    insertRequest('canceled', 5000, 0);

    const before = await getTokenUsage();
    expect(before.status).toBe(200);
    const rowBefore = before.body.models.find((m: any) => m.modelDbId === modelDbId);
    expect(rowBefore.used).toBe(0);
    expect(before.body.totalUsed).toBe(0);
    expect(before.body.cappedUsed).toBe(0);

    insertRequest('success', 123, 45);
    const after = await getTokenUsage();
    const rowAfter = after.body.models.find((m: any) => m.modelDbId === modelDbId);
    expect(rowAfter.used).toBe(168);
    expect(after.body.totalUsed).toBe(168);
    expect(after.body.cappedUsed).toBe(168);
  });
});
