// #126 / T84: degraded-mode memory windows disappear when their data ages out,
// and deleting a key forgets both its cached locality verdict and its windows.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import {
  canMakeRequest,
  canUseTokens,
  recordRequest,
  recordTokens,
  isLocalEndpointKey,
  forgetKeyRateLimitState,
  providerMinuteRequestCount,
  providerDailyRequestCount,
  __memoryWindowKeysForTests,
} from '../../services/ratelimit.js';

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

function insertKey(id: number, platform: string, baseUrl: string | null): void {
  const enc = encrypt(`sk-${platform}-${id}`);
  getDb().prepare(`
    INSERT INTO api_keys (id, platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
    VALUES (?, ?, ?, ?, ?, ?, 'healthy', 1, ?)
  `).run(id, platform, `${platform}-${id}`, enc.encrypted, enc.iv, enc.authTag, baseUrl);
}

describe('degraded-mode memory window expiry (#126)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps counts while data is live and deletes the window once its timestamps age out', () => {
    vi.useFakeTimers();
    const t0 = Date.UTC(2026, 8, 1, 9, 0, 0);
    vi.setSystemTime(t0);
    initDb(':memory:');
    const keyId = 930001;
    const model = 'degraded-request-model';
    const rpmKey = `groq:${model}:${keyId}:rpm`;
    const rpdKey = `groq:${model}:${keyId}:rpd`;
    getDb().close();

    recordRequest('groq', model, keyId);
    expect(__memoryWindowKeysForTests()).toEqual(expect.arrayContaining([rpmKey, rpdKey]));
    expect(canMakeRequest('groq', model, keyId, { rpm: 1, rpd: null, tpm: null, tpd: null })).toBe(false);
    expect(providerMinuteRequestCount('groq', keyId, t0)).toBe(1);
    expect(providerDailyRequestCount('groq', keyId, t0)).toBe(1);

    // Two minutes later the rpm window is empty: reading it drops the entry,
    // while the still-live rpd window keeps reporting its request.
    vi.setSystemTime(t0 + 2 * MINUTE);
    expect(canMakeRequest('groq', model, keyId, { rpm: 1, rpd: null, tpm: null, tpd: null })).toBe(true);
    expect(__memoryWindowKeysForTests()).not.toContain(rpmKey);
    expect(__memoryWindowKeysForTests()).toContain(rpdKey);
    expect(providerDailyRequestCount('groq', keyId, t0 + 2 * MINUTE)).toBe(1);

    // A day later the daily window ages out too.
    vi.setSystemTime(t0 + DAY + MINUTE);
    expect(canMakeRequest('groq', model, keyId, { rpm: null, rpd: 1, tpm: null, tpd: null })).toBe(true);
    expect(__memoryWindowKeysForTests()).not.toContain(rpmKey);
    expect(__memoryWindowKeysForTests()).not.toContain(rpdKey);
  });

  it('deletes token windows once their data ages out', () => {
    vi.useFakeTimers();
    const t0 = Date.UTC(2026, 8, 2, 9, 0, 0);
    vi.setSystemTime(t0);
    initDb(':memory:');
    const keyId = 930002;
    const model = 'degraded-token-model';
    const tpmKey = `groq:${model}:${keyId}:tpm`;
    const tpdKey = `groq:${model}:${keyId}:tpd`;
    getDb().close();

    recordTokens('groq', model, keyId, 900);
    expect(__memoryWindowKeysForTests()).toEqual(expect.arrayContaining([tpmKey, tpdKey]));
    expect(canUseTokens('groq', model, keyId, 200, { tpm: 1000, tpd: null })).toBe(false);

    vi.setSystemTime(t0 + 2 * MINUTE);
    expect(canUseTokens('groq', model, keyId, 200, { tpm: 1000, tpd: null })).toBe(true);
    expect(__memoryWindowKeysForTests()).not.toContain(tpmKey);
    expect(__memoryWindowKeysForTests()).toContain(tpdKey);
    expect(canUseTokens('groq', model, keyId, 200, { tpm: null, tpd: 1000 })).toBe(false);

    vi.setSystemTime(t0 + DAY + MINUTE);
    expect(canUseTokens('groq', model, keyId, 200, { tpm: null, tpd: 1000 })).toBe(true);
    expect(__memoryWindowKeysForTests()).not.toContain(tpdKey);
  });

  it('starts a fresh window after a read pruned the old one', () => {
    vi.useFakeTimers();
    const t0 = Date.UTC(2026, 8, 4, 9, 0, 0);
    vi.setSystemTime(t0);
    initDb(':memory:');
    const keyId = 930003;
    const model = 'degraded-repush-model';
    getDb().close();

    recordRequest('groq', model, keyId);
    recordTokens('groq', model, keyId, 900);
    vi.setSystemTime(t0 + 2 * MINUTE);
    expect(canMakeRequest('groq', model, keyId, { rpm: 10, rpd: null, tpm: null, tpd: null })).toBe(true);
    expect(canUseTokens('groq', model, keyId, 900, { tpm: 1000, tpd: null })).toBe(true);
    expect(__memoryWindowKeysForTests()).not.toContain(`groq:${model}:${keyId}:rpm`);
    expect(__memoryWindowKeysForTests()).not.toContain(`groq:${model}:${keyId}:tpm`);

    recordRequest('groq', model, keyId);
    recordTokens('groq', model, keyId, 100);
    expect(providerMinuteRequestCount('groq', keyId, t0 + 2 * MINUTE)).toBe(1);
    expect(canMakeRequest('groq', model, keyId, { rpm: 1, rpd: null, tpm: null, tpd: null })).toBe(false);
    expect(canUseTokens('groq', model, keyId, 900, { tpm: 1000, tpd: null })).toBe(true);
    expect(canUseTokens('groq', model, keyId, 900, { tpm: 999, tpd: null })).toBe(false);
  });
});

