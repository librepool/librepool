import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { resolveFusionCandidate, setRoutingStrategy, type RouteResult } from '../../services/router.js';
import { runModelCall } from '../../services/fusion.js';

// A fusion unit-test fixture: seed the standard catalog, then add one healthy
// key per platform so the auto-panel chain has servable members (the seed ships
// no keys by default). Priority strategy keeps the panel order deterministic.
function addKey(platform: string): void {
  const { encrypted, iv, authTag } = encrypt(`test-${platform}-key`);
  getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, 'fusion-vision-test', ?, ?, ?, 'healthy', 1)
  `).run(platform, encrypted, iv, authTag);
}

describe('selectPanel vision filtering', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    setRoutingStrategy('priority');
  });

  beforeEach(() => {
    const db = getDb();
    db.prepare('DELETE FROM api_keys').run();
    db.prepare("DELETE FROM settings WHERE key = 'active_profile_id'").run();
    const models = db.prepare('SELECT id, intelligence_rank FROM models ORDER BY intelligence_rank ASC').all() as any[];
    const update = db.prepare('UPDATE fallback_config SET priority = ? WHERE model_db_id = ?');
    for (let i = 0; i < models.length; i++) update.run(i + 1, models[i].id);
    addKey('google');
    addKey('groq');
  });

  it('drops explicit panel models without vision support when requireVision', async () => {
    const { selectPanel } = await import('../../services/fusion.js');
    const config = { models: ['gemini-2.5-flash', 'llama-3.1-8b-instant'], k: 2, judge: null, strategy: 'synthesize' as const, expose_panel: false };
    const { panel, dropped } = selectPanel(config, { requireVision: true, estimatedTokens: 100 });
    expect(panel.every((c) => c.supportsVision === 1)).toBe(true);
    expect(panel.some((c) => c.modelId === 'gemini-2.5-flash')).toBe(true);
    expect(panel.some((c) => c.modelId === 'llama-3.1-8b-instant')).toBe(false);
    expect(dropped).toContain('llama-3.1-8b-instant (no vision support)');
  });

  it('auto panel only contains vision models when requireVision', async () => {
    const { selectPanel } = await import('../../services/fusion.js');
    const config = { k: 4, judge: null, strategy: 'synthesize' as const, expose_panel: false };
    const { panel } = selectPanel(config, { requireVision: true, estimatedTokens: 100 });
    expect(panel.length).toBeGreaterThan(0);
    expect(panel.every((c) => c.supportsVision === 1)).toBe(true);
  });

  it('explicit unified aliases prefer a keyed provider over a keyless duplicate', () => {
    const db = getDb();
    const insert = db.prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, enabled)
      VALUES (?, ?, ?, ?, ?, 1)
    `);
    // Make the keyless row win the normal deterministic ordering. The fusion
    // resolver must still choose the configured provider for the same logical
    // alias rather than spending a panel slot on a dead relay.
    insert.run('kilo', 'edge-case-model', 'Edge Case Model (Kilo)', 1, 1);
    insert.run('nvidia', 'edge-case-model', 'Edge Case Model (NVIDIA)', 2, 2);
    addKey('nvidia');

    try {
      const candidate = resolveFusionCandidate('edge-case-model');
      expect(candidate?.platform).toBe('nvidia');
      expect(candidate?.modelId).toBe('edge-case-model');
    } finally {
      db.prepare("DELETE FROM models WHERE model_id = 'edge-case-model'").run();
    }
  });
});

