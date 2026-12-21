import { describe, it, expect, vi } from 'vitest';
import type { Request, Response } from 'express';
import { createLimiter, createProxyRateLimiter, createAdminRateLimiter, MAX_TRACKED_IPS } from '../../middleware/rateLimit.js';

function fakeReq(ip = '203.0.113.1'): Request {
  return { ip, socket: {} } as unknown as Request;
}

function fakeRes() {
  const headers = new Map<string, string>();
  const res = {
    headers,
    statusCode: 200,
    body: undefined as unknown,
    setHeader(name: string, value: string) { headers.set(name.toLowerCase(), value); return res; },
    status(code: number) { res.statusCode = code; return res; },
    json(payload: unknown) { res.body = payload; return res; },
  };
  return res as unknown as Response & { headers: Map<string, string>; statusCode: number; body: unknown };
}

function invoke(limiter: ReturnType<typeof createLimiter>, ip?: string) {
  const res = fakeRes();
  let nexted = false;
  limiter(fakeReq(ip), res, () => { nexted = true; });
  return { res, nexted };
}

describe('rate limiter', () => {
  it('429s the third request when the limit is 2, with Retry-After', () => {
    const limiter = createLimiter(2);
    expect(invoke(limiter).nexted).toBe(true);
    expect(invoke(limiter).nexted).toBe(true);
    const third = invoke(limiter);
    expect(third.nexted).toBe(false);
    expect(third.res.statusCode).toBe(429);
    expect(third.res.headers.get('retry-after')).toBeTruthy();
    expect(third.res.headers.get('x-ratelimit-limit')).toBe('2');
  });

  it('0 disables limiting entirely (no headers, always next)', () => {
    const limiter = createLimiter(0);
    for (let i = 0; i < 5; i++) {
      const { res, nexted } = invoke(limiter);
      expect(nexted).toBe(true);
      expect(res.headers.get('x-ratelimit-limit')).toBeUndefined();
    }
  });

  it('the proxy and admin limiters do not share counts', () => {
    const proxy = createProxyRateLimiter(1);
    const admin = createAdminRateLimiter(1);
    // Same IP through both: each allows its first request.
    expect(invoke(proxy).nexted).toBe(true);
    expect(invoke(admin).nexted).toBe(true);
    // Second through each is over its own limit.
    expect(invoke(proxy).res.statusCode).toBe(429);
    expect(invoke(admin).res.statusCode).toBe(429);
    // A different IP still has a fresh window on both.
    expect(invoke(proxy, '203.0.113.2').nexted).toBe(true);
    expect(invoke(admin, '203.0.113.2').nexted).toBe(true);
  });

  it('keeps the env-var defaults (120 proxy / 600 admin) when no limit is given', () => {
    delete process.env.PROXY_RATE_LIMIT_RPM;
    delete process.env.ADMIN_RATE_LIMIT_RPM;
    expect(invoke(createProxyRateLimiter()).res.headers.get('x-ratelimit-limit')).toBe('120');
    expect(invoke(createAdminRateLimiter()).res.headers.get('x-ratelimit-limit')).toBe('600');
  });
});

describe('rate limiter IP map bound (#124)', () => {
  it('exports the default cap and accepts an injected cap', () => {
    expect(MAX_TRACKED_IPS).toBe(10_000);
    const limiter = createLimiter(1, 2);
    expect(typeof limiter.__trackedIpCountForTests).toBe('function');
    expect(limiter.__trackedIpCountForTests()).toBe(0);
  });

  it('never tracks more than the cap inside one window', () => {
    const limiter = createLimiter(2, 3);
    for (const ip of ['198.51.100.1', '198.51.100.2', '198.51.100.3', '198.51.100.4']) {
      expect(invoke(limiter, ip).nexted).toBe(true);
      expect(limiter.__trackedIpCountForTests()).toBeLessThanOrEqual(3);
    }
    expect(limiter.__trackedIpCountForTests()).toBe(3);
  });

  it('evicts the oldest inserted address, keeping the newest limited on its second request', () => {
    const limiter = createLimiter(1, 1);
    expect(invoke(limiter, '198.51.100.1').nexted).toBe(true);
    expect(invoke(limiter, '198.51.100.2').nexted).toBe(true); // evicts .1
    expect(limiter.__trackedIpCountForTests()).toBe(1);

    const secondNewest = invoke(limiter, '198.51.100.2');
    expect(secondNewest.nexted).toBe(false);
    expect(secondNewest.res.statusCode).toBe(429);
  });

  it('an address evicted for room starts a fresh window', () => {
    const limiter = createLimiter(1, 1);
    const firstA = invoke(limiter, '198.51.100.1');
    expect(firstA.nexted).toBe(true);
    expect(firstA.res.headers.get('x-ratelimit-remaining')).toBe('0');

    expect(invoke(limiter, '198.51.100.2').nexted).toBe(true); // evicts .1
    const freshA = invoke(limiter, '198.51.100.1');
    expect(freshA.nexted).toBe(true);
    expect(freshA.res.headers.get('x-ratelimit-remaining')).toBe('0');
  });

  it('prunes expired entries from the front before evicting live ones', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const limiter = createLimiter(2, 2);
      expect(invoke(limiter, '198.51.100.1').nexted).toBe(true);
      expect(invoke(limiter, '198.51.100.2').nexted).toBe(true);
      now.mockReturnValue(1_000_000 + 61_000);
      expect(invoke(limiter, '198.51.100.3').nexted).toBe(true);
      // Both old windows expired; only the new address should remain tracked.
      expect(limiter.__trackedIpCountForTests()).toBe(1);
    } finally {
      now.mockRestore();
    }
  });

  it('keeps the map bounded under a sustained flood and still tracks the newest address', () => {
    // A cap-reached flood stays at the cap and newly added addresses remain tracked.
    const limiter = createLimiter(10, 50);
    for (let i = 0; i < 200; i++) {
      invoke(limiter, `198.51.${Math.floor(i / 250)}.${i % 250}`);
      expect(limiter.__trackedIpCountForTests()).toBeLessThanOrEqual(50);
    }
    const newest = '198.51.100.250';
    expect(invoke(limiter, newest).nexted).toBe(true);
    expect(invoke(limiter, newest).res.headers.get('x-ratelimit-remaining')).toBe('8');
  });
});
