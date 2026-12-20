import { describe, it, expect, beforeEach } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { getModelGroups } from '../../services/model-groups.js';

describe('getModelGroups cache fingerprint (#487)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  it('recomputes when endpoint_scope and endpoint_group change to a concatenation collision', () => {
    const db = getDb();
    const id = Number(db.prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled, endpoint_scope)
      VALUES ('custom', 'model-fp', 'Foo', 12, 1, 'Small', 1, 'https://x')
    `).run().lastInsertRowid);
    const keyId = Number(db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url, group_label)
      VALUES ('custom', 'k', 'c', 'i', 'a', 'healthy', 1, 'https://x', 'ab')
    `).run().lastInsertRowid);

    const memberOf = (groups: ReturnType<typeof getModelGroups>) =>
      groups.flatMap(g => g.members).find(m => m.model_db_id === id);
    expect(memberOf(getModelGroups())?.endpoint_group).toBe('ab');

    // "https://x" + "ab" and "https://xa" + "b" concatenate identically.
    db.prepare('UPDATE models SET endpoint_scope = ? WHERE id = ?').run('https://xa', id);
    db.prepare('UPDATE api_keys SET base_url = ?, group_label = ? WHERE id = ?').run('https://xa', 'b', keyId);
    expect(memberOf(getModelGroups())?.endpoint_group).toBe('b');
  });
});
