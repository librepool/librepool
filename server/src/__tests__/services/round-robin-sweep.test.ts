import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import type { Scheduler } from '../../lib/scheduler.js';
import {
  forgetRoundRobinState,
  hasRoundRobinStateForTests,
  roundRobinStateSizeForTests,
  setRoundRobinCursor,
} from '../../services/round-robin-state.js';
import {
  ROUND_ROBIN_SWEEP_INTERVAL_MS,
  runRoundRobinSweep,
  startRoundRobinSweep,
} from '../../services/round-robin-sweep.js';

// #1235: cursors for model rows deleted outside the forgetRoundRobinState
// paths (direct DB edits, older binaries) used to linger in the map until the
// 1000-entry cap evicted them. The scheduler sweep drops entries whose owner
// row is deleted or disabled in the models table.

function makeScheduler() {
  const every: { ms: number; fn: () => void | Promise<void>; name?: string }[] = [];
  let cancelled = 0;
  const scheduler: Scheduler = {
    every(ms, fn, opts) {
      every.push({ ms, fn, name: opts?.name });
      return () => { cancelled++; };
    },
    after() {
      throw new Error('not used');
    },
  };
  return { scheduler, every, cancelled: () => cancelled };
}

function insertModel(id: number, enabled = 1): void {
  getDb().prepare(`
    INSERT INTO models (id, platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled, source)
    VALUES (?, 'groq', ?, ?, 50, 50, 'Small', ?, 'user')
  `).run(id, `rr-sweep-${id}`, `rr-sweep-${id}`, enabled);
}

describe('round-robin sweep (#1235)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    forgetRoundRobinState();
  });

  afterEach(() => {
    forgetRoundRobinState();
    vi.restoreAllMocks();
  });

  it('drops cursors owned by model rows that no longer exist, keeps the rest', () => {
    insertModel(7001);
    insertModel(7002);
    setRoundRobinCursor(7001, 'rr-sweep-gone', 4);
    setRoundRobinCursor(7002, 'rr-sweep-kept', 9);
    // 7003 was routed by an older binary and then deleted with plain SQL —
    // no forgetRoundRobinState call on that path.
    setRoundRobinCursor(7003, 'rr-sweep-orphan', 1);
    expect(roundRobinStateSizeForTests()).toBe(3);

    getDb().prepare('DELETE FROM models WHERE id = ?').run(7001);

    expect(runRoundRobinSweep()).toBe(2);
    expect(hasRoundRobinStateForTests(7001)).toBe(false);
    expect(hasRoundRobinStateForTests(7003)).toBe(false);
    expect(hasRoundRobinStateForTests(7002)).toBe(true);
    expect(roundRobinStateSizeForTests()).toBe(1);
  });

  it('drops a cursor for a retired (disabled) model row', () => {
    insertModel(7007, 0);
    setRoundRobinCursor(7007, 'rr-sweep-retired', 5);

    expect(runRoundRobinSweep()).toBe(1);
    expect(hasRoundRobinStateForTests(7007)).toBe(false);
  });

  it('is a no-op when every cursor owner still has a model row', () => {
    insertModel(7004);
    setRoundRobinCursor(7004, 'rr-sweep-only', 2);

    expect(runRoundRobinSweep()).toBe(0);
    expect(hasRoundRobinStateForTests(7004)).toBe(true);
  });

  it('registers one scheduler job and sweeps on the tick', async () => {
    const { scheduler, every } = makeScheduler();
    insertModel(7005);
    setRoundRobinCursor(7005, 'rr-sweep-job', 0);
    setRoundRobinCursor(7006, 'rr-sweep-job-orphan', 0);

    startRoundRobinSweep(scheduler);

    expect(every).toHaveLength(1);
    expect(every[0].ms).toBe(ROUND_ROBIN_SWEEP_INTERVAL_MS);
    expect(every[0].name).toBe('round-robin-sweep');
    // Boot stays quiet: the first pass waits for the first tick.
    expect(roundRobinStateSizeForTests()).toBe(2);

    getDb().prepare('DELETE FROM models WHERE id = ?').run(7005);
    await every[0].fn();

    expect(hasRoundRobinStateForTests(7005)).toBe(false);
    expect(hasRoundRobinStateForTests(7006)).toBe(false);
    expect(roundRobinStateSizeForTests()).toBe(0);
  });

  it('a failing sweep does not throw out of the tick', async () => {
    const { scheduler, every } = makeScheduler();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    getDb().close();
    try {
      startRoundRobinSweep(scheduler);
      expect(() => { every[0].fn(); }).not.toThrow();
      expect(error).toHaveBeenCalled();
    } finally {
      error.mockRestore();
      initDb(':memory:');
    }
  });
});
