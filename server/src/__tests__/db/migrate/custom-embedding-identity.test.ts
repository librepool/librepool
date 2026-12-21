import { describe, expect, it } from 'vitest';
import { initDb, getDb } from '../../../db/index.js';
import { up, down } from '../../../db/migrations/20261221_000001_custom_embedding_endpoint_identity.js';

describe('custom embedding endpoint identity migration', () => {
  it('preserves existing rows and sequence, backfills endpoint_scope, and refuses a lossy rollback', () => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    const db = getDb();
    down(db);
    const key = db.prepare(`INSERT INTO api_keys
      (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
      VALUES ('custom', 'A', 'e', 'i', 't', 'unknown', 1, 'https://a.example/v1/')`).run();
    const model = db.prepare(`INSERT INTO embedding_models
      (family, platform, model_id, display_name, dimensions, max_input_tokens, priority, enabled,
       quota_label, key_id, rpm_limit, rpd_limit, tpm_limit, tpd_limit, input_type, source)
      VALUES ('family', 'custom', 'same-embed', 'Embed A', 42, 512, 7, 0,
              'quota', ?, 30, 500, 5000, 50000, 'query', 'user')`).run(key.lastInsertRowid);
    const catalog = db.prepare(`INSERT INTO embedding_models
      (family, platform, model_id, display_name, dimensions, priority, enabled, quota_label)
      VALUES ('catalog-family', 'nvidia', 'catalog-embed-155', 'Catalog Embed', 1024, 1, 1, '')`).run();
    const high = db.prepare(`INSERT INTO embedding_models
      (family, platform, model_id, display_name, dimensions)
      VALUES ('gone', 'custom', 'deleted-embed', 'Deleted', 8)`).run();
    db.prepare('DELETE FROM embedding_models WHERE id = ?').run(high.lastInsertRowid);

    up(db);

    expect(db.prepare(`SELECT id, family, platform, model_id, display_name, dimensions, max_input_tokens,
                              priority, enabled, quota_label, key_id, rpm_limit, rpd_limit, tpm_limit,
                              tpd_limit, input_type, source, endpoint_scope
                         FROM embedding_models WHERE id = ?`).get(model.lastInsertRowid)).toEqual({
      id: Number(model.lastInsertRowid),
      family: 'family',
      platform: 'custom',
      model_id: 'same-embed',
      display_name: 'Embed A',
      dimensions: 42,
      max_input_tokens: 512,
      priority: 7,
      enabled: 0,
      quota_label: 'quota',
      key_id: Number(key.lastInsertRowid),
      rpm_limit: 30,
      rpd_limit: 500,
      tpm_limit: 5000,
      tpd_limit: 50000,
      input_type: 'query',
      source: 'user',
      endpoint_scope: 'https://a.example/v1',
    });
    expect(db.prepare('SELECT endpoint_scope FROM embedding_models WHERE id = ?').get(catalog.lastInsertRowid))
      .toEqual({ endpoint_scope: '' });

    const second = db.prepare(`INSERT INTO embedding_models
      (family, platform, model_id, display_name, dimensions, endpoint_scope)
      VALUES ('family', 'custom', 'same-embed', 'Embed B', 42, 'https://b.example/v1')`).run();
    expect(Number(second.lastInsertRowid)).toBeGreaterThan(Number(high.lastInsertRowid));
    expect(() => db.prepare(`INSERT INTO embedding_models
      (family, platform, model_id, display_name, dimensions, endpoint_scope)
      VALUES ('family', 'custom', 'same-embed', 'Duplicate', 42, 'https://b.example/v1')`).run())
      .toThrow(/UNIQUE/);

    expect(() => down(db)).toThrow('duplicate model IDs');
    db.prepare('DELETE FROM embedding_models WHERE id = ?').run(second.lastInsertRowid);
    down(db);

    expect((db.prepare('PRAGMA table_info(embedding_models)').all() as { name: string }[])
      .some(column => column.name === 'endpoint_scope')).toBe(false);
    expect(db.prepare(`SELECT id, display_name, key_id, input_type, source
                         FROM embedding_models WHERE id = ?`).get(model.lastInsertRowid)).toEqual({
      id: Number(model.lastInsertRowid),
      display_name: 'Embed A',
      key_id: Number(key.lastInsertRowid),
      input_type: 'query',
      source: 'user',
    });
  });
});
