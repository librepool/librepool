import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { resetServedModelObservations } from '../../lib/served-model.js';
import { runFusion, runModelCall } from '../../services/fusion.js';
import { setRoutingStrategy, type RouteResult } from '../../services/router.js';
import type { ChatMessage } from '@librepool/shared/types.js';

const MESSAGES: ChatMessage[] = [{ role: 'user', content: 'hi' }];

function servedModelWarns(): string[] {
  return vi.mocked(console.warn).mock.calls.map(c => String(c[0])).filter(m => m.startsWith('[ServedModel]'));
}

function addKey(platform: string): number {
  const { encrypted, iv, authTag } = encrypt(`test-${platform}-key`);
  const result = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, 'fusion-served-model-test', ?, ?, ?, 'healthy', 1)
  `).run(platform, encrypted, iv, authTag);
  return Number(result.lastInsertRowid);
}

describe('fusion served-model drift guard (#160)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    setRoutingStrategy('priority');
  });

  beforeEach(() => {
    resetServedModelObservations();
    const db = getDb();
    db.prepare('DELETE FROM api_keys').run();
    db.prepare('DELETE FROM requests').run();
    db.prepare('DELETE FROM rate_limit_usage').run();
    db.prepare("DELETE FROM settings WHERE key = 'fusion_config'").run();
    vi.spyOn(console, 'warn');
  });

  afterEach(() => vi.restoreAllMocks());

  function fakeRoute(modelId: string, model: string): RouteResult {
    return {
      provider: {
        chatCompletion: async () => ({
          id: 'c1', object: 'chat.completion', created: 1, model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        }),
      } as any,
      modelId,
      modelDbId: 991001,
      apiKey: 'test-key',
      keyId: 771001,
      platform: 'fakefusion',
      displayName: 'Fake Fusion Model',
      rpdLimit: null,
      tpdLimit: null,
    } as RouteResult;
  }

  it('panel slot: persists upstream drift while keeping requested_model = fusion', async () => {
    const modelId = 'fake-fusion-served-model';
    const route = fakeRoute(modelId, 'gemma-3-27b-it');
    const outcome = await runModelCall(() => route, MESSAGES, {} as any, 10, 1);
    expect(outcome.ok).toBe(true);
    const row = getDb().prepare(
      'SELECT model_id, requested_model, served_model, status FROM requests ORDER BY id DESC LIMIT 1',
    ).get() as { model_id: string; requested_model: string | null; served_model: string | null; status: string };
    expect(row).toEqual({ model_id: modelId, requested_model: 'fusion', served_model: 'gemma-3-27b-it', status: 'success' });
    const warns = servedModelWarns();
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain(`platform=fakefusion requested=${modelId} served=gemma-3-27b-it`);
  });

  it('panel slot: cosmetic match writes NULL and does not warn', async () => {
    const modelId = 'fake-fusion-cosmetic';
    const route = fakeRoute(modelId, `some-org/${modelId}:free`.toUpperCase());
    const outcome = await runModelCall(() => route, MESSAGES, {} as any, 10, 1);
    expect(outcome.ok).toBe(true);
    const row = getDb().prepare('SELECT served_model FROM requests ORDER BY id DESC LIMIT 1').get() as { served_model: string | null };
    expect(row.served_model).toBeNull();
    expect(servedModelWarns()).toHaveLength(0);
  });

  it('streaming judge: persists upstream drift from the first chunk model', async () => {
    const db = getDb();
    const pick = (platform: string) => (db.prepare(
      'SELECT m.model_id FROM models m WHERE m.platform = ? AND m.enabled = 1 ORDER BY m.intelligence_rank LIMIT 1',
    ).get(platform) as { model_id: string }).model_id;
    const groqModel = pick('groq');
    const cerebrasModel = pick('cerebras');
    const kiloModel = pick('kilo');
    addKey('groq');
    addKey('cerebras');
    addKey('kilo');

    const enc = new TextEncoder();
    const frames = (model: string, content: string) => sseStream(enc, [
      `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
      'data: [DONE]\n\n',
    ]);
    const origFetch = global.fetch;
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      const u = typeof url === 'string' ? url : url.toString();
      if (!/groq\.com|cerebras\.ai|api\.kilo|openrouter\.ai|opencode\.ai|models\.github/.test(u)) {
        return origFetch(url as any, init as any);
      }
      const body = typeof (init as any)?.body === 'string' ? JSON.parse((init as any).body) : {};
      const first = body?.messages?.[0];
      const isJudge = first?.role === 'system' && String(first.content).startsWith('You are the final author');
      if (!isJudge) {
        return new Response(JSON.stringify({
          id: 'chatcmpl-p', object: 'chat.completion', created: 1, model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'panel answer' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (body.model === kiloModel) {
        return new Response(frames('gemma-3-27b-it', 'JUDGE ANSWER'), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return new Response(frames(body.model, 'CHAIN JUDGE ANSWER'), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    });

    const result = await runFusion({
      messages: MESSAGES,
      config: { models: [groqModel, cerebrasModel], judge: kiloModel, strategy: 'synthesize', expose_panel: false },
      options: {} as any,
      estimatedTokens: 10,
      hooks: { onJudgeDelta: () => {} },
    });
    expect(result.response.choices[0].message.content).toBe('JUDGE ANSWER');
    const judgeRow = getDb().prepare(
      "SELECT model_id, requested_model, served_model, status FROM requests WHERE model_id = ? AND status = 'success' ORDER BY id DESC LIMIT 1",
    ).get(kiloModel) as { model_id: string; requested_model: string | null; served_model: string | null; status: string };
    expect(judgeRow).toEqual({ model_id: kiloModel, requested_model: 'fusion', served_model: 'gemma-3-27b-it', status: 'success' });
    expect(servedModelWarns().some(w => w.includes(`platform=kilo requested=${kiloModel} served=gemma-3-27b-it`))).toBe(true);
  });
});

function sseStream(enc: TextEncoder, frames: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({ start(c) { for (const f of frames) c.enqueue(enc.encode(f)); c.close(); } });
}
