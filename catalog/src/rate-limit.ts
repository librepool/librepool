/**
 * Small in-process token-bucket rate limiter for the catalog HTTP service.
 *
 * The feed service is a single node:http process per deployment
 * (catalog/docs/hosting-options.md), so process-local buckets are enough for
 * its route classes. A multi-instance deployment would need a shared store
 * (for example Redis) or an edge limiter; otherwise each instance would grant
 * the burst independently.
 *
 * Each route class has its own capacity/window and each client address gets a
 * separate bucket. Buckets refill continuously at capacity / windowMs, so a
 * burst up to the capacity is allowed and then the client must wait. Idle
 * buckets that have refilled completely are pruned so the map stays bounded.
 * Pruning runs on a fixed tick and leaves the map alone in between, so a burst
 * of distinct clients costs one map insert per request, not a refill and sort
 * of every bucket. A hard ceiling still caps memory: past it the least recently
 * active buckets are dropped (O(excess), no refill, no sort).
 *
 * Recency is tracked by Map insertion order: every `check()` re-inserts the
 * bucket it touched, so the first key in the map is the least recently used
 * one. A client that keeps making requests therefore stays in the map (and
 * keeps its depleted tokens), while a client that goes quiet is the one
 * evicted under pressure.
 */

export interface RateLimitRule {
  /** Requests allowed in a full bucket (the burst size). */
  capacity: number;
  /** Time for an empty bucket to refill completely. */
  windowMs: number;
}

export const RATE_LIMIT_RULES = {
  // Expensive: creates Stripe Checkout Sessions and retrieves prices.
  checkout: { capacity: 5, windowMs: 60_000 },
  // Opens billing portal sessions for existing customers.
  portal: { capacity: 10, windowMs: 60_000 },
  // Key validation; less expensive than Stripe calls, still a guessing surface.
  activate: { capacity: 30, windowMs: 60_000 },
  // Desktop can poll this frequently while checking license status.
  licenseCheck: { capacity: 120, windowMs: 60_000 },
} as const satisfies Record<string, RateLimitRule>;

export type RateLimitClass = keyof typeof RATE_LIMIT_RULES;

export interface RateLimitDecision {
  allowed: boolean;
  /** Positive whole seconds until one request becomes available again. */
  retryAfterSeconds?: number;
}

interface Bucket {
  tokens: number;
  updatedAt: number;
  capacity: number;
  windowMs: number;
}

const PRUNE_INTERVAL_MS = 60_000;
/** Soft cap: the size the time-based prune aims to get back under. */
export const MAX_BUCKETS = 10_000;
/**
 * Hard cap: the map may exceed MAX_BUCKETS between prune ticks, but never this
 * far. Keeps the flood path at O(1) per request instead of O(buckets).
 */
export const HARD_MAX_BUCKETS = MAX_BUCKETS * 2;

export class TokenBucketLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private lastPruneAt: number | null = null;
  private readonly rules: Record<RateLimitClass, RateLimitRule>;
  private readonly now: () => number;

  constructor(
    rules: Record<RateLimitClass, RateLimitRule> = RATE_LIMIT_RULES,
    now: () => number = Date.now,
  ) {
    this.rules = rules;
    this.now = now;
  }

  /** Number of tracked buckets (exposed for tests and diagnostics). */
  get size(): number {
    return this.buckets.size;
  }

  check(routeClass: RateLimitClass, client: string): RateLimitDecision {
    const rule = this.rules[routeClass];
    const now = this.now();
    const key = `${routeClass}\u0000${client}`;
    // The key is handed over so the idle prune never drops the bucket this
    // call is about to reposition and spend from.
    this.maybePrune(now, key);

    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = {
        tokens: rule.capacity,
        updatedAt: now,
        capacity: rule.capacity,
        windowMs: rule.windowMs,
      };
      this.buckets.set(key, bucket);
    } else {
      this.refill(bucket, now);
      // Move to the end of the Map so iteration order is access recency, not
      // insertion order. O(1), and it makes the hard-ceiling eviction below
      // evict the least recently active clients.
      this.buckets.delete(key);
      this.buckets.set(key, bucket);
    }

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { allowed: true };
    }

    const tokensPerMs = bucket.capacity / bucket.windowMs;
    const waitMs = (1 - bucket.tokens) / tokensPerMs;
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)),
    };
  }

  private refill(bucket: Bucket, now: number): void {
    if (now <= bucket.updatedAt) return;
    const elapsed = now - bucket.updatedAt;
    const perMs = bucket.capacity / bucket.windowMs;
    bucket.tokens = Math.min(bucket.capacity, bucket.tokens + elapsed * perMs);
    bucket.updatedAt = now;
  }

  private maybePrune(now: number, currentKey?: string): void {
    const dueByTime =
      this.lastPruneAt === null ||
      now - this.lastPruneAt >= PRUNE_INTERVAL_MS ||
      now < this.lastPruneAt;
    if (dueByTime) {
      this.lastPruneAt = now;
      // O(buckets), but at most once per PRUNE_INTERVAL_MS. Dropping fully
      // refilled buckets is the common case and keeps idle clients out.
      for (const [key, bucket] of this.buckets) {
        // Never prune the bucket this call is about to spend from; dropping it
        // would hand the caller a fresh full-capacity bucket.
        if (key === currentKey) continue;
        this.refill(bucket, now);
        if (bucket.tokens >= bucket.capacity) this.buckets.delete(key);
      }
    }

    // Flood guard, independent of the clock. Iteration order is access
    // recency (see check()), so evicting from the front drops the clients that
    // have been quiet longest and keeps active ones, including ones they have
    // already exhausted. O(excess), no refill and no sort. The current client
    // is skipped for the same reason as above: evicting it would reset its
    // depleted tokens and let it exceed its limit.
    if (this.buckets.size > HARD_MAX_BUCKETS) {
      let excess = this.buckets.size - MAX_BUCKETS;
      for (const key of this.buckets.keys()) {
        if (excess <= 0) break;
        if (key === currentKey) continue;
        this.buckets.delete(key);
        excess -= 1;
      }
    }
  }
}

/** Normalize a socket peer address (IPv4-mapped IPv6 becomes plain IPv4). */
export function clientAddress(req: {
  socket?: { remoteAddress?: string };
}): string {
  const raw = req.socket?.remoteAddress ?? 'unknown';
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}
