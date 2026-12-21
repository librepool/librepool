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
 * buckets that have refilled completely are pruned so the map stays bounded,
 * and the map never grows past MAX_BUCKETS entries.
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
const MAX_BUCKETS = 10_000;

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

  check(routeClass: RateLimitClass, client: string): RateLimitDecision {
    const rule = this.rules[routeClass];
    const now = this.now();
    this.maybePrune(now);

    const key = `${routeClass}\u0000${client}`;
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

  private maybePrune(now: number): void {
    const dueByTime =
      this.lastPruneAt === null ||
      now - this.lastPruneAt >= PRUNE_INTERVAL_MS ||
      now < this.lastPruneAt;
    if (!dueByTime && this.buckets.size <= MAX_BUCKETS) return;
    this.lastPruneAt = now;

    for (const [key, bucket] of this.buckets) {
      this.refill(bucket, now);
      if (bucket.tokens >= bucket.capacity) this.buckets.delete(key);
    }

    // If a flood of distinct clients still fills the map, evict the oldest
    // buckets so memory stays bounded. Active clients keep their limits.
    if (this.buckets.size > MAX_BUCKETS) {
      const oldest = [...this.buckets.entries()]
        .sort((a, b) => a[1].updatedAt - b[1].updatedAt)
        .slice(0, this.buckets.size - MAX_BUCKETS);
      for (const [key] of oldest) this.buckets.delete(key);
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
