import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HARD_MAX_BUCKETS,
  MAX_BUCKETS,
  RATE_LIMIT_RULES,
  TokenBucketLimiter,
} from './rate-limit.ts';

function limiterAt(now: number) {
  return new TokenBucketLimiter(RATE_LIMIT_RULES, () => now);
}

test('hard-cap eviction keeps the current client so its limit is not reset', () => {
  const limiter = limiterAt(1_000);

  // Exhaust the victim's bucket and leave it as the least recently active
  // entry (Map insertion order is access recency).
  const capacity = RATE_LIMIT_RULES.checkout.capacity;
  for (let i = 0; i < capacity; i++) {
    assert.equal(limiter.check('checkout', 'victim').allowed, true);
  }
  assert.equal(limiter.check('checkout', 'victim').allowed, false);

  // Fill the map past the hard ceiling without touching the victim again, so
  // the next check() has to run the flood guard with the victim at the front.
  for (let i = 0; i < HARD_MAX_BUCKETS; i++) {
    limiter.check('licenseCheck', `filler-${i}`);
  }
  assert.ok(limiter.size > HARD_MAX_BUCKETS);

  const decision = limiter.check('checkout', 'victim');
  assert.equal(decision.allowed, false);
  assert.equal(typeof decision.retryAfterSeconds, 'number');
  assert.ok(limiter.size <= MAX_BUCKETS + 1);
});

test('hard-cap eviction still drops idle clients', () => {
  const limiter = limiterAt(1_000);
  // The guard runs before the insert, so one extra check is needed to see it.
  for (let i = 0; i < HARD_MAX_BUCKETS + 2; i++) {
    limiter.check('licenseCheck', `client-${i}`);
  }
  assert.ok(limiter.size <= MAX_BUCKETS + 1);
  // The oldest clients were pruned; a fresh one still gets a full bucket.
  assert.equal(limiter.check('licenseCheck', 'late-client').allowed, true);
});
