import { describe, it, expect, afterEach } from 'vitest';
import { loadConfig, isProductionEnv, resolveNodeEnv } from '../../lib/config.js';

const ENV_KEYS = ['PORT', 'HOST', 'LIBREPOOL_DB_PATH', 'DASHBOARD_ORIGINS', 'CLIENT_DIST', 'PROXY_RATE_LIMIT_RPM', 'NODE_ENV', 'TRUST_PROXY'];

afterEach(() => {
  ENV_KEYS.forEach(k => delete process.env[k]);
});

describe('loadConfig', () => {
  it('returns sensible defaults when no env vars are set', () => {
    const cfg = loadConfig();
    expect(cfg.port).toBe(3001);
    expect(cfg.host).toBe('::');
    expect(cfg.dbPath).toBeNull();
    expect(cfg.dashboardOrigins).toEqual([]);
    expect(cfg.clientDist).toBeNull();
    expect(cfg.proxyRateLimitRpm).toBe(120);
    expect(cfg.serveStaticAssets).toBe(true);
  });

  it('reads PORT and HOST from env', () => {
    process.env.PORT = '8080';
    process.env.HOST = '0.0.0.0';
    const cfg = loadConfig();
    expect(cfg.port).toBe('8080');
    expect(cfg.host).toBe('0.0.0.0');
  });

  it('parses DASHBOARD_ORIGINS as a comma-separated list', () => {
    process.env.DASHBOARD_ORIGINS = 'http://localhost:3000, http://example.com , ';
    const cfg = loadConfig();
    expect(cfg.dashboardOrigins).toEqual(['http://localhost:3000', 'http://example.com']);
  });

  it('reads CLIENT_DIST from env', () => {
    process.env.CLIENT_DIST = '/opt/client/dist';
    const cfg = loadConfig();
    expect(cfg.clientDist).toBe('/opt/client/dist');
  });

  it('reads LIBREPOOL_DB_PATH from env', () => {
    process.env.LIBREPOOL_DB_PATH = '/data/librepool.db';
    expect(loadConfig().dbPath).toBe('/data/librepool.db');
  });

  it('parses PROXY_RATE_LIMIT_RPM as a number', () => {
    process.env.PROXY_RATE_LIMIT_RPM = '60';
    expect(loadConfig().proxyRateLimitRpm).toBe(60);
  });

  it('falls back to default RPM for invalid PROXY_RATE_LIMIT_RPM', () => {
    process.env.PROXY_RATE_LIMIT_RPM = 'not-a-number';
    expect(loadConfig().proxyRateLimitRpm).toBe(120);
    process.env.PROXY_RATE_LIMIT_RPM = '-5';
    expect(loadConfig().proxyRateLimitRpm).toBe(120);
  });

  it('accepts 0 to disable rate limiting', () => {
    process.env.PROXY_RATE_LIMIT_RPM = '0';
    expect(loadConfig().proxyRateLimitRpm).toBe(0);
  });

  it('falls back to the default RPM for oversized PROXY_RATE_LIMIT_RPM (#340, #1094)', () => {
    // #1094: createApp() passes cfg.proxyRateLimitRpm as an explicit limiter
    // argument, so loadConfig() must apply the same MAX_ENV_RPM ceiling as
    // middleware/rateLimit.ts or a fat-fingered value disables protection.
    process.env.PROXY_RATE_LIMIT_RPM = '99999999';
    expect(loadConfig().proxyRateLimitRpm).toBe(120);
    process.env.PROXY_RATE_LIMIT_RPM = 'Infinity';
    expect(loadConfig().proxyRateLimitRpm).toBe(120);
    // The #340 ceiling itself is still accepted.
    process.env.PROXY_RATE_LIMIT_RPM = '10000000';
    expect(loadConfig().proxyRateLimitRpm).toBe(10_000_000);
  });

  it('reads NODE_ENV from env', () => {
    process.env.NODE_ENV = 'production';
    expect(loadConfig().nodeEnv).toBe('production');
  });

  it('treats unset or blank NODE_ENV as production (#114)', () => {
    expect(resolveNodeEnv()).toBe('production');
    process.env.NODE_ENV = '';
    expect(resolveNodeEnv()).toBe('production');
    expect(loadConfig().nodeEnv).toBe('production');
    process.env.NODE_ENV = '  ';
    expect(resolveNodeEnv()).toBe('production');
  });

  it('only exposes raw errors in explicit development or test mode (#114)', () => {
    process.env.NODE_ENV = 'production';
    expect(isProductionEnv()).toBe(true);
    delete process.env.NODE_ENV;
    expect(isProductionEnv()).toBe(true);
    process.env.NODE_ENV = '';
    expect(isProductionEnv()).toBe(true);
    process.env.NODE_ENV = 'development';
    expect(isProductionEnv()).toBe(false);
    process.env.NODE_ENV = 'test';
    expect(isProductionEnv()).toBe(false);
  });

  it('defaults TRUST_PROXY to false (do not trust forwarded headers)', () => {
    expect(loadConfig().trustProxy).toBe(false);
  });

  it('parses TRUST_PROXY=true as trust-all', () => {
    process.env.TRUST_PROXY = 'true';
    expect(loadConfig().trustProxy).toBe(true);
  });

  it('parses TRUST_PROXY=false as untrusted', () => {
    process.env.TRUST_PROXY = 'false';
    expect(loadConfig().trustProxy).toBe(false);
  });

  it('parses an integer TRUST_PROXY as a hop count, not trust-all', () => {
    process.env.TRUST_PROXY = '1';
    expect(loadConfig().trustProxy).toBe(1);
    process.env.TRUST_PROXY = '2';
    expect(loadConfig().trustProxy).toBe(2);
    process.env.TRUST_PROXY = '0';
    expect(loadConfig().trustProxy).toBe(false);
  });

  it('parses TRUST_PROXY as a comma-separated proxy list', () => {
    process.env.TRUST_PROXY = '100.64.0.0/10, 192.168.1.10 , ';
    expect(loadConfig().trustProxy).toEqual(['100.64.0.0/10', '192.168.1.10']);
  });
});
