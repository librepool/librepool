import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';

// #572: Fusion's empty-completion path must apply the same reasoning-truncation
// skipBench exemption as every other surface. An empty completion with
// finish_reason 'length' stays penalty-free for the first two consecutive
// attempts on a model+key (EMPTY_COMPLETION_STREAK_LIMIT = 3); from the third
// on, or for any non-length empty completion, the key is benched and the model
// penalized as before.

import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { resetEmptyCompletionStreaks } from '../../lib/fallback-loop.js';
import { runFusion, runModelCall } from '../../services/fusion.js';
import { clearAllPenalties, getAllPenalties, setRoutingStrategy, resolveFusionCandidate, type RouteResult } from '../../services/router.js';
import type { ChatMessage } from '@librepool/shared/types.js';

const MESSAGES: ChatMessage[] = [{ role: 'user', content: 'hi' }];
let keySeq = 970000;

function fakeRoute(response: any): RouteResult {
  const n = ++keySeq;
  return {
    provider: {
      chatCompletion: async () => response,
    } as any,
    modelId: 'fake-fusion-empty-model',
    modelDbId: n,
    apiKey: 'test-key',
    keyId: n,
    platform: 'fakefusionempty',
    displayName: 'Fake Fusion Empty Model',
    rpdLimit: null,
    tpdLimit: null,
  };
}

function emptyCompletion(finishReason: string | null) {
  return {
    choices: [{
      index: 0,
      message: { role: 'assistant', content: '' },
      finish_reason: finishReason,
    }],
    usage: { prompt_tokens: 5, completion_tokens: 0, total_tokens: 5 },
  };
}

function cooldownCount(keyId: number): number {
  return (getDb().prepare('SELECT COUNT(*) AS n FROM rate_limit_cooldowns WHERE key_id = ?')
    .get(keyId) as { n: number }).n;
}

function penaltyFor(modelDbId: number) {
  return getAllPenalties().find((p) => p.modelDbId === modelDbId);
}

async function runSlot(route: RouteResult) {
  return runModelCall(() => route, MESSAGES, {} as any, 10, 1);
}

function addKey(platform: string): number {
  const { encrypted, iv, authTag } = encrypt(`test-${platform}-key`);
  const result = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, 'fusion-empty-test', ?, ?, ?, 'healthy', 1)
  `).run(platform, encrypted, iv, authTag);
  return Number(result.lastInsertRowid);
}

function sseBody(frames: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const f of frames) c.enqueue(enc.encode(f));
      c.close();
    },
  });
}

function answerSse(content: string): ReadableStream<Uint8Array> {
  return sseBody([
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
    'data: [DONE]\n\n',
  ]);
}

function emptyLengthSse(): ReadableStream<Uint8Array> {
  return sseBody([
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'length' }] })}\n\n`,
    'data: [DONE]\n\n',
  ]);
}

function emptyStopSse(): ReadableStream<Uint8Array> {
  return sseBody([
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
    'data: [DONE]\n\n',
  ]);
}

function jsonAnswer(content: string) {
  return {
    ok: true,
    status: 200,
    headers: new Headers(),
    json: () => Promise.resolve({
      id: 'chatcmpl-x',
      object: 'chat.completion',
      created: 1,
      model: 'm',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
    }),
  } as any;
}

