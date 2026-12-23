import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { firedBudgetAlerts } from '../../services/budget-alerts.js';
import { runEmbeddings } from '../../services/embeddings.js';
import { runModerations } from '../../services/moderation.js';
import { clearAllCooldowns } from '../../services/ratelimit.js';
import { runRerank } from '../../services/rerank.js';

// Embeddings, moderation and rerank spend the same per-key monthly caps as chat
// (#1158), so a served request that reaches a cap must fire the soft budget
// alert there too. Their loggers swallow errors, so a broken alert call only
// ever showed up as a console line.

function addCappedKey(platform: string): number {
  const { encrypted, iv, authTag } = encrypt(`${platform}-test-key`);
  return Number(getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, monthly_request_cap)
    VALUES (?, 'capped', ?, ?, ?, 'healthy', 1, 1)
  `).run(platform, encrypted, iv, authTag).lastInsertRowid);
}

function upstreamAnswers(body: unknown) {
  vi.spyOn(global, 'fetch').mockImplementation(async () => new Response(JSON.stringify(body), {
    status: 200, headers: { 'content-type': 'application/json' },
  }));
}

describe('budget alerts on non-chat surfaces', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    clearAllCooldowns();
  });
  afterEach(() => vi.restoreAllMocks());

  const bothThresholds = ['requests:0.8:1', 'requests:1:1'];

  it('fires when an embedding request reaches the cap', async () => {
    const keyId = addCappedKey('cohere');
    getDb().prepare('DELETE FROM embedding_models').run();
    getDb().prepare(`
      INSERT INTO embedding_models (family, platform, model_id, display_name, dimensions, priority, enabled, quota_label)
      VALUES ('alert-embed', 'cohere', 'embed-v4.0', 'Embed', 2, 1, 1, '')
    `).run();
    upstreamAnswers({ embeddings: { float: [[0.1, 0.2]] }, meta: { billed_units: { input_tokens: 3 } } });

    await runEmbeddings('alert-embed', ['hello']);

    expect(firedBudgetAlerts(keyId).sort()).toEqual(bothThresholds);
  });

  it('fires when a moderation request reaches the cap', async () => {
    const keyId = addCappedKey('openai');
    upstreamAnswers({ id: 'modr-test', model: 'omni-moderation-latest', results: [{ flagged: false }] });

    await runModerations(undefined, ['hello']);

    expect(firedBudgetAlerts(keyId).sort()).toEqual(bothThresholds);
  });

  it('fires when a rerank request reaches the cap', async () => {
    const keyId = addCappedKey('cohere');
    upstreamAnswers({ results: [{ index: 0, relevance_score: 0.9 }] });

    await runRerank(undefined, 'query', ['document']);

    expect(firedBudgetAlerts(keyId).sort()).toEqual(bothThresholds);
  });
});
