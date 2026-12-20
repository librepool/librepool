// #573: the Gemini inbound route passed its 8192 fallback as a client
// maxTokens, so the per-request token-budget guardrail rejected (413) every
// Gemini CLI request whose budget was below input + 8192 instead of capping
// max_tokens to the remainder like the Ollama surface does.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, getUnifiedApiKey, initDb, setSetting } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { REQUEST_MAX_TOKENS_BUDGET_SETTING } from '../../lib/guardrails.js';

describe('Gemini token-budget interaction (#573)', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
  });

  beforeEach(() => {
    const db = getDb();
    db.prepare('DELETE FROM api_keys').run();
    const key = encrypt('gsk_gemini_budget_test');
    db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
      VALUES ('groq', 'gemini-budget', ?, ?, ?, 'healthy', 1)
    `).run(key.encrypted, key.iv, key.authTag);
  });

  afterEach(() => vi.restoreAllMocks());

  it('caps a no-maxOutputTokens request to the budget remainder instead of 413 (#573)', async () => {
    setSetting(REQUEST_MAX_TOKENS_BUDGET_SETTING, '2000');
    const originalFetch = global.fetch;
    let upstream: any;
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).includes('api.groq.com/openai/v1/chat/completions')) {
        upstream = JSON.parse(String(init?.body));
        return Response.json({
          id: 'x', object: 'chat.completion', created: 1, model: 'x',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        });
      }
      return originalFetch(url, init);
    });
    try {
      const server = app.listen(0, '127.0.0.1');
      if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
      const port = (server.address() as { port: number }).port;
      const res = await fetch(`http://127.0.0.1:${port}/v1beta/models/gemini-2.5-flash:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': getUnifiedApiKey() },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hello' }] }] }),
      });
      await res.text();
      server.close();
      expect(res.status).toBe(200);
      expect(upstream.max_tokens).toBeLessThanOrEqual(2000);
      expect(upstream.max_tokens).toBeGreaterThan(0);
    } finally {
      setSetting(REQUEST_MAX_TOKENS_BUDGET_SETTING, '0');
    }
  });

  it('honors an explicit maxOutputTokens but still caps it to the budget (#573)', async () => {
    setSetting(REQUEST_MAX_TOKENS_BUDGET_SETTING, '2000');
    const originalFetch = global.fetch;
    let upstream: any;
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).includes('api.groq.com/openai/v1/chat/completions')) {
        upstream = JSON.parse(String(init?.body));
        return Response.json({
          id: 'x', object: 'chat.completion', created: 1, model: 'x',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        });
      }
      return originalFetch(url, init);
    });
    try {
      const server = app.listen(0, '127.0.0.1');
      if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
      const port = (server.address() as { port: number }).port;
      const res = await fetch(`http://127.0.0.1:${port}/v1beta/models/gemini-2.5-flash:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': getUnifiedApiKey() },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
          generationConfig: { maxOutputTokens: 64 },
        }),
      });
      await res.text();
      server.close();
      expect(res.status).toBe(200);
      expect(upstream.max_tokens).toBe(64);
    } finally {
      setSetting(REQUEST_MAX_TOKENS_BUDGET_SETTING, '0');
    }
  });
});
