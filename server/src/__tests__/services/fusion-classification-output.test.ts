import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';

// #571: Fusion must apply the shared isUpstreamClassificationOutput check
// (Kilo bare "safe"/"unsafe" verdicts and in-band quota notices) to both panel
// slots and the streaming judge, treating the turn as an empty completion and
// failing over instead of accepting the notice as a real answer.

import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { resetEmptyCompletionStreaks } from '../../lib/fallback-loop.js';
import { runFusion, runModelCall } from '../../services/fusion.js';
import { clearAllPenalties, getAllPenalties, setRoutingStrategy, type RouteResult } from '../../services/router.js';
import type { ChatMessage } from '@librepool/shared/types.js';

const MESSAGES: ChatMessage[] = [{ role: 'user', content: 'hi' }];
let keySeq = 980000;

const QUOTA_NOTICE = 'Sorry, to prevent abuse of free resources, accounts that have not been recharged can only try 10 times per day.';

function fakeRoute(response: any, platform: string): RouteResult {
  const n = ++keySeq;
  return {
    provider: {
      chatCompletion: async () => response,
    } as any,
    modelId: 'fake-fusion-classifier-model',
    modelDbId: n,
    apiKey: 'test-key',
    keyId: n,
    platform,
    displayName: 'Fake Fusion Classifier Model',
    rpdLimit: null,
    tpdLimit: null,
  };
}

function answer(content: string, finishReason: string | null, extra: Record<string, unknown> = {}) {
  return {
    choices: [{
      index: 0,
      message: { role: 'assistant', content, ...extra },
      finish_reason: finishReason,
    }],
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
  };
}

function cooldownCount(keyId: number): number {
  return (getDb().prepare('SELECT COUNT(*) AS n FROM rate_limit_cooldowns WHERE key_id = ?')
    .get(keyId) as { n: number }).n;
}

function penaltyFor(modelDbId: number) {
  return getAllPenalties().find((p) => p.modelDbId === modelDbId);
}

function addKey(platform: string): number {
  const { encrypted, iv, authTag } = encrypt(`test-${platform}-key`);
  const result = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, 'fusion-classifier-test', ?, ?, ?, 'healthy', 1)
  `).run(platform, encrypted, iv, authTag);
  return Number(result.lastInsertRowid);
}

function sseWithContent(content: string | string[], finishReason: string): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const chunks = Array.isArray(content) ? content : [content];
  const frames = [
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`,
    ...chunks.map((delta) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: delta }, finish_reason: null }] })}\n\n`),
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finishReason }] })}\n\n`,
    'data: [DONE]\n\n',
  ];
  return new ReadableStream({ start(c) { for (const f of frames) c.enqueue(enc.encode(f)); c.close(); } });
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

