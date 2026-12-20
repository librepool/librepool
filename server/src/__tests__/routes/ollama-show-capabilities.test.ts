import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, initDb, setSetting } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';

let app: Express;

async function request(method: string, path: string, body?: unknown) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const port = (server.address() as { port: number }).port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) as any };
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

function seedGroq(): void {
  const key = encrypt('gsk_ollama_caps_test');
  getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES ('groq', 'ollama-caps-test', ?, ?, ?, 'healthy', 1)
  `).run(key.encrypted, key.iv, key.authTag);
}

let modelId = '';

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  app = createApp();
});

beforeEach(async () => {
  getDb().prepare('DELETE FROM api_keys').run();
  setSetting('ollama_emulation', 'open-loopback');
  seedGroq();
  getDb().prepare('UPDATE models SET supports_vision = 0, supports_tools = 0').run();
  getDb().prepare("UPDATE models SET enabled = 1 WHERE platform = 'groq'").run();
  const tags = await request('GET', '/api/tags');
  const listed = tags.body.models.find((m: any) =>
    m.name !== 'auto'
    && getDb().prepare("SELECT 1 FROM models WHERE platform = 'groq' AND model_id = ?").get(m.name));
  expect(listed).toBeDefined();
  modelId = listed.name;
});

afterAll(() => {
  delete process.env.ENCRYPTION_KEY;
});

describe('Ollama /api/show capabilities (#329)', () => {
  it('advertises vision for a vision model and tools when supported', async () => {
    getDb().prepare("UPDATE models SET supports_vision = 1, supports_tools = 1 WHERE platform = 'groq' AND model_id = ?").run(modelId);
    const shown = await request('POST', '/api/show', { model: modelId });
    expect(shown.status).toBe(200);
    expect(shown.body.capabilities).toEqual(expect.arrayContaining(['completion', 'tools', 'vision']));

    getDb().prepare("UPDATE models SET supports_vision = 1, supports_tools = 0 WHERE platform = 'groq' AND model_id = ?").run(modelId);
    const visionOnly = await request('POST', '/api/show', { model: modelId });
    expect(visionOnly.body.capabilities).toContain('vision');
    expect(visionOnly.body.capabilities).not.toContain('tools');
  });

  it('advertises auto capabilities from the listed models', async () => {
    const plain = await request('POST', '/api/show', { model: 'auto' });
    expect(plain.status).toBe(200);
    expect(plain.body.capabilities).toEqual(['completion']);

    getDb().prepare("UPDATE models SET supports_vision = 1 WHERE platform = 'groq' AND model_id = ?").run(modelId);
    const withVision = await request('POST', '/api/show', { model: 'auto' });
    expect(withVision.body.capabilities).toEqual(expect.arrayContaining(['completion', 'vision']));
    expect(withVision.body.capabilities).not.toContain('tools');

    getDb().prepare("UPDATE models SET supports_tools = 1 WHERE platform = 'groq' AND model_id = ?").run(modelId);
    const withTools = await request('POST', '/api/show', { model: 'auto' });
    expect(withTools.body.capabilities).toEqual(expect.arrayContaining(['completion', 'tools', 'vision']));
  });
});
