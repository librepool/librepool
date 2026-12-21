import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';
import {
  recordModelFailureTimestamp,
  setTruncationStreak,
  setEmptyCompletionStreak,
  resetModelFailureWindows,
  resetTruncationStreaks,
  resetEmptyCompletionStreaks,
  hasModelFailureWindowForTests,
  hasTruncationStreakForTests,
  hasEmptyCompletionStreakForTests,
} from '../../lib/fallback-loop-registries.js';

// #105 / T66: deleting a key or model must forget its fallback-loop failure
// windows and route streaks so a long-lived server does not accumulate them.

let app: Express;
let dashToken = '';

async function request(method: string, path: string, body?: unknown) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(isGatedApiPath(path) ? { Authorization: `Bearer ${dashToken}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: data };
}

function insertKey(id: number, platform: string, opts: { baseUrl?: string } = {}): number {
  const enc = encrypt(`sk-${platform}-${id}`);
  getDb().prepare(`
    INSERT INTO api_keys (id, platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
    VALUES (?, ?, ?, ?, ?, ?, 'healthy', 1, ?)
  `).run(id, platform, `${platform}-${id}`, enc.encrypted, enc.iv, enc.authTag, opts.baseUrl ?? null);
  return id;
}

function insertModel(id: number, platform: string, modelId: string, opts: { keyId?: number | null; scope?: string; source?: string } = {}): number {
  getDb().prepare(`
    INSERT INTO models (id, platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled, key_id, source, endpoint_scope)
    VALUES (?, ?, ?, ?, 50, 50, 'Small', 1, ?, ?, ?)
  `).run(id, platform, modelId, modelId, opts.keyId ?? null, opts.source ?? 'user', opts.scope ?? '');
  return id;
}

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
});

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  initDb(':memory:');
  app = createApp();
  dashToken = mintDashboardToken();
  resetModelFailureWindows();
  resetTruncationStreaks();
  resetEmptyCompletionStreaks();
});

vi.mock('../../providers/index.js', async (importOriginal) => {
  const actual = await importOriginal() as any;
  return { ...actual };
});

describe('DELETE /api/keys/:id prunes fallback-loop streaks (#105)', () => {
  it('drops both streaks for the deleted key, leaving sibling keys and failure windows', async () => {
    const doomed = insertKey(950001, 'mistral');
    const sibling = insertKey(950002, 'mistral');
    recordModelFailureTimestamp(950010, Date.now());
    setTruncationStreak('mistral', 'model-a', doomed, 2);
    setTruncationStreak('mistral', 'model-a', sibling, 2);
    setEmptyCompletionStreak('mistral', 'model-a', doomed, 1);
    setEmptyCompletionStreak('mistral', 'model-a', sibling, 1);

    expect((await request('DELETE', `/api/keys/${doomed}`)).status).toBe(200);

    expect(hasTruncationStreakForTests('mistral', 'model-a', doomed)).toBe(false);
    expect(hasEmptyCompletionStreakForTests('mistral', 'model-a', doomed)).toBe(false);
    expect(hasTruncationStreakForTests('mistral', 'model-a', sibling)).toBe(true);
    expect(hasEmptyCompletionStreakForTests('mistral', 'model-a', sibling)).toBe(true);
    // No model was deleted by this cascade, so its failure window stays.
    expect(hasModelFailureWindowForTests(950010)).toBe(true);
  });
});

describe('model deletion prunes fallback-loop state (#105)', () => {
  it('forgets the failure window and streaks for the deleted model, leaving siblings', async () => {
    const keyId = insertKey(950020, 'groq');
    const id = insertModel(950021, 'groq', 'model-105', { source: 'catalog' });
    const siblingId = insertModel(950022, 'groq', 'model-105-other', { source: 'catalog' });
    recordModelFailureTimestamp(id, Date.now());
    recordModelFailureTimestamp(siblingId, Date.now());
    setTruncationStreak('groq', 'model-105', keyId, 2);
    setTruncationStreak('groq', 'model-105-other', keyId, 2);
    setEmptyCompletionStreak('groq', 'model-105', keyId, 1);
    setEmptyCompletionStreak('groq', 'model-105-other', keyId, 1);

    expect((await request('DELETE', `/api/models/${id}`)).status).toBe(200);

    expect(hasModelFailureWindowForTests(id)).toBe(false);
    expect(hasTruncationStreakForTests('groq', 'model-105', keyId)).toBe(false);
    expect(hasEmptyCompletionStreakForTests('groq', 'model-105', keyId)).toBe(false);
    expect(hasModelFailureWindowForTests(siblingId)).toBe(true);
    expect(hasTruncationStreakForTests('groq', 'model-105-other', keyId)).toBe(true);
    expect(hasEmptyCompletionStreakForTests('groq', 'model-105-other', keyId)).toBe(true);
  });

  it('forgets custom model state and its unused endpoint key streaks', async () => {
    const scope = 'http://127.0.0.1:11434/v1';
    const keyId = insertKey(950030, 'custom', { baseUrl: scope });
    const modelId = 'custom-105';
    const id = insertModel(950031, 'custom', modelId, { keyId, scope });
    recordModelFailureTimestamp(id, Date.now());
    setTruncationStreak('custom', modelId, keyId, 2);
    setEmptyCompletionStreak('custom', modelId, keyId, 1);

    expect((await request('DELETE', `/api/models/custom/${id}`)).status).toBe(200);

    expect(getDb().prepare('SELECT 1 FROM api_keys WHERE id = ?').get(keyId)).toBeUndefined();
    expect(hasModelFailureWindowForTests(id)).toBe(false);
    expect(hasTruncationStreakForTests('custom', modelId, keyId)).toBe(false);
    expect(hasEmptyCompletionStreakForTests('custom', modelId, keyId)).toBe(false);
  });
});
