// #684: the login lockout map could not enforce its MAX_TRACKED_EMAILS cap
// because locked entries are not expired, so a flood of locked addresses grew
// the map without bound and every failure walked the whole map.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { createUser } from '../../services/auth.js';
import {
  __loginLockoutTrackedCountForTests,
  __resetLoginLockoutForTests,
  __setLoginLockoutCapForTests,
} from '../../routes/auth.js';

const EMAIL = 'cap-owner@example.com';
const PASSWORD = 'correct horse battery staple';

let app: Express;

async function login(email: string, password: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  try {
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    await res.text();
    return res.status;
  } finally {
    // Await close so the keep-alive socket from fetch is released and the
    // test process can exit without lingering handles.
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

async function lock(email: string) {
  for (let i = 0; i < 5; i++) {
    expect(await login(email, `wrong-${i}`)).toBe(401);
  }
}

describe('login lockout map cap (#684)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
  });

  beforeEach(() => {
    getDb().prepare('DELETE FROM sessions').run();
    getDb().prepare('DELETE FROM users').run();
    createUser(EMAIL, PASSWORD);
    __resetLoginLockoutForTests();
    __setLoginLockoutCapForTests(3);
  });

  afterAll(() => {
    __setLoginLockoutCapForTests(null);
    __resetLoginLockoutForTests();
  });

  it('evicts oldest locked buckets instead of growing without bound', async () => {
    for (const email of ['a@example.com', 'b@example.com', 'c@example.com']) {
      await lock(email);
      expect(__loginLockoutTrackedCountForTests()).toBeLessThanOrEqual(3);
    }
    await lock('d@example.com');

    expect(__loginLockoutTrackedCountForTests()).toBe(3);
    // The newest locked address is still locked, while the oldest was evicted.
    expect(await login('d@example.com', 'wrong')).toBe(429);
    expect(await login('a@example.com', 'wrong')).toBe(401);
  });

  it('prunes unlocked failures before evicting locked buckets', async () => {
    for (const email of ['locked-1@example.com', 'locked-2@example.com']) await lock(email);
    // Two fresh unlocked entries fill the map to 4.
    expect(await login('unlocked-1@example.com', 'wrong')).toBe(401);
    expect(await login('unlocked-2@example.com', 'wrong')).toBe(401);
    expect(__loginLockoutTrackedCountForTests()).toBeLessThanOrEqual(3);
    // Locked buckets must survive: the unlocked entry is pruned first,
    // never the locked ones (size alone would pass either ordering).
    expect(await login('locked-1@example.com', 'wrong')).toBe(429);
    expect(await login('locked-2@example.com', 'wrong')).toBe(429);
    expect(__loginLockoutTrackedCountForTests()).toBeLessThanOrEqual(3);
  });
});