describe('fusion empty-completion skipBench exemption (#572)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    setRoutingStrategy('priority');
  });

  beforeEach(() => {
    getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
    clearAllPenalties();
    resetEmptyCompletionStreaks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('panel (buffered runModelCall)', () => {
    it('exempts the first two finish_reason=length empties and benches on the third', async () => {
      const route = fakeRoute(emptyCompletion('length'));

      for (let i = 0; i < 2; i++) {
        const outcome = await runSlot(route);
        expect(outcome.ok).toBe(false);
        expect(cooldownCount(route.keyId)).toBe(0);
        expect(penaltyFor(route.modelDbId)).toBeUndefined();
      }

      const third = await runSlot(route);
      expect(third.ok).toBe(false);
      expect(cooldownCount(route.keyId)).toBe(1);
      expect(penaltyFor(route.modelDbId)).toBeDefined();
    });

    it('benches immediately when the empty completion was not truncated by length', async () => {
      const route = fakeRoute(emptyCompletion('stop'));

      const outcome = await runSlot(route);
      expect(outcome.ok).toBe(false);
      expect(cooldownCount(route.keyId)).toBe(1);
      expect(penaltyFor(route.modelDbId)).toBeDefined();
    });

    it('resets the streak after a successful panel answer', async () => {
      const route = fakeRoute(emptyCompletion('length'));
      await runSlot(route);
      await runSlot(route);
      expect(cooldownCount(route.keyId)).toBe(0);

      const saved = route.provider.chatCompletion;
      route.provider.chatCompletion = (async () => ({
        choices: [{ index: 0, message: { role: 'assistant', content: 'real answer' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
      })) as any;
      const success = await runSlot(route);
      expect(success.ok).toBe(true);
      route.provider.chatCompletion = saved;

      // The full pre-limit run is available again.
      await runSlot(route);
      expect(cooldownCount(route.keyId)).toBe(0);
      await runSlot(route);
      expect(cooldownCount(route.keyId)).toBe(0);
      await runSlot(route);
      expect(cooldownCount(route.keyId)).toBe(1);
    });
  });

  describe('judge streaming (runFusion)', () => {
    let groqModel: string;
    let cerebrasModel: string;
    let openrouterModel: string;
    let openrouterModelDbId: number;
    let openrouterKeyId: number;

    beforeAll(() => {
      const db = getDb();
      const pick = (platform: string) => (db.prepare(
        'SELECT m.model_id FROM models m WHERE m.platform = ? AND m.enabled = 1 ORDER BY m.intelligence_rank LIMIT 1',
      ).get(platform) as { model_id: string }).model_id;
      groqModel = pick('groq');
      cerebrasModel = pick('cerebras');
      openrouterModel = pick('openrouter');
      openrouterModelDbId = resolveFusionCandidate(openrouterModel)!.modelDbId;
    });

    beforeEach(() => {
      const db = getDb();
      db.prepare('DELETE FROM api_keys').run();
      db.prepare('DELETE FROM requests').run();
      db.prepare("DELETE FROM settings WHERE key = 'fusion_config'").run();
      addKey('groq');
      addKey('cerebras');
      openrouterKeyId = addKey('openrouter');
    });

    function mockJudgeStreams(emptyJudgeSse: () => ReadableStream<Uint8Array>) {
      const origFetch = global.fetch;
      vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
        const u = typeof url === 'string' ? url : url.toString();
        if (!/groq\.com|cerebras\.ai|openrouter\.ai/.test(u)) return origFetch(url as any, init as any);
        const body = typeof (init as any)?.body === 'string' ? JSON.parse((init as any).body) : {};
        const first = body?.messages?.[0];
        const isJudge = first?.role === 'system' && String(first.content).startsWith('You are the final author');
        if (!isJudge) {
          if (u.includes('groq.com')) return jsonAnswer('panel answer A');
          if (u.includes('cerebras.ai')) return jsonAnswer('panel answer B');
          return jsonAnswer('unexpected panel host');
        }
        if (u.includes('openrouter.ai') && body.model === openrouterModel) {
          return { ok: true, status: 200, headers: new Headers(), body: emptyJudgeSse() } as any;
        }
        // Let the fallback chain judge answer normally so each fusion request
        // completes after the pinned openrouter judge returns its empty stream.
        return { ok: true, status: 200, headers: new Headers(), body: answerSse('CHAIN JUDGE ANSWER') } as any;
      });
    }

    async function runStreamingJudge() {
      return runFusion({
        messages: MESSAGES,
        config: { models: [groqModel, cerebrasModel], judge: openrouterModel, strategy: 'synthesize', expose_panel: true },
        options: {} as any,
        estimatedTokens: 10,
        hooks: { onJudgeDelta: () => {} },
      });
    }

    it('exempts two finish_reason=length empty judge streams and benches on the third', async () => {
      mockJudgeStreams(emptyLengthSse);

      for (let i = 0; i < 2; i++) {
        const result = await runStreamingJudge();
        expect(result.response.choices[0].message.content).toBe('CHAIN JUDGE ANSWER');
        expect(cooldownCount(openrouterKeyId)).toBe(0);
        expect(penaltyFor(openrouterModelDbId)).toBeUndefined();
      }

      const third = await runStreamingJudge();
      expect(third.response.choices[0].message.content).toBe('CHAIN JUDGE ANSWER');
      expect(cooldownCount(openrouterKeyId)).toBe(1);
      expect(penaltyFor(openrouterModelDbId)).toBeDefined();
    });

    it('benches a judge stream immediately when it is empty with finish_reason=stop', async () => {
      mockJudgeStreams(emptyStopSse);

      const result = await runStreamingJudge();
      expect(result.response.choices[0].message.content).toBe('CHAIN JUDGE ANSWER');
      expect(cooldownCount(openrouterKeyId)).toBe(1);
      expect(penaltyFor(openrouterModelDbId)).toBeDefined();
    });
  });
});