describe('fusion vision judge', () => {
  it('buildJudgeMessages strips image blocks when vision is requested', async () => {
    const { buildJudgeMessages } = await import('../../services/fusion.js');
    const original = [
      { role: 'user' as const, content: [
        { type: 'text', text: 'what is in this image?' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      ] },
    ];
    const answers = [
      { status: 'ok' as const, content: 'a red square', usage: undefined } as any,
    ];
    const judgeMessages = buildJudgeMessages(original, answers, true);
    const hasImage = judgeMessages.some((m) =>
      Array.isArray(m.content) && m.content.some((b: any) => b?.type === 'image_url' || b?.type === 'image'),
    );
    expect(hasImage).toBe(false);
  });

  it('keeps image blocks by default (no strip flag)', async () => {
    const { buildJudgeMessages } = await import('../../services/fusion.js');
    const original = [
      { role: 'user' as const, content: [
        { type: 'text', text: 'what is in this image?' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      ] },
    ];
    const answers = [
      { status: 'ok' as const, content: 'a red square', usage: undefined } as any,
    ];
    const judgeMessages = buildJudgeMessages(original, answers);
    const hasImage = judgeMessages.some((m) =>
      Array.isArray(m.content) && m.content.some((b: any) => b?.type === 'image_url' || b?.type === 'image'),
    );
    expect(hasImage).toBe(true);
  });
});

describe('runModelCall usage normalization (#289)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  beforeEach(() => {
    getDb().prepare('DELETE FROM requests').run();
    getDb().prepare('DELETE FROM rate_limit_usage').run();
  });

  function fakeRoute(modelId: string, response: any): RouteResult {
    return {
      provider: {
        chatCompletion: async () => response,
      } as any,
      modelId,
      modelDbId: 990001,
      apiKey: 'test-key',
      keyId: 770001,
      platform: 'fakefusion',
      displayName: 'Fake Fusion Model',
      rpdLimit: null,
      tpdLimit: null,
    } as RouteResult;
  }

  const MESSAGES = [{ role: 'user' as const, content: 'hi' }];

  it('estimates non-zero usage when the provider omits usage, and persists it', async () => {
    const modelId = 'fakefusion-no-usage';
    const route = fakeRoute(modelId, {
      choices: [{ index: 0, message: { role: 'assistant', content: 'hello world' }, finish_reason: 'stop' }],
    });

    const outcome = await runModelCall(() => route, MESSAGES, {} as any, 17, 1);

    expect(outcome.ok).toBe(true);
    expect(outcome.usage).toMatchObject({ prompt_tokens: 17, completion_tokens: 3, total_tokens: 20 });
    const logged = getDb().prepare(
      'SELECT input_tokens, output_tokens FROM requests WHERE model_id = ? ORDER BY id DESC LIMIT 1',
    ).get(modelId) as { input_tokens: number; output_tokens: number };
    expect(logged).toEqual({ input_tokens: 17, output_tokens: 3 });
    const usageRows = getDb().prepare(
      "SELECT kind, tokens FROM rate_limit_usage WHERE platform = 'fakefusion' AND model_id = ? ORDER BY id",
    ).all(modelId) as Array<{ kind: string; tokens: number }>;
    expect(usageRows).toEqual([
      { kind: 'request', tokens: 0 },
      { kind: 'tokens', tokens: 20 },
    ]);
  });

  it('includes reasoning and tool-argument chars in the omitted-usage completion estimate', async () => {
    const modelId = 'fakefusion-reasoning-tools';
    const route = fakeRoute(modelId, {
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: 'hi',
          reasoning_content: 'abcd',
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'f', arguments: '{"x":1}' } }],
        },
        finish_reason: 'tool_calls',
      }],
    });

    const outcome = await runModelCall(() => route, MESSAGES, {} as any, 10, 1);

    // (2 text + 4 reasoning + 7 arguments) / 4 = 3.25 -> 4
    expect(outcome.usage).toMatchObject({ prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 });
    const tokens = getDb().prepare(
      "SELECT tokens FROM rate_limit_usage WHERE platform = 'fakefusion' AND model_id = ? AND kind = 'tokens'",
    ).get(modelId) as { tokens: number };
    expect(tokens.tokens).toBe(14);
  });

  it('derives total_tokens from prompt + completion when a partial usage omits total_tokens', async () => {
    const modelId = 'fakefusion-partial-usage';
    const route = fakeRoute(modelId, {
      choices: [{ index: 0, message: { role: 'assistant', content: 'answer' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    });

    const outcome = await runModelCall(() => route, MESSAGES, {} as any, 17, 1);

    expect(outcome.usage).toMatchObject({ prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 });
    const logged = getDb().prepare(
      'SELECT input_tokens, output_tokens FROM requests WHERE model_id = ? ORDER BY id DESC LIMIT 1',
    ).get(modelId) as { input_tokens: number; output_tokens: number };
    expect(logged).toEqual({ input_tokens: 100, output_tokens: 50 });
    const tokens = getDb().prepare(
      "SELECT tokens FROM rate_limit_usage WHERE platform = 'fakefusion' AND model_id = ? AND kind = 'tokens'",
    ).get(modelId) as { tokens: number };
    expect(tokens.tokens).toBe(150);
  });
});
