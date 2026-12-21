import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';

async function postRaw(app: Express, path: string, rawBody: string, headers: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${getUnifiedApiKey()}`,
      ...headers,
    },
    body: rawBody,
  });
  const text = await res.text();
  server.close();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* SSE body */ }
  return { status: res.status, body: json, text };
}

function deepSchemaJson(depth: number): string {
  // `{"type":"object","properties":{"a": ...}}` nested `depth` times.
  return '{"type":"object","properties":{"a":'.repeat(depth) + '{"type":"string"}' + '}}'.repeat(depth);
}

describe('#366 deeply nested request JSON never leaks a RangeError 500', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
  });

  beforeEach(() => {
    initDb(':memory:');
    app = createApp();
    const key = encrypt('gsk_deep_json_test');
    getDb().prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
      VALUES ('google', 'deep-json-test', ?, ?, ?, 'healthy', 1)
    `).run(key.encrypted, key.iv, key.authTag);
  });

  afterEach(() => vi.restoreAllMocks());

  it('rejects a /v1/chat/completions request with a 20,000-deep tool schema with a bounded 400', async () => {
    const body = `{"model":"auto","messages":[{"role":"user","content":"hi"}],` +
      `"tools":[{"type":"function","function":{"name":"deep","parameters":${deepSchemaJson(20_000)}}}]}`;
    const { status, body: json, text } = await postRaw(app, '/v1/chat/completions', body);
    expect(status).toBe(400);
    expect(text).not.toContain('Maximum call stack');
    expect(json?.error?.type).toBe('invalid_request_error');
    expect(json?.error?.code).toBe('request_too_deep');
  });

  it('rejects a /v1/messages tool_result content object nested 8,000 deep with a bounded 400', async () => {
    let deep = '';
    for (let i = 0; i < 8_000; i++) deep += '{"a":';
    deep += '{"leaf":1}';
    for (let i = 0; i < 8_000; i++) deep += '}';
    const body = `{"model":"claude-sonnet-4-5","max_tokens":64,"messages":[` +
      `{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_1","content":${deep}}]}]}`;
    const { status, body: json, text } = await postRaw(app, '/v1/messages', body, {
      'x-api-key': getUnifiedApiKey(),
      'anthropic-version': '2023-06-01',
    });
    expect(status).toBe(400);
    expect(text).not.toContain('Maximum call stack');
    expect(json?.error?.type).toBe('invalid_request_error');
    expect(json?.error?.code).toBe('request_too_deep');
  });

  it('still lets a 100-deep body reach routing (cap is generous, not a false rejection)', async () => {
    const body = `{"model":"auto","messages":[{"role":"user","content":"hi"}],` +
      `"tools":[{"type":"function","function":{"name":"deep","parameters":${deepSchemaJson(100)}}}]}`;
    const { status, body: json } = await postRaw(app, '/v1/chat/completions', body);
    expect(json?.error?.code).not.toBe('request_too_deep');
    expect(status).not.toBe(500);
  });

  it('ignores JSON braces and brackets inside strings when measuring depth', async () => {
    const body = `{"model":"auto","messages":[{"role":"user","content":"${'{{{{[[[['.repeat(500)}"}]}`;
    const { status, body: json } = await postRaw(app, '/v1/chat/completions', body);
    expect(json?.error?.code).not.toBe('request_too_deep');
    expect(status).not.toBe(500);
  });
});
