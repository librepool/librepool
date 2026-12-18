import { describe, it, expect, beforeAll } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { mintDashboardToken } from '../helpers/auth.js';

let app: Express;
let token: string;

describe('GET /api/keys custom model kind order (#559)', () => {
  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    token = mintDashboardToken();

    const db = getDb();
    const enc = encrypt('sk-custom-order');
    const keyId = Number(db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, base_url, enabled, status)
      VALUES ('custom', 'Order relay', ?, ?, ?, 'https://relay.example/v1', 1, 'healthy')
    `).run(enc.encrypted, enc.iv, enc.authTag).lastInsertRowid);

    db.prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, key_id)
      VALUES ('custom', 'chat-model', 'Chat model', 50, 50, ?)
    `).run(keyId);
    db.prepare(`
      INSERT INTO embedding_models (family, platform, model_id, display_name, dimensions, key_id)
      VALUES ('custom', 'custom', 'embed-model', 'Embed model', 8, ?)
    `).run(keyId);
    for (const [modality, modelId, displayName] of [
      ['image', 'image-model', 'Image model'],
      ['audio', 'audio-model', 'Audio model'],
      ['transcription', 'stt-model', 'Stt model'],
      ['search', 'search-model', 'Search model'],
      ['decision', 'decision-model', 'Decision model'],
    ]) {
      db.prepare(`
        INSERT INTO media_models (platform, model_id, display_name, modality, key_id)
        VALUES ('custom', ?, ?, ?, ?)
      `).run(modelId, displayName, modality, keyId);
    }
  });

  it('sorts search and decision media models after transcription, not before chat', async () => {
    const server = app.listen(0, '127.0.0.1');
    if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
    const addr = server.address() as { port: number };
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/keys`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const keys = await res.json() as { platform: string; baseUrl: string | null; models?: { kind: string }[] }[];
    server.close();

    expect(res.status).toBe(200);
    const custom = keys.find(k => k.platform === 'custom' && k.baseUrl === 'https://relay.example/v1');
    expect(custom?.models?.map(m => m.kind)).toEqual([
      'chat', 'embedding', 'image', 'audio', 'transcription', 'search', 'decision',
    ]);
  });
});
