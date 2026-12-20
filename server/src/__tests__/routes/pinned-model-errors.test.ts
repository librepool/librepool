import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey, setSetting } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { setRoutingStrategy } from '../../services/router.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';

// #29 [T23] / #86 pinned-model error tiers across surfaces: what each
// surface answers when a client pins a model that cannot serve — disabled,
// enabled-but-no-key, or unknown. Assertions are on the wire: HTTP status
// plus the error code/type each surface actually renders.
//
// Unified tiers (#86):
// - Unknown/disabled model → 404 on every surface: /v1/chat/completions +
//   /v1/completions answer 404 model_not_found; /v1/responses now answers
//   404 model_not_found (matching its error code/type/message wording);
//   /v1/messages answers 404 not_found_error; /api/chat (Ollama) answers 404
//   message-only (no code field on that wire).
// - Enabled-but-no-key → 503 on every surface: no_providers_configured on
//   /v1/chat/completions, /v1/completions, /v1/responses (from the fallback
//   loop), and /api/chat (message-only); /v1/messages renders the exhaustion
//   kind as 503 overloaded_error + code no_providers_configured (deliberate
//   Anthropic remap, out of scope).
// - The Ollama surface is gated: emulation off by default → 404 "Ollama
//   emulation is disabled" for ANY model, pinned or not.
// - Claude-family alias on /v1/messages: never a model_not_found error —
//   it auto-routes by design (classifyClaudeFamily). With nothing servable
//   configured it 503s as no_providers_configured, not 404.

let app: Express;
let dashToken = '';

async function request(method: string, path: string, body?: any, headers: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(isGatedApiPath(path) && !('Authorization' in headers) ? { Authorization: `Bearer ${dashToken}` } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  server.close();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* SSE / non-JSON */ }
  return { status: res.status, body: json, text };
}

function authHeaders() {
  return { Authorization: `Bearer ${getUnifiedApiKey()}` };
}

