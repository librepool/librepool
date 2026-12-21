import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { listUsableKeys, usableKeyCountsByPlatform } from '../../services/key-counts.js';

let prevNodeEnv: string | undefined;

beforeEach(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  prevNodeEnv = process.env.NODE_ENV;
  // Enable the production 5s TTL cache so the cached branch is exercised.
  process.env.NODE_ENV = 'production';
  initDb(':memory:');
  const db = getDb();
  const groq = encrypt('good');
  db.prepare(
    "INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled) VALUES ('groq','good',?,?,?,'healthy',1)",
  ).run(groq.encrypted, groq.iv, groq.authTag);
  const custom = encrypt('custom');
  db.prepare(
    "INSERT INTO api_keys (platform, label, base_url, encrypted_key, iv, auth_tag, status, enabled) VALUES ('custom','custom','https://custom.example/v1',?,?,?,'unknown',1)",
  ).run(custom.encrypted, custom.iv, custom.authTag);
});

afterEach(() => {
  if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = prevNodeEnv;
});

describe('shared usable-key helper cache (#88)', () => {
  it('returns defensive copies of cached counts and rows', () => {
    const db = getDb();

    const counts = usableKeyCountsByPlatform(db);
    expect(counts.get('groq')).toBe(1);
    counts.set('groq', 99);
    counts.set('injected', 99);

    const freshCounts = usableKeyCountsByPlatform(db);
    expect(freshCounts.get('groq')).toBe(1);
    expect(freshCounts.has('injected')).toBe(false);

    const rows = listUsableKeys(db);
    expect(rows).toHaveLength(2);
    rows[0]!.platform = 'mutated';
    rows.pop();

    const freshRows = listUsableKeys(db);
    expect(freshRows).toHaveLength(2);
    expect(freshRows.map(r => r.platform).sort()).toEqual(['custom', 'groq']);
  });
});
