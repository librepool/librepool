import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

const validateKey = vi.hoisted(() => vi.fn());

vi.mock('../../providers/index.js', () => ({
  resolveProvider: () => ({ name: 'test', validateKey }),
}));

const { initDb, getDb } = await import('../../db/index.js');
const { encrypt } = await import('../../lib/crypto.js');
const { checkAllKeys, clearValidationRateLimitState } = await import('../../services/health.js');

function seedKey(status: string, recent: boolean): number {
  const enc = encrypt(`check-all-${Math.random()}`);
  const row = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, enabled, status, last_checked_at)
    VALUES ('test', ?, ?, ?, ?, 1, ?, ${recent ? "datetime('now')" : 'NULL'})
  `).run(`key-${Math.random()}`, enc.encrypted, enc.iv, enc.authTag, status);
  return Number(row.lastInsertRowid);
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
});

beforeEach(() => {
  getDb().prepare('DELETE FROM api_keys').run();
  clearValidationRateLimitState();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('checkAllKeys option-aware coalescing (#378)', () => {
  it('a forced call arriving mid default pass still probes keys the default pass skipped', async () => {
    const blocking = seedKey('unknown', false);
    const recent = seedKey('healthy', true);
    const started = deferred();
    const gate = deferred();
    const forcedChecked: number[] = [];

    const first = checkAllKeys({
      concurrency: 2,
      check: async () => { started.resolve(); await gate.promise; },
    });
    await started.promise;

    const second = checkAllKeys({
      force: true,
      concurrency: 2,
      check: async (id) => { forcedChecked.push(id); },
    });
    gate.resolve();
    await first;
    const forcedResult = await second;

    expect(forcedChecked).toContain(recent);
    expect(forcedChecked).toContain(blocking);
    expect(forcedResult.checkedKeyIds).toEqual(expect.arrayContaining([recent, blocking]));
  });

  it('coalesces a second forced caller onto the queued follow-up', async () => {
    seedKey('unknown', false);
    seedKey('healthy', true);
    const started = deferred();
    const gate = deferred();
    const forced: number[] = [];
    const forcedCheck = async (id: number) => { forced.push(id); };

    const first = checkAllKeys({
      concurrency: 2,
      check: async () => { started.resolve(); await gate.promise; },
    });
    await started.promise;
    const second = checkAllKeys({ force: true, concurrency: 2, check: forcedCheck });
    const third = checkAllKeys({ force: true, concurrency: 2, check: forcedCheck });
    gate.resolve();
    await first;
    await Promise.all([second, third]);

    expect(third).toBe(second);
    expect(forced).toHaveLength(2);
  });

  it('does not coalesce a caller with different seams onto a queued pass', async () => {
    seedKey('unknown', false);
    seedKey('healthy', true);
    const started = deferred();
    const gate = deferred();
    const forcedA: number[] = [];
    const forcedB: number[] = [];

    const first = checkAllKeys({
      concurrency: 2,
      check: async () => { started.resolve(); await gate.promise; },
    });
    await started.promise;
    const second = checkAllKeys({
      force: true,
      concurrency: 2,
      check: async (id) => { forcedA.push(id); },
    });
    const third = checkAllKeys({
      force: true,
      concurrency: 2,
      check: async (id) => { forcedB.push(id); },
    });
    gate.resolve();
    await first;
    await Promise.all([second, third]);

    expect(third).not.toBe(second);
    expect(forcedA).toHaveLength(2);
    expect(forcedB).toHaveLength(2);
  });

  it('two identical scheduled calls still share one pass', async () => {
    seedKey('unknown', false);
    const started = deferred();
    const gate = deferred();
    let calls = 0;
    const check = async () => { calls++; started.resolve(); await gate.promise; };

    const first = checkAllKeys({ concurrency: 1, check });
    await started.promise;
    const second = checkAllKeys({ concurrency: 1, check });
    gate.resolve();
    const [a, b] = await Promise.all([first, second]);

    expect(calls).toBe(1);
    expect(b).toBe(a);
  });
});
