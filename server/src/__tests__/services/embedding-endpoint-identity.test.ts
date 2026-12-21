import { beforeEach, describe, expect, it } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { registerCustomEmbeddingModel } from '../../services/embeddings.js';

beforeEach(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
});

function addCustomKey(baseUrl: string, raw = `key-${baseUrl}`): number {
  const { encrypted, iv, authTag } = encrypt(raw);
  const row = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
    VALUES ('custom', 'test', ?, ?, ?, 'healthy', 1, ?)
  `).run(encrypted, iv, authTag, baseUrl);
  return Number(row.lastInsertRowid);
}

describe('custom embedding endpoint identity (#155)', () => {
  it('keeps identical model ids on separate endpoints as separate rows', () => {
    const keyA = addCustomKey('https://a.example/v1/');
    const keyB = addCustomKey('https://b.example/v1');
    const db = getDb();
    const base = {
      modelId: 'same-embed',
      family: 'same-embed',
      dimensions: 384,
      maxInputTokens: null,
      quotaLabel: 'custom endpoint',
    };

    const a = registerCustomEmbeddingModel(db, {
      ...base, keyId: keyA, displayName: 'A', inputType: 'query', rpmLimit: 30,
    });
    const b = registerCustomEmbeddingModel(db, {
      ...base, keyId: keyB, displayName: 'B', inputType: 'passage', rpdLimit: 500,
    });

    expect(a).toMatchObject({ created: true });
    expect(b).toMatchObject({ created: true });
    expect(b.modelDbId).not.toBe(a.modelDbId);
    expect(db.prepare(`
      SELECT id, key_id, display_name, endpoint_scope, input_type, rpm_limit, rpd_limit
        FROM embedding_models WHERE platform = 'custom' AND model_id = 'same-embed' ORDER BY id
    `).all()).toEqual([
      {
        id: a.modelDbId, key_id: keyA, display_name: 'A',
        endpoint_scope: 'https://a.example/v1', input_type: 'query', rpm_limit: 30, rpd_limit: null,
      },
      {
        id: b.modelDbId, key_id: keyB, display_name: 'B',
        endpoint_scope: 'https://b.example/v1', input_type: 'passage', rpm_limit: null, rpd_limit: 500,
      },
    ]);

    // Re-submitting endpoint A updates its own row and leaves endpoint B alone.
    const renamed = registerCustomEmbeddingModel(db, { ...base, keyId: keyA, displayName: 'A renamed' });
    expect(renamed).toEqual({ modelDbId: a.modelDbId, created: false });
    expect(db.prepare(`
      SELECT id, key_id, display_name, endpoint_scope, input_type, rpm_limit
        FROM embedding_models WHERE platform = 'custom' ORDER BY id
    `).all()).toEqual([
      {
        id: a.modelDbId, key_id: keyA, display_name: 'A renamed',
        endpoint_scope: 'https://a.example/v1', input_type: 'query', rpm_limit: 30,
      },
      {
        id: b.modelDbId, key_id: keyB, display_name: 'B',
        endpoint_scope: 'https://b.example/v1', input_type: 'passage', rpm_limit: null,
      },
    ]);
  });

  it('rejects a family-dimension conflict from another endpoint sharing the model id', () => {
    const keyA = addCustomKey('https://a.example/v1');
    const keyB = addCustomKey('https://b.example/v1');
    const db = getDb();
    registerCustomEmbeddingModel(db, {
      keyId: keyA, modelId: 'same-embed', family: 'same-embed', displayName: 'A',
      dimensions: 384, maxInputTokens: null, quotaLabel: 'custom endpoint',
    });

    expect(() => registerCustomEmbeddingModel(db, {
      keyId: keyB, modelId: 'same-embed', family: 'same-embed', displayName: 'B',
      dimensions: 768, maxInputTokens: null, quotaLabel: 'custom endpoint',
    })).toThrow(/Use a new family name/);

    expect(db.prepare("SELECT id, key_id, dimensions FROM embedding_models WHERE platform = 'custom'").all())
      .toHaveLength(1);
  });

  it('allows the same model id with different dimensions under a different family name', () => {
    const keyA = addCustomKey('https://a.example/v1');
    const keyB = addCustomKey('https://b.example/v1');
    const db = getDb();

    const a = registerCustomEmbeddingModel(db, {
      keyId: keyA, modelId: 'same-embed', family: 'family-a', displayName: 'A',
      dimensions: 384, maxInputTokens: null, quotaLabel: 'custom endpoint',
    });
    const b = registerCustomEmbeddingModel(db, {
      keyId: keyB, modelId: 'same-embed', family: 'family-b', displayName: 'B',
      dimensions: 768, maxInputTokens: null, quotaLabel: 'custom endpoint',
    });

    expect(a.created).toBe(true);
    expect(b.created).toBe(true);
    expect(db.prepare('SELECT COUNT(*) AS n FROM embedding_models WHERE platform = \'custom\'').get()).toEqual({ n: 2 });
  });
});
