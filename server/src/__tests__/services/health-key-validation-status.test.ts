import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import {
  checkAllKeys,
  checkKeyHealth,
  clearValidationRateLimitState,
  clearLastHealthyStampState,
} from '../../services/health.js';

// #152: a provider answering /models with an error status (404/429/5xx) is
// inconclusive, not a healthy key verdict. checkKeyHealth must leave the
// previous status/timestamp intact and pace a 429 as validation-rate-limited.
describe('key validation HTTP error statuses (#152)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  beforeEach(() => {
    getDb().prepare('DELETE FROM api_keys').run();
    clearValidationRateLimitState();
    clearLastHealthyStampState();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => vi.restoreAllMocks());

  function seedKey(status: string): number {
    const enc = encrypt('groq-health-test-key');
    const inserted = getDb().prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, enabled, status)
      VALUES ('groq', 'groq-health-test', ?, ?, ?, 1, ?)
    `).run(enc.encrypted, enc.iv, enc.authTag, status);
    return Number(inserted.lastInsertRowid);
  }

  it('preserves status and last_healthy_at on a 503 and records the error', async () => {
    const keyId = seedKey('healthy');
    vi.spyOn(global, 'fetch').mockResolvedValue(
      new Response('{"error":{"message":"upstream unavailable"}}', {
        status: 503,
        headers: { 'content-type': 'application/json' },
      }),
    );

    expect(await checkKeyHealth(keyId)).toBe('healthy');
    const row = getDb()
      .prepare('SELECT status, last_healthy_at, last_health_error FROM api_keys WHERE id = ?')
      .get(keyId) as any;
    expect(row.status).toBe('healthy');
    expect(row.last_healthy_at).toBeNull();
    expect(row.last_health_error).toMatch(/temporarily inconclusive/);
  });

  it('paces a 429 key as validation-rate-limited instead of stamping it healthy', async () => {
    const keyId = seedKey('healthy');
    vi.spyOn(global, 'fetch').mockResolvedValue(
      new Response('{"error":{"message":"rate limited"}}', {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '120' },
      }),
    );

    expect(await checkKeyHealth(keyId)).toBe('healthy');
    const row = getDb()
      .prepare('SELECT status, last_healthy_at, last_health_error FROM api_keys WHERE id = ?')
      .get(keyId) as any;
    expect(row.status).toBe('healthy');
    expect(row.last_healthy_at).toBeNull();
    expect(row.last_health_error).toMatch(/temporarily inconclusive/);

    // Remove the recency skip so only the 429 backoff can exclude the key.
    getDb().prepare("UPDATE api_keys SET last_checked_at = '2000-01-01' WHERE id = ?").run(keyId);
    const check = vi.fn(async () => {});
    const result = await checkAllKeys({ concurrency: 1, check });
    expect(check).not.toHaveBeenCalled();
    expect(result.skippedKeyIds).toContain(keyId);
  });
});
