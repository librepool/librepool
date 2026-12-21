import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';

async function request(app: Express, path: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    headers: { Authorization: `Bearer ${getUnifiedApiKey()}` },
  });
  const body = await res.json();
  server.close();
  return { status: res.status, body };
}

function addGroqKey(): void {
  const { encrypted, iv, authTag } = encrypt('gsk_auto_available_test');
  getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES ('groq', 'auto-available', ?, ?, ?, 'healthy', 1)
  `).run(encrypted, iv, authTag);
}

describe('auto listing availability (#224)', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
  });

  beforeEach(() => {
    getDb().prepare('DELETE FROM api_keys WHERE platform = \'groq\'').run();
  });

  it('reports auto unavailable with no_models when nothing is servable, matching fusion', async () => {
    const listed = await request(app, '/v1/models');
    expect(listed.status).toBe(200);
    const auto = listed.body.data.find((m: any) => m.id === 'auto');
    const fusion = listed.body.data.find((m: any) => m.id === 'fusion');
    expect(auto).toBeDefined();
    expect(fusion).toBeDefined();
    expect(auto.context_window).toBeNull();
    expect(auto.available).toBe(false);
    expect(auto.unavailable_reason).toBe('no_models');
    expect(fusion.available).toBe(false);
    expect(fusion.unavailable_reason).toBe('no_models');
  });

  it('reports auto available once a usable model/key exists, matching fusion', async () => {
    addGroqKey();
    const listed = await request(app, '/v1/models');
    expect(listed.status).toBe(200);
    const auto = listed.body.data.find((m: any) => m.id === 'auto');
    const fusion = listed.body.data.find((m: any) => m.id === 'fusion');
    expect(auto.context_window).not.toBeNull();
    expect(auto.available).toBe(true);
    expect(auto.unavailable_reason).toBeNull();
    expect(fusion.available).toBe(true);
    expect(fusion.unavailable_reason).toBeNull();
  });

  it('retrieves the same auto availability through /v1/models/:id', async () => {
    const listed = await request(app, '/v1/models/auto');
    expect(listed.status).toBe(200);
    expect(listed.body.id).toBe('auto');
    expect(listed.body.available).toBe(false);
    expect(listed.body.unavailable_reason).toBe('no_models');
  });

  it('keeps auto available=false in ?execution_status=ready when nothing is ready', async () => {
    const listed = await request(app, '/v1/models?execution_status=ready');
    expect(listed.status).toBe(200);
    const auto = listed.body.data.find((m: any) => m.id === 'auto');
    // `execution_status` narrows catalog rows; the router entry still reports
    // its real availability rather than claiming true.
    expect(auto).toBeDefined();
    expect(auto.available).toBe(false);
    expect(auto.unavailable_reason).toBe('no_models');
  });
});