describe('fusion upstream classification output handling (#571)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    setRoutingStrategy('priority');
  });

  beforeEach(() => {
    getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
    getDb().prepare('DELETE FROM requests').run();
    clearAllPenalties();
    resetEmptyCompletionStreaks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('panel slot (buffered runModelCall)', () => {
    it('rejects a Kilo bare classification verdict and follows the empty-completion bench path', async () => {
      const route = fakeRoute(answer('safe', 'stop'), 'kilo');
      const outcome = await runModelCall(() => route, MESSAGES, {} as any, 10, 1);

      expect(outcome.ok).toBe(false);
      expect(outcome.error).toContain('upstream classification output');
      expect(cooldownCount(route.keyId)).toBe(1);
      expect(penaltyFor(route.modelDbId)).toBeDefined();
    });

    it('routes a length-truncated classification verdict through the same empty-completion bench path as a plain length empty', async () => {
      const classifiedRoute = fakeRoute(answer('unsafe', 'length'), 'kilo');
      const plainEmptyRoute = fakeRoute(answer('', 'length'), 'kilo');
      const classified = await runModelCall(() => classifiedRoute, MESSAGES, {} as any, 10, 1);
      const plain = await runModelCall(() => plainEmptyRoute, MESSAGES, {} as any, 10, 1);

      expect(classified.ok).toBe(false);
      expect(plain.ok).toBe(false);
      expect(classified.error).toContain('upstream classification output');
      expect(cooldownCount(classifiedRoute.keyId)).toBe(cooldownCount(plainEmptyRoute.keyId));
      expect(penaltyFor(classifiedRoute.modelDbId) !== undefined).toBe(penaltyFor(plainEmptyRoute.modelDbId) !== undefined);
    });

    it('rejects an in-band quota notice from a custom relay', async () => {
      const route = fakeRoute(answer(QUOTA_NOTICE, 'stop'), 'custom');
      const outcome = await runModelCall(() => route, MESSAGES, {} as any, 10, 1);

      expect(outcome.ok).toBe(false);
      expect(outcome.error).toContain('upstream classification output');
      expect(cooldownCount(route.keyId)).toBe(1);
      expect(penaltyFor(route.modelDbId)).toBeDefined();
    });

    it('accepts bare "safe" on platforms that do not inject classification verdicts', async () => {
      const route = fakeRoute(answer('safe', 'stop'), 'groq');
      const outcome = await runModelCall(() => route, MESSAGES, {} as any, 10, 1);

      expect(outcome.ok).toBe(true);
      expect(outcome.text).toBe('safe');
    });

    it('keeps a tool-call turn even when its text looks like a classification verdict', async () => {
      const toolCalls = [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } }];
      const route = fakeRoute(answer('safe', 'tool_calls', { tool_calls: toolCalls }), 'kilo');
      const outcome = await runModelCall(() => route, MESSAGES, {} as any, 10, 1);

      expect(outcome.ok).toBe(true);
      expect(outcome.toolCalls).toEqual(toolCalls);
    });
  });

  describe('judge streaming (runFusion)', () => {
    let groqModel: string;
    let cerebrasModel: string;
    let kiloModel: string;

    beforeAll(() => {
      const db = getDb();
      const pick = (platform: string) => (db.prepare(
        'SELECT m.model_id FROM models m WHERE m.platform = ? AND m.enabled = 1 ORDER BY m.intelligence_rank LIMIT 1',
      ).get(platform) as { model_id: string }).model_id;
      groqModel = pick('groq');
      cerebrasModel = pick('cerebras');
      kiloModel = pick('kilo');
    });

    beforeEach(() => {
      const db = getDb();
      db.prepare('DELETE FROM api_keys').run();
      db.prepare('DELETE FROM requests').run();
      db.prepare("DELETE FROM settings WHERE key = 'fusion_config'").run();
      addKey('groq');
      addKey('cerebras');
      addKey('kilo');
    });

    function mockJudgeStreams(judgeFinishReason: string, judgeContent: string | string[] = 'safe') {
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
          if (u.includes('groq.com')) return jsonAnswer('panel answer A');
          if (u.includes('cerebras.ai')) return jsonAnswer('panel answer B');
          return jsonAnswer('unexpected panel host');
        }
        if (body.model === kiloModel) {
          return { ok: true, status: 200, headers: new Headers(), body: sseWithContent(judgeContent, judgeFinishReason) } as any;
        }
        return { ok: true, status: 200, headers: new Headers(), body: sseWithContent('CHAIN JUDGE ANSWER', 'stop') } as any;
      });
    }

    async function runStreamingJudge() {
      const deltas: string[] = [];
      const result = await runFusion({
        messages: MESSAGES,
        config: { models: [groqModel, cerebrasModel], judge: kiloModel, strategy: 'synthesize', expose_panel: true },
        options: {} as any,
        estimatedTokens: 10,
        hooks: { onJudgeDelta: (delta) => { deltas.push(delta); } },
      });
      return { ...result, deltas };
    }

    it('rejects a streaming judge answer that is a Kilo classification verdict and falls back to the chain', async () => {
      mockJudgeStreams('stop');

      const result = await runStreamingJudge();
      expect(result.response.choices[0].message.content).toBe('CHAIN JUDGE ANSWER');
      expect(result.response.choices[0].message.content).not.toBe('safe');
      // The rejected verdict was held back and never forwarded to the client.
      expect(result.deltas.join('')).not.toContain('safe');
      expect(result.deltas.join('')).toContain('CHAIN JUDGE ANSWER');
      const logged = getDb().prepare(
        "SELECT error FROM requests WHERE model_id = ? AND status = 'error' ORDER BY id DESC LIMIT 1",
      ).get(kiloModel) as { error: string } | undefined;
      expect(logged?.error).toContain('upstream classification output');
    });

    it('rejects a length-truncated streaming classification verdict too and falls back to the chain', async () => {
      mockJudgeStreams('length');

      const result = await runStreamingJudge();
      expect(result.response.choices[0].message.content).toBe('CHAIN JUDGE ANSWER');
      expect(result.deltas.join('')).not.toContain('safe');
    });

    it('holds a chunked Sorry quota notice until it is rejected and fails over', async () => {
      mockJudgeStreams('stop', ['Sorry, ', 'to prevent abuse of free resources, ', 'accounts that have not been recharged can only try 10 times per day.']);

      const result = await runStreamingJudge();
      expect(result.response.choices[0].message.content).toBe('CHAIN JUDGE ANSWER');
      expect(result.deltas.join('')).not.toContain('Sorry');
      expect(result.deltas.join('')).not.toContain('prevent abuse');
      expect(result.deltas.join('')).toContain('CHAIN JUDGE ANSWER');
      const logged = getDb().prepare(
        "SELECT error FROM requests WHERE model_id = ? AND status = 'error' ORDER BY id DESC LIMIT 1",
      ).get(kiloModel) as { error: string } | undefined;
      expect(logged?.error).toContain('upstream classification output');
    });

    it('releases a real judge answer that merely starts with Sorry once it diverges', async () => {
      mockJudgeStreams('stop', ['Sorry, ', 'I cannot help with that.']);

      const result = await runStreamingJudge();
      expect(result.response.choices[0].message.content).toBe('Sorry, I cannot help with that.');
      expect(result.deltas.join('')).toContain('Sorry, I cannot help with that.');
    });
  });
});
