import type { Request, Response, NextFunction } from 'express';
// #340 ceiling shared with lib/config.ts so the env path here and the
// explicit-argument path in createApp() (#1094) can never drift apart.
import { MAX_ENV_RPM } from '../lib/config.js';

// Per-IP fixed-window rate limiter for the public /v1 proxy (#35, item #6).
//
// The /v1 surface authenticates with the unified API key but has no password
// login like the dashboard does, so without this an attacker who can reach the
// server could brute-force the key or flood upstream providers. This caps how
// many requests a single client IP can make per minute and returns a standard
// OpenAI-shaped 429 once the cap is exceeded.
//
// LibrePool is a single-user tool, so the default ceiling is generous. Tune it
// with PROXY_RATE_LIMIT_RPM (requests per minute per IP); set it to 0 to turn
// rate limiting off entirely.
//
// The /api/* admin surface uses the same limiter at a higher default (see
// createAdminRateLimiter). dashboard login already has its own per-email
// lockout (routes/auth.ts), and the admin endpoints that re-verify a password —
// GET /api/keys/export and POST /api/keys/:id/reveal — get their own much
// tighter limiters mounted in app.ts. The broad cap therefore has to clear
// normal dashboard traffic with room to spare. Opening the dashboard fans out
// across keys, health, models, analytics, settings and profiles, and several
// of those poll, so a single user legitimately spends dozens of requests a
// minute. Tune with ADMIN_RATE_LIMIT_RPM (requests per minute per IP); 0
// disables it.

const WINDOW_MS = 60_000;
const DEFAULT_RPM = 120;
const ADMIN_DEFAULT_RPM = 600;
// Bound the IP map so a flood of distinct (e.g. spoofed) source addresses can't
// grow it without limit. Expired entries are pruned opportunistically; if that
// is not enough, the oldest-inserted live entries are evicted from the front of
// the Map until the cap is met.
export const MAX_TRACKED_IPS = 10_000;

interface WindowState {
  count: number;
  resetAt: number;
}

// #340: a fat-fingered RPM above MAX_ENV_RPM falls back to the default instead
// of being indistinguishable from the 0 (off) sentinel. MAX_ENV_RPM is defined
// in lib/config.ts so loadConfig()'s parseRateLimitRpm — whose value
// createApp() passes here as an explicit argument (#1094) — enforces the same
// ceiling.

function parseEnvLimit(envVar: string, fallback: number): number {
  const raw = process.env[envVar];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > MAX_ENV_RPM) return fallback;
  return Math.floor(n);
}

export interface RateLimiter {
  (req: Request, res: Response, next: NextFunction): void;
  /** Test seam: current number of tracked IP windows. */
  __trackedIpCountForTests(): number;
}

/**
 * One fixed-window, per-IP limiter. Each call owns its own window map, so two
 * limiters mounted on different surfaces never share counts. A limit of 0
 * disables limiting entirely (every request passes, no headers set).
 */
export function createLimiter(rpmLimit: number, maxTrackedIps: number = MAX_TRACKED_IPS): RateLimiter {
  const limit = Math.floor(Math.max(0, rpmLimit));
  const cap = Number.isFinite(maxTrackedIps)
    ? Math.max(1, Math.floor(maxTrackedIps))
    : MAX_TRACKED_IPS;
  const windows = new Map<string, WindowState>();

  const rateLimit = function rateLimit(req: Request, res: Response, next: NextFunction): void {
    if (limit === 0) {
      next();
      return;
    }

    const now = Date.now();
    const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';

    let state = windows.get(ip);
    if (!state || now >= state.resetAt) {
      // Re-insert on refresh so insertion order reflects the current window.
      if (state) windows.delete(ip);
      state = { count: 0, resetAt: now + WINDOW_MS };
      windows.set(ip, state);
    }
    state.count += 1;

    if (windows.size > cap) {
      // Map iteration is insertion order, and refreshed windows are deleted and
      // re-inserted at the back, so resetAt is oldest-first. Expired entries are
      // therefore a prefix: stop at the first live entry instead of walking the
      // whole map on every request once a flood has reached the cap.
      for (const [key, value] of windows) {
        if (now < value.resetAt) break;
        windows.delete(key);
      }
      // Still over the cap: evict oldest-live entries from the front until the
      // map is back within its hard bound.
      while (windows.size > cap) {
        const oldest = windows.keys().next().value;
        if (oldest === undefined) break;
        windows.delete(oldest);
      }
    }

    res.setHeader('X-RateLimit-Limit', String(limit));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, limit - state.count)));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(state.resetAt / 1000)));

    if (state.count > limit) {
      const retryAfter = Math.max(1, Math.ceil((state.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({
        error: {
          message: `Rate limit exceeded: more than ${limit} requests per minute. Retry in ${retryAfter}s.`,
          type: 'rate_limit_error',
        },
      });
      return;
    }

    next();
  } as RateLimiter;
  rateLimit.__trackedIpCountForTests = () => windows.size;
  return rateLimit;
}

export function createProxyRateLimiter(rpmLimit?: number) {
  return createLimiter(rpmLimit !== undefined ? rpmLimit : parseEnvLimit('PROXY_RATE_LIMIT_RPM', DEFAULT_RPM));
}

export function createAdminRateLimiter(rpm?: number) {
  return createLimiter(rpm !== undefined ? rpm : parseEnvLimit('ADMIN_RATE_LIMIT_RPM', ADMIN_DEFAULT_RPM));
}
