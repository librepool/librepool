import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { encrypt, decrypt } from '../../lib/crypto.js';
import { encryptProxyUrl, decryptProxyUrl } from '../../lib/key-proxy.js';
import { registerCustomChatModels } from '../../services/custom-model-register.js';
import { registerCustomMediaModel } from '../../services/custom-media-register.js';
import { mintDashboardToken } from '../helpers/auth.js';

// #564: besides the secret and the custom endpoint URL, an export has to
// carry the per-key settings an operator configured — proxy override, model
// scope, custom group label, monthly request/token caps — plus the models a
// custom endpoint serves and their capability flags, and restore all of it on
// import through both /import and the dashboard's /preview → /import-selected
// path.

const CUSTOM_URL = 'http://192.168.1.5:1234/v1';
const CUSTOM_PROXY = 'http://custom-proxy.example.com:8080';
const GOOGLE_PROXY = 'https://google-proxy.example.com:8443';

let dashToken = '';

async function withServer<T>(app: Express, fn: (base: string) => Promise<T>): Promise<T> {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  try {
    return await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    server.close();
  }
}

async function exportText(app: Express, format: string): Promise<string> {
  return withServer(app, async base => {
    const res = await fetch(`${base}/api/keys/export?format=${format}`, {
      headers: { Authorization: `Bearer ${dashToken}`, 'x-reauth-password': 'password123' },
    });
    return res.text();
  });
}

async function previewFile(app: Express, filename: string, content: string) {
  return withServer(app, async base => {
    const form = new FormData();
    form.append('files', new Blob([content], { type: 'text/plain' }), filename);
    const res = await fetch(`${base}/api/keys/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${dashToken}` },
      body: form,
    });
    return { status: res.status, body: await res.json() as any };
  });
}

async function postJson(app: Express, path: string, body: unknown) {
  return withServer(app, async base => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${dashToken}` },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as any };
  });
}

async function importFile(app: Express, filename: string, content: string) {
  return withServer(app, async base => {
    const form = new FormData();
    form.append('file', new Blob([content], { type: 'text/plain' }), filename);
    const res = await fetch(`${base}/api/keys/import`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${dashToken}` },
      body: form,
    });
    return { status: res.status, body: await res.json() as any };
  });
}

function resetData() {
  const db = getDb();
  db.prepare("DELETE FROM fallback_config WHERE model_db_id IN (SELECT id FROM models WHERE platform = 'custom')").run();
  db.prepare("DELETE FROM models WHERE platform = 'custom'").run();
  db.prepare("DELETE FROM embedding_models WHERE platform = 'custom'").run();
  db.prepare("DELETE FROM media_models WHERE platform = 'custom'").run();
  db.prepare('DELETE FROM api_keys').run();
}

