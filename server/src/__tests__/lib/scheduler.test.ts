import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeScheduler } from '../../lib/scheduler.js';

describe('NodeScheduler.every (#76)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('skips ticks while the previous run is still pending and never overlaps', async () => {
    vi.useFakeTimers();
    const scheduler = new NodeScheduler();
    let calls = 0;
    let inFlight = 0;
    let maxInFlight = 0;

    const stop = scheduler.every(100, async () => {
      calls++;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise<void>((resolve) => setTimeout(resolve, 150));
      } finally {
        inFlight--;
      }
    });

    // First tick runs at 100 and stays pending until 250; the tick at 200 is
    // skipped; the next run starts only at 300.
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(2);
    expect(maxInFlight).toBe(1);
    stop();
  });

  it('logs a rejected run once with the scheduler name and keeps ticking', async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const scheduler = new NodeScheduler();
    let calls = 0;

    const stop = scheduler.every(
      100,
      () => {
        calls++;
        if (calls === 1) return Promise.reject(new Error('boom'));
        return undefined;
      },
      { name: 'nightly-backup' },
    );

    await vi.advanceTimersByTimeAsync(100);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0][0])).toContain('nightly-backup');

    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(2);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    stop();
  });

  it('logs a synchronous throw and keeps ticking', async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const scheduler = new NodeScheduler();
    let calls = 0;

    const stop = scheduler.every(
      100,
      () => {
        calls++;
        if (calls === 1) throw new Error('sync boom');
      },
      { name: 'sync-job' },
    );

    await vi.advanceTimersByTimeAsync(100);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0][0])).toContain('sync-job');

    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(2);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    stop();
  });

  it('stops running after the returned stop function is called', async () => {
    vi.useFakeTimers();
    const scheduler = new NodeScheduler();
    let calls = 0;

    const stop = scheduler.every(100, () => { calls++; });
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(1);

    stop();
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toBe(1);
  });
});
