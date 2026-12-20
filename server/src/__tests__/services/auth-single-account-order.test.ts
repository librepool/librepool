import { describe, it, expect, beforeEach } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import {
  accountEmail,
  createPasswordlessUser,
  createUser,
  createSession,
  resetUserPassword,
  validateSession,
} from '../../services/auth.js';

// #280: these helpers select the install's single account with an ordered
// query, so OIDC-provisioned passwordless rows before the local account cannot
// make the target depend on SQLite's query planner.
describe('single-account helpers pick the lowest-id account deterministically (#280)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  it('targets the first-by-id passwordless user consistently for email lookup and reset', () => {
    const oidcUser = createPasswordlessUser('oidc-first@example.test');
    const localUser = createUser('local-second@example.test', 'local-password');
    const firstSession = createSession(oidcUser.userId, 'oidc');
    const secondSession = createSession(localUser.userId, 'password');

    expect(accountEmail()).toBe('oidc-first@example.test');

    const reset = resetUserPassword('brand-new-password');
    expect(reset).toMatchObject({
      userId: oidcUser.userId,
      email: 'oidc-first@example.test',
      hasLocalPassword: true,
    });

    const rows = getDb().prepare('SELECT id, email, has_local_password FROM users ORDER BY id ASC').all() as Array<{
      id: number; email: string; has_local_password: number;
    }>;
    expect(rows).toEqual([
      { id: oidcUser.userId, email: 'oidc-first@example.test', has_local_password: 1 },
      { id: localUser.userId, email: 'local-second@example.test', has_local_password: 1 },
    ]);

    // Only the targeted account's sessions are invalidated.
    expect(validateSession(firstSession)).toBeNull();
    expect(validateSession(secondSession)?.email).toBe('local-second@example.test');
  });

  it('returns null when there is no account yet', () => {
    expect(accountEmail()).toBeNull();
    expect(resetUserPassword('unused-password')).toBeNull();
  });
});