function insertKey(opts: {
  platform: string;
  key: string;
  label: string;
  baseUrl?: string;
  proxyUrl?: string;
  modelScope?: string[];
  groupLabel?: string;
  requestCap?: number;
  tokenCap?: number;
}): number {
  const { encrypted, iv, authTag } = encrypt(opts.key);
  const proxy = encryptProxyUrl(opts.proxyUrl ?? '');
  const info = getDb().prepare(`
    INSERT INTO api_keys
      (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url,
       proxy_encrypted, proxy_iv, proxy_auth_tag, model_scope_json,
       monthly_request_cap, monthly_token_cap, group_label)
    VALUES (?, ?, ?, ?, ?, 'healthy', 1, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    opts.platform,
    opts.label,
    encrypted,
    iv,
    authTag,
    opts.baseUrl ?? null,
    proxy.encrypted,
    proxy.iv,
    proxy.authTag,
    opts.modelScope ? JSON.stringify(opts.modelScope) : null,
    opts.requestCap ?? 0,
    opts.tokenCap ?? 0,
    opts.groupLabel ?? null,
  );
  return Number(info.lastInsertRowid);
}

function seed() {
  resetData();
  const customKeyId = insertKey({
    platform: 'custom',
    key: 'sk-custom-1',
    label: 'Relay Box',
    baseUrl: CUSTOM_URL,
    proxyUrl: CUSTOM_PROXY,
    modelScope: ['llama3', 'qwen3'],
    groupLabel: 'Team Alpha',
    requestCap: 250,
    tokenCap: 750_000,
  });
  const db = getDb();
  registerCustomChatModels(db, CUSTOM_URL, customKeyId, [
    { modelId: 'llama3', supportsTools: false, supportsVision: true },
    { modelId: 'qwen3' },
  ]);
  registerCustomMediaModel(db, customKeyId, {
    modelId: 'sdxl-art',
    displayName: null,
    modality: 'image',
  });

  insertKey({
    platform: 'google',
    key: 'goog-secret-1',
    label: 'Google Work',
    proxyUrl: GOOGLE_PROXY,
    modelScope: ['gemini-2.5-flash', 'gemini-2.5-pro'],
    requestCap: 120,
    tokenCap: 50_000,
  });
}

function snapshot() {
  const db = getDb();
  const keys = (db.prepare(`
    SELECT platform, base_url, encrypted_key, iv, auth_tag,
           proxy_encrypted, proxy_iv, proxy_auth_tag,
           model_scope_json, monthly_request_cap, monthly_token_cap, group_label
      FROM api_keys
     ORDER BY platform
  `).all() as any[]).map(row => ({
    platform: row.platform,
    baseUrl: row.base_url ?? null,
    key: decrypt(row.encrypted_key, row.iv, row.auth_tag),
    proxyUrl: decryptProxyUrl(row) || null,
    modelScope: row.model_scope_json ? JSON.parse(row.model_scope_json) : null,
    requestCap: row.monthly_request_cap,
    tokenCap: row.monthly_token_cap,
    groupLabel: row.group_label ?? null,
  }));
  const models = (db.prepare(`
    SELECT model_id, supports_tools, supports_vision
      FROM models WHERE platform = 'custom' ORDER BY model_id
  `).all() as any[]).map(row => ({
    id: row.model_id,
    supportsTools: row.supports_tools === 1,
    supportsVision: row.supports_vision === 1,
  }));
  const media = (db.prepare(`
    SELECT model_id, modality
      FROM media_models WHERE platform = 'custom' ORDER BY model_id
  `).all() as any[]).map(row => ({ id: row.model_id, modality: row.modality }));
  return { keys, models, media };
}

function toImportKeys(previewBody: any): any[] {
  return previewBody.keys.map((row: any) => ({
    keyName: row.keyName,
    keyValue: row.keyValue,
    platform: row.detectedPlatform,
    ...(row.baseUrl ? { baseUrl: row.baseUrl } : {}),
    ...(row.models?.length ? { models: row.models } : {}),
    ...(row.proxyUrl ? { proxyUrl: row.proxyUrl } : {}),
    ...(row.modelScope?.length ? { modelScope: row.modelScope } : {}),
    ...(row.groupLabel ? { groupLabel: row.groupLabel } : {}),
    ...(row.monthlyRequestCap !== undefined ? { monthlyRequestCap: row.monthlyRequestCap } : {}),
    ...(row.monthlyTokenCap !== undefined ? { monthlyTokenCap: row.monthlyTokenCap } : {}),
  }));
}

describe('#564 per-key settings and custom models survive export/import', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    delete process.env.LIBREPOOL_BLOCK_PRIVATE_PROVIDER_URLS;
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
  });

  beforeEach(() => seed());

  it.each(['json', 'csv', 'env'])(
    'a %s export previews and re-imports through /import-selected with all fields intact',
    async (format) => {
      const before = snapshot();
      const text = await exportText(app, format);

      resetData();
      const preview = await previewFile(app, `keys.${format}`, text);
      expect(preview.status).toBe(200);
      expect(preview.body.keys).toHaveLength(2);

      const { status, body } = await postJson(app, '/api/keys/import-selected', {
        keys: toImportKeys(preview.body),
      });
      expect(status).toBe(200);
      expect(body.errors).toEqual([]);
      expect(body.imported).toBe(2);

      expect(snapshot()).toEqual(before);
    },
  );

  it('a JSON export re-imports through POST /import with all fields intact', async () => {
    const before = snapshot();
    const text = await exportText(app, 'json');

    resetData();
    const { status, body } = await importFile(app, 'keys.json', text);
    expect(status).toBe(200);
    expect(body.errors).toEqual([]);
    expect(body.imported).toBe(2);
    expect(snapshot()).toEqual(before);
  });

  it('older v1 JSON and three/four-column CSV files still parse without the new fields', async () => {
    resetData();
    const v1 = JSON.stringify({
      version: 1,
      exportedAt: '2026-01-01T00:00:00Z',
      source: 'librepool',
      keys: [{ platform: 'groq', key: 'gsk-old', label: 'Old Key' }],
    });
    const previewJson = await previewFile(app, 'keys.json', v1);
    expect(previewJson.body.keys).toHaveLength(1);
    expect(previewJson.body.keys[0].proxyUrl).toBeUndefined();

    const csv = 'platform,key,label\n"groq","gsk-old","Old Key"\n';
    const previewCsv = await previewFile(app, 'keys.csv', csv);
    expect(previewCsv.body.keys).toHaveLength(1);
    expect(previewCsv.body.keys[0].monthlyRequestCap).toBeUndefined();
  });
});