describe('forgetKeyRateLimitState (#126)', () => {
  beforeEach(() => {
    initDb(':memory:');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('drops the cached locality verdict for that key only', () => {
    insertKey(930010, 'custom', 'http://127.0.0.1:11434/v1');
    insertKey(930011, 'custom', 'http://127.0.0.1:11435/v1');
    expect(isLocalEndpointKey(930010)).toBe(true);
    expect(isLocalEndpointKey(930011)).toBe(true);

    // Point the first row at a remote endpoint directly (bypassing PATCH) and
    // drop its state: the verdict is recomputed, while the sibling stays cached.
    getDb().prepare("UPDATE api_keys SET base_url = 'https://remote.example/v1' WHERE id = ?").run(930010);
    forgetKeyRateLimitState(930010);
    expect(isLocalEndpointKey(930010)).toBe(false);

    getDb().prepare("UPDATE api_keys SET base_url = 'https://remote.example/v1' WHERE id = ?").run(930011);
    expect(isLocalEndpointKey(930011)).toBe(true);
  });

  it('deletes only the deleted key id windows, across request and token types', () => {
    vi.useFakeTimers();
    const t0 = Date.UTC(2026, 8, 3, 9, 0, 0);
    vi.setSystemTime(t0);
    const doomed = 930020;
    const sibling = 930021;
    getDb().close();

    recordRequest('groq', 'm', doomed);
    recordTokens('groq', 'm', doomed, 10);
    recordRequest('groq', 'm', sibling);
    recordTokens('groq', 'm', sibling, 10);

    forgetKeyRateLimitState(doomed);
    const keys = __memoryWindowKeysForTests();
    expect(keys.filter(k => (
      k.endsWith(`:${doomed}:rpm`) || k.endsWith(`:${doomed}:rpd`)
      || k.endsWith(`:${doomed}:tpm`) || k.endsWith(`:${doomed}:tpd`)
    ))).toEqual([]);
    expect(keys).toEqual(expect.arrayContaining([
      `groq:m:${sibling}:rpm`,
      `groq:m:${sibling}:rpd`,
      `groq:m:${sibling}:tpm`,
      `groq:m:${sibling}:tpd`,
    ]));
  });
});
