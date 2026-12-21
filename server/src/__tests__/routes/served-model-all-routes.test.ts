import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey, setSetting } from '../../db/index.js';
import { resetServedModelObservations } from '../../lib/served-model.js';
import { mintDashboardToken } from '../helpers/auth.js';

// #160: served-model drift guard on /v1/responses, /v1/messages and the
// Ollama/Gemini inbound wires (previously only /v1/chat/completions).

let dashToken = '';

async function request(app: Express, method: string, path: string, body?: any, headers: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  server.close();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* SSE body */ }
  return { status: res.status, headers: res.headers, text, body: json };
}

function unifiedHeaders() {
  return { Authorization: `Bearer ${getUnifiedApiKey()}` };
}

function anthropicHeaders() {
  return { 'x-api-key': getUnifiedApiKey(), 'anthropic-version': '2023-06-01' };
}

function sse(...payloads: object[]) {
  return payloads.map(p => `data: ${JSON.stringify(p)}\n\n`).join('') + 'data: [DONE]\n\n';
}

function mockUpstream(opts: { upstreamModel: string; stream?: boolean }) {
  const origFetch = global.fetch;
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const urlStr = typeof url === 'string' ? url : url.toString();
    if (!urlStr.includes('api.groq.com')) return origFetch(url as any, init as any);
    if (opts.stream) {
      const chunk = (delta: object, finish: string | null = null) => ({
        id: 'c1', object: 'chat.completion.chunk', created: 1, model: opts.upstreamModel,
        choices: [{ index: 0, delta, finish_reason: finish }],
      });
      return new Response(sse(
        chunk({ role: 'assistant' }),
        chunk({ content: 'hello' }),
        chunk({}, 'stop'),
      ), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return new Response(JSON.stringify({
      id: 'chatcmpl-served', object: 'chat.completion', created: 1, model: opts.upstreamModel,
      choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
}

function lastRequestRow(): any {
  return getDb().prepare(
    'SELECT id, model_id, served_model, status, requested_model FROM requests ORDER BY id DESC LIMIT 1',
  ).get();
}

function servedModelWarns(): string[] {
  return vi.mocked(console.warn).mock.calls
    .map(c => String(c[0]))
    .filter(m => m.startsWith('[ServedModel]'));
}

describe('served-model drift guard on responses, messages and inbound wires (#160)', () => {
  let app: Express;
  let groqModelId: string;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
    groqModelId = (getDb().prepare(`
      SELECT m.model_id FROM models m
      JOIN fallback_config fc ON fc.model_db_id = m.id
      WHERE m.platform = 'groq' AND m.enabled = 1
      ORDER BY fc.priority LIMIT 1
    `).get() as { model_id: string }).model_id;
  });

  beforeEach(async () => {
    resetServedModelObservations();
    const db = getDb();
    db.prepare('DELETE FROM api_keys').run();
    db.prepare('DELETE FROM requests').run();
    db.prepare('DELETE FROM rate_limit_cooldowns').run();
    db.prepare('DELETE FROM rate_limit_usage').run();
    db.prepare("DELETE FROM settings WHERE key = 'fusion_config'").run();
    setSetting('ollama_emulation', 'open-loopback');
    const addKey = await request(app, 'POST', '/api/keys',
      { platform: 'groq', key: 'gsk_served_model_all_routes', label: 'served-model' },
      { Authorization: `Bearer ${dashToken}` });
    expect(addKey.status).toBe(201);
    vi.spyOn(console, 'warn');
  });

  afterEach(() => vi.restoreAllMocks());

  it('/v1/responses non-stream: persists drift and warns, response model unchanged', async () => {
    mockUpstream({ upstreamModel: 'gemma-3-27b-it' });
    const { status, body } = await request(app, 'POST', '/v1/responses', {
      model: groqModelId, input: 'drift test',
    }, unifiedHeaders());
    expect(status).toBe(200);
    expect(body.model).toBe(groqModelId);
    const row = lastRequestRow();
    expect(row.status).toBe('success');
    expect(row.model_id).toBe(groqModelId);
    expect(row.served_model).toBe('gemma-3-27b-it');
    const warns = servedModelWarns();
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain(`platform=groq requested=${groqModelId} served=gemma-3-27b-it`);
  });

  it('/v1/responses stream: persists drift and warns, response model unchanged', async () => {
    mockUpstream({ upstreamModel: 'mystery-substitute-model', stream: true });
    const { status, text } = await request(app, 'POST', '/v1/responses', {
      model: groqModelId, input: 'stream drift', stream: true,
    }, unifiedHeaders());
    expect(status).toBe(200);
    expect(text).toContain('response.completed');
    expect(text).not.toContain('"model":"mystery-substitute-model"');
    const row = lastRequestRow();
    expect(row.status).toBe('success');
    expect(row.served_model).toBe('mystery-substitute-model');
    expect(servedModelWarns()[0]).toContain(`platform=groq requested=${groqModelId} served=mystery-substitute-model`);
  });

  it('/v1/messages non-stream: persists drift and warns, response model unchanged', async () => {
    mockUpstream({ upstreamModel: 'gemma-3-27b-it' });
    const { status, body } = await request(app, 'POST', '/v1/messages', {
      model: groqModelId, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }],
    }, anthropicHeaders());
    expect(status).toBe(200);
    expect(body.model).toBe(groqModelId);
    const row = lastRequestRow();
    expect(row.status).toBe('success');
    expect(row.served_model).toBe('gemma-3-27b-it');
    expect(servedModelWarns()[0]).toContain(`platform=groq requested=${groqModelId} served=gemma-3-27b-it`);
  });

  it('/v1/messages stream: persists drift and warns, message_start model unchanged', async () => {
    mockUpstream({ upstreamModel: 'mystery-substitute-model', stream: true });
    const { status, text } = await request(app, 'POST', '/v1/messages', {
      model: groqModelId, max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }],
    }, anthropicHeaders());
    expect(status).toBe(200);
    expect(text).toContain('event: message_start');
    expect(text).not.toContain('"model":"mystery-substitute-model"');
    const row = lastRequestRow();
    expect(row.status).toBe('success');
    expect(row.served_model).toBe('mystery-substitute-model');
    expect(servedModelWarns()[0]).toContain(`platform=groq requested=${groqModelId} served=mystery-substitute-model`);
  });

  it('cosmetic match writes NULL and does not warn on /v1/responses and /v1/messages', async () => {
    mockUpstream({ upstreamModel: `some-org/${groqModelId}:free`.toUpperCase() });
    expect((await request(app, 'POST', '/v1/responses', {
      model: groqModelId, input: 'cosmetic',
    }, unifiedHeaders())).status).toBe(200);
    expect(lastRequestRow().served_model).toBeNull();

    expect((await request(app, 'POST', '/v1/messages', {
      model: groqModelId, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }],
    }, anthropicHeaders())).status).toBe(200);
    expect(lastRequestRow().served_model).toBeNull();
    expect(servedModelWarns()).toHaveLength(0);
  });

  it('inbound Ollama streaming: persists drift and warns', async () => {
    mockUpstream({ upstreamModel: 'gemma-3-27b-it', stream: true });
    const { status } = await request(app, 'POST', '/api/chat', {
      model: 'auto', messages: [{ role: 'user', content: 'hi' }],
    });
    expect(status).toBe(200);
    const row = lastRequestRow();
    expect(row.status).toBe('success');
    expect(row.served_model).toBe('gemma-3-27b-it');
    expect(servedModelWarns()[0]).toContain(`platform=groq requested=${row.model_id} served=gemma-3-27b-it`);
  });

  it('inbound Gemini non-stream: persists drift and warns', async () => {
    mockUpstream({ upstreamModel: 'gemma-3-27b-it' });
    const { status } = await request(app, 'POST', '/v1beta/models/gemini-2.5-flash:generateContent', {
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    }, { 'x-goog-api-key': getUnifiedApiKey() });
    expect(status).toBe(200);
    const row = lastRequestRow();
    expect(row.status).toBe('success');
    expect(row.served_model).toBe('gemma-3-27b-it');
    expect(servedModelWarns()[0]).toContain(`platform=groq requested=${row.model_id} served=gemma-3-27b-it`);
  });
});