function addKey(platform: string): void {
  const secret = encrypt(`${platform}-pinned-errors-key`);
  getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, 'pinned-errors', ?, ?, ?, 'healthy', 1)
  `).run(platform, secret.encrypted, secret.iv, secret.authTag);
}

// One groq row per scenario, own group each (unique display names), so a pin
// resolves to exactly that row. Also mirrored into the active profile's
// profile_models (the disabled-routing test does the same): /v1/messages
// auto-routing reads the profile chain, so without this the Claude-alias
// row finds zero candidates and 503s on "no enabled model".
function addModel(modelId: string, displayName: string, enabled: number, priority: number): number {
  const db = getDb();
  const inserted = db.prepare(`
    INSERT INTO models (
      platform, model_id, display_name, intelligence_rank, speed_rank, size_label,
      rpm_limit, rpd_limit, tpm_limit, tpd_limit, monthly_token_budget,
      context_window, enabled, supports_vision, supports_tools
    )
    VALUES ('groq', ?, ?, ?, ?, 'Small', NULL, NULL, NULL, NULL, '~1M', 128000, ?, 0, 1)
  `).run(modelId, displayName, priority, priority, enabled);
  const id = Number(inserted.lastInsertRowid);
  db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, ?, 1)').run(id, priority);
  const profile = db.prepare("SELECT value FROM settings WHERE key = 'active_profile_id'").get() as { value: string } | undefined;
  if (profile) {
    db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, ?, 1)')
      .run(Number(profile.value), id, priority);
  }
  return id;
}

function mockUpstream() {
  const origFetch = global.fetch;
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const u = typeof url === 'string' ? url : url.toString();
    if (u.includes('api.groq.com')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: () => Promise.resolve({
          id: 'chatcmpl-x', object: 'chat.completion', created: 1, model: 'default',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
        }),
      } as any;
    }
    return origFetch(url, init);
  });
}

beforeEach(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  app = createApp();
  dashToken = mintDashboardToken();
  setRoutingStrategy('priority');
  const db = getDb();
  db.prepare('DELETE FROM api_keys').run();
  db.prepare('DELETE FROM profile_models').run();
  db.prepare('DELETE FROM fallback_config').run();
  db.prepare('DELETE FROM models').run();
  // /api/chat is gated off by default (404 "Ollama emulation is disabled");
  // key-required keeps the bearer auth the other surfaces use.
  setSetting('ollama_emulation', 'key-required');
  mockUpstream();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const MESSAGES = [{ role: 'user', content: 'hi' }];

// Each scenario body is built per-surface by the caller; `model` is the pin.
const SURFACES = [
  {
    name: '/v1/chat/completions',
    body: (model: string) => ({ model, messages: MESSAGES }),
  },
  {
    name: '/v1/completions',
    body: (model: string) => ({ model, prompt: 'hi' }),
  },
  {
    name: '/v1/responses',
    body: (model: string) => ({ model, input: 'hi' }),
  },
  {
    name: '/api/chat',
    body: (model: string) => ({ model, stream: false, messages: MESSAGES }),
  },
] as const;

describe('pinned-model errors per surface (#29)', () => {
  describe('unknown id (never in the catalog)', () => {
    it.each(SURFACES.filter(s => s.name !== '/v1/responses'))(
      '%s → 404 model_not_found (message-only on /api/chat)', async (surface) => {
        const res = await request('POST', surface.name, surface.body('no-such-model-xyz'), authHeaders());
        expect(res.status).toBe(404);
        if (surface.name === '/api/chat') {
          // Ollama wire: `{ error: <string> }` — no code field at all.
          expect(typeof res.body.error).toBe('string');
          expect(res.body.error).toContain('no-such-model-xyz');
        } else {
          expect(res.body.error.code).toBe('model_not_found');
        }
      },
    );

    it('/v1/messages → 404 not_found_error', async () => {
      const res = await request('POST', '/v1/messages', {
        model: 'no-such-model-xyz', max_tokens: 64, messages: MESSAGES,
      }, authHeaders());
      expect(res.status).toBe(404);
      expect(res.body.error.type).toBe('not_found_error');
      expect(res.body.error.message).toContain('no-such-model-xyz');
    });

    // #86: /v1/responses now agrees with /v1/chat/completions on 404.
    it('/v1/responses → 404 model_not_found "is not in the catalog"', async () => {
      const res = await request('POST', '/v1/responses', { model: 'no-such-model-xyz', input: 'hi' }, authHeaders());
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('model_not_found');
      expect(res.body.error.message).toContain('is not in the catalog');
    });
  });

  describe('catalog-disabled model (models.enabled = 0)', () => {
    beforeEach(() => {
      addKey('groq');
      addModel('disabled-pinned', 'Disabled Pinned Model', 0, 1);
    });

    it.each(SURFACES.filter(s => s.name !== '/api/chat'))(
      '%s → 404 model_not_found', async (surface) => {
        const res = await request('POST', surface.name, surface.body('disabled-pinned'), authHeaders());
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('model_not_found');
      },
    );

    // #86: disabled is its own 404 tier on /api/chat too, not the 503 no-key tier.
    it('/api/chat → 404 (disabled tier, message-only body)', async () => {
      const res = await request('POST', '/api/chat', {
        model: 'disabled-pinned', stream: false, messages: MESSAGES,
      }, authHeaders());
      expect(res.status).toBe(404);
      expect(typeof res.body.error).toBe('string');
      expect(res.body.error).toContain('is disabled');
    });

    it('/v1/responses → 404 model_not_found "is disabled"', async () => {
      const res = await request('POST', '/v1/responses', { model: 'disabled-pinned', input: 'hi' }, authHeaders());
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('model_not_found');
      expect(res.body.error.message).toContain('is disabled');
    });

    it('/v1/messages → 404 not_found_error "is disabled"', async () => {
      const res = await request('POST', '/v1/messages', {
        model: 'disabled-pinned', max_tokens: 64, messages: MESSAGES,
      }, authHeaders());
      expect(res.status).toBe(404);
      expect(res.body.error.type).toBe('not_found_error');
      expect(res.body.error.message).toContain('is disabled');
    });
  });

  describe('enabled model with no provider key', () => {
    beforeEach(() => {
      // No groq key at all.
      addModel('keyless-pinned', 'Keyless Pinned Model', 1, 1);
    });

    it.each(['/v1/chat/completions', '/v1/completions'])('%s → 503 no_providers_configured', async (path) => {
      const surface = SURFACES.find(s => s.name === path)!;
      const res = await request('POST', path, surface.body('keyless-pinned'), authHeaders());
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('no_providers_configured');
      expect(res.body.error.type).toBe('service_unavailable');
    });

    // /v1/responses agrees with /v1/chat/completions here — the enabled row
    // sets preferredModel, routing exhausts in the fallback loop, and the
    // loop's 503 no_providers_configured is what reaches the client.
    it('/v1/responses → 503 no_providers_configured', async () => {
      const res = await request('POST', '/v1/responses', { model: 'keyless-pinned', input: 'hi' }, authHeaders());
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('no_providers_configured');
      expect(res.body.error.type).toBe('service_unavailable');
    });

    it('/api/chat → 503 with a message-only error body (code dropped by the wire)', async () => {
      const res = await request('POST', '/api/chat', {
        model: 'keyless-pinned', stream: false, messages: MESSAGES,
      }, authHeaders());
      expect(res.status).toBe(503);
      expect(typeof res.body.error).toBe('string');
      expect(res.body.error).toContain('No provider key is set up');
    });

    // Recorded: the status agrees (503 no_providers_configured) but the
    // Anthropic remap renders the exhaustion kind as overloaded_error.
    it('/v1/messages → 503 overloaded_error + no_providers_configured', async () => {
      const res = await request('POST', '/v1/messages', {
        model: 'keyless-pinned', max_tokens: 64, messages: MESSAGES,
      }, authHeaders());
      expect(res.status).toBe(503);
      expect(res.body.error.type).toBe('overloaded_error');
      expect(res.body.error.code).toBe('no_providers_configured');
    });
  });

  describe('Claude-family alias on /v1/messages', () => {
    beforeEach(() => {
      addKey('groq');
      addModel('alpha-model', 'Alpha Model', 1, 1);
    });

    // Recorded difference: a Claude-family id is never an error on this
    // surface even with no such catalog row — it auto-routes by design.
    it('claude-sonnet-4 with no catalog row auto-routes (200, served by alpha-model)', async () => {
      const res = await request('POST', '/v1/messages', {
        model: 'claude-sonnet-4', max_tokens: 64, messages: MESSAGES,
      }, authHeaders());
      expect(res.status).toBe(200);
      const row = getDb().prepare('SELECT model_id FROM requests ORDER BY id DESC LIMIT 1').get() as { model_id: string };
      expect(row.model_id).toBe('alpha-model');
    });
  });
});
