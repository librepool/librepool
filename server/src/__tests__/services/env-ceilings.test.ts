import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

const validateKey = vi.hoisted(() => vi.fn());

vi.mock('../../providers/index.js', () => ({
  resolveProvider: () => ({ name: 'test', validateKey }),
}));

const { initDb, getDb } = await import('../../db/index.js');
const { encrypt } = await import('../../lib/crypto.js');
const { checkAllKeys, clearValidationRateLimitState, getTransportParkAfter } = await import('../../services/health.js');
const {
  getRequestAnalyticsRetentionConfig,
  getServerLogRetentionConfig,
  getQuotaObservationRetentionConfig,
  getSearchLogRetentionConfig,
  getDecisionLogRetentionConfig,
} = await import('../../services/request-retention.js');
const { getAutoDumpRetention } = await import('../../services/backups.js');
const { createProxyRateLimiter, createAdminRateLimiter } = await import('../../middleware/rateLimit.js');
import type { Request, Response } from 'express';

// #340: env knobs that exist to cap a bound must themselves have a finite
// ceiling, so a fat-fingered value falls back to the default instead of
// silently removing the bound.

function restoreEnv(keys: string[], saved: Record<string, string | undefined>) {
  for (const key of keys) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
}

describe('env ceilings (#340)', () => {
  const envKeys = [
    'REQUEST_ANALYTICS_RETENTION_DAYS', 'REQUEST_ANALYTICS_MAX_ROWS',
    'SERVER_LOGS_RETENTION_DAYS', 'SERVER_LOGS_MAX_ROWS',
    'QUOTA_OBSERVATIONS_RETENTION_DAYS', 'QUOTA_OBSERVATIONS_MAX_ROWS',
    'SEARCH_LOGS_RETENTION_DAYS', 'SEARCH_LOGS_MAX_ROWS',
    'DECISION_LOGS_RETENTION_DAYS', 'DECISION_LOGS_MAX_ROWS',
    'HEALTH_CHECK_CONCURRENCY', 'HEALTH_TRANSPORT_PARK_AFTER',
    'AUTO_BACKUP_DUMP_RETENTION',
    'PROXY_RATE_LIMIT_RPM', 'ADMIN_RATE_LIMIT_RPM',
  ];
  let saved: Record<string, string | undefined>;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  beforeEach(() => {
    saved = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
    for (const k of envKeys) delete process.env[k];
    getDb().prepare('DELETE FROM api_keys').run();
    clearValidationRateLimitState();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  function withEnv<T>(fn: () => T): T {
    try { return fn(); } finally { restoreEnv(envKeys, saved); }
  }

  it('retention days and max-rows reject absurd values and keep 0 and legit values', () => {
    withEnv(() => {
      const days = [
        ['REQUEST_ANALYTICS_RETENTION_DAYS', () => getRequestAnalyticsRetentionConfig().retentionDays, 90],
        ['SERVER_LOGS_RETENTION_DAYS', () => getServerLogRetentionConfig().retentionDays, 7],
        ['QUOTA_OBSERVATIONS_RETENTION_DAYS', () => getQuotaObservationRetentionConfig().retentionDays, 7],
        ['SEARCH_LOGS_RETENTION_DAYS', () => getSearchLogRetentionConfig().retentionDays, 90],
        ['DECISION_LOGS_RETENTION_DAYS', () => getDecisionLogRetentionConfig().retentionDays, 90],
      ] as const;
      for (const [name, get, fallback] of days) {
        process.env[name] = '999999';
        expect(get(), name).toBe(fallback);
        process.env[name] = '30';
        expect(get(), name).toBe(30);
        process.env[name] = '3650';
        expect(get(), name).toBe(3650);
        process.env[name] = '0';
        expect(get(), name).toBe(0);
        delete process.env[name];
      }
      const rows = [
        ['REQUEST_ANALYTICS_MAX_ROWS', () => getRequestAnalyticsRetentionConfig().maxRows, 100_000],
        ['SERVER_LOGS_MAX_ROWS', () => getServerLogRetentionConfig().maxRows, 50_000],
        ['QUOTA_OBSERVATIONS_MAX_ROWS', () => getQuotaObservationRetentionConfig().maxRows, 50_000],
        ['SEARCH_LOGS_MAX_ROWS', () => getSearchLogRetentionConfig().maxRows, 100_000],
        ['DECISION_LOGS_MAX_ROWS', () => getDecisionLogRetentionConfig().maxRows, 100_000],
      ] as const;
      for (const [name, get, fallback] of rows) {
        process.env[name] = '999999999';
        expect(get(), name).toBe(fallback);
        process.env[name] = '5000';
        expect(get(), name).toBe(5000);
        process.env[name] = '100000000';
        expect(get(), name).toBe(100_000_000);
        process.env[name] = '0';
        expect(get(), name).toBe(0);
        delete process.env[name];
      }
    });
  });

  it('HEALTH_TRANSPORT_PARK_AFTER rejects absurd values and keeps 0 and legit values', () => {
    withEnv(() => {
      process.env.HEALTH_TRANSPORT_PARK_AFTER = '100000';
      expect(getTransportParkAfter()).toBe(0);
      process.env.HEALTH_TRANSPORT_PARK_AFTER = '6';
      expect(getTransportParkAfter()).toBe(6);
      process.env.HEALTH_TRANSPORT_PARK_AFTER = '10000';
      expect(getTransportParkAfter()).toBe(10_000);
      process.env.HEALTH_TRANSPORT_PARK_AFTER = '0';
      expect(getTransportParkAfter()).toBe(0);
    });
  });

  it('HEALTH_CHECK_CONCURRENCY=100000 falls back to the default 8 parallel probes', async () => {
    const savedConcurrency = process.env.HEALTH_CHECK_CONCURRENCY;
    try {
      process.env.HEALTH_CHECK_CONCURRENCY = '100000';
      for (let i = 0; i < 20; i++) {
        const enc = encrypt(`ceil-${i}`);
        getDb().prepare(`
          INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, enabled, status, last_checked_at)
          VALUES ('test', ?, ?, ?, ?, 1, 'unknown', NULL)
        `).run(`k-${i}`, enc.encrypted, enc.iv, enc.authTag);
      }
      let active = 0;
      let maxActive = 0;
      await checkAllKeys({
        force: true,
        check: async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise(resolve => setTimeout(resolve, 5));
          active -= 1;
        },
      });
      expect(maxActive).toBe(8);
    } finally {
      if (savedConcurrency === undefined) delete process.env.HEALTH_CHECK_CONCURRENCY;
      else process.env.HEALTH_CHECK_CONCURRENCY = savedConcurrency;
    }
  });

  it('AUTO_BACKUP_DUMP_RETENTION rejects absurd values and keeps 0 and legit values', () => {
    withEnv(() => {
      process.env.AUTO_BACKUP_DUMP_RETENTION = '100000';
      expect(getAutoDumpRetention()).toBe(10);
      process.env.AUTO_BACKUP_DUMP_RETENTION = '3';
      expect(getAutoDumpRetention()).toBe(3);
      process.env.AUTO_BACKUP_DUMP_RETENTION = '10000';
      expect(getAutoDumpRetention()).toBe(10_000);
      process.env.AUTO_BACKUP_DUMP_RETENTION = '0';
      expect(getAutoDumpRetention()).toBe(0);
    });
  });

  it('PROXY/ADMIN_RATE_LIMIT_RPM reject absurd values and keep 0 and legit values', () => {
    withEnv(() => {
      const limitOf = (limiter: ReturnType<typeof createProxyRateLimiter>): string | undefined => {
        const headers = new Map<string, string>();
        const res = {
          setHeader(name: string, value: string) { headers.set(name.toLowerCase(), value); return res; },
          status() { return res; },
          json() { return res; },
        } as unknown as Response;
        limiter({ ip: '203.0.113.1', socket: {} } as unknown as Request, res, () => {});
        return headers.get('x-ratelimit-limit');
      };
      process.env.PROXY_RATE_LIMIT_RPM = '99999999';
      expect(limitOf(createProxyRateLimiter())).toBe('120');
      process.env.ADMIN_RATE_LIMIT_RPM = '99999999';
      expect(limitOf(createAdminRateLimiter())).toBe('600');
      process.env.PROXY_RATE_LIMIT_RPM = '10000000';
      expect(limitOf(createProxyRateLimiter())).toBe('10000000');
      process.env.ADMIN_RATE_LIMIT_RPM = '10000000';
      expect(limitOf(createAdminRateLimiter())).toBe('10000000');
      process.env.PROXY_RATE_LIMIT_RPM = '0';
      expect(limitOf(createProxyRateLimiter())).toBeUndefined();
      process.env.ADMIN_RATE_LIMIT_RPM = '0';
      expect(limitOf(createAdminRateLimiter())).toBeUndefined();
    });
  });
});
