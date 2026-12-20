import { EventEmitter } from 'node:events';
import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installGracefulShutdown } from '../../lib/graceful-shutdown.js';
import { NodeScheduler } from '../../lib/scheduler.js';

function fakeProcess() {
  const emitter = new EventEmitter();
  const exit = vi.fn();
  return { proc: { once: emitter.once.bind(emitter), exit } as any, emitter, exit };
}

describe('installGracefulShutdown', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('closes the server and the database on SIGTERM, then exits 0', async () => {
    const server = http.createServer((_req, res) => res.end('ok'));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { proc, emitter, exit } = fakeProcess();
    const closeDb = vi.fn();
    installGracefulShutdown({ servers: () => [server], closeDb, proc, logger: { log: vi.fn(), error: vi.fn() } });

    emitter.emit('SIGTERM');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    expect(closeDb).toHaveBeenCalledTimes(1);
    expect(server.listening).toBe(false);
  });

  it('exits non-zero when a request outlives the grace period', async () => {
    vi.useFakeTimers();
    const stuck = { close: vi.fn(), closeIdleConnections: vi.fn() } as unknown as http.Server;
    const { proc, emitter, exit } = fakeProcess();
    installGracefulShutdown({ servers: () => [stuck], closeDb: vi.fn(), proc, graceMs: 500, logger: { log: vi.fn(), error: vi.fn() } });

    emitter.emit('SIGINT');
    expect(exit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('handles the second signal of a double Ctrl-C only once', async () => {
    const { proc, emitter, exit } = fakeProcess();
    const closeDb = vi.fn();
    installGracefulShutdown({ servers: () => [], closeDb, proc, logger: { log: vi.fn(), error: vi.fn() } });
    emitter.emit('SIGTERM');
    emitter.emit('SIGINT');
    expect(closeDb).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('runs the stop step before closing the database (#316)', async () => {
    const events: string[] = [];
    const stuck = { close: vi.fn(), closeIdleConnections: vi.fn() } as unknown as http.Server;
    const { proc, emitter, exit } = fakeProcess();
    installGracefulShutdown({
      servers: () => [stuck],
      beforeCloseDb: () => { events.push('stop'); },
      closeDb: () => { events.push('closeDb'); },
      proc,
      logger: { log: vi.fn(), error: vi.fn() },
    });

    emitter.emit('SIGTERM');
    // The stop step runs immediately on the signal, not after requests drain.
    expect(events).toEqual(['stop']);
    expect(exit).not.toHaveBeenCalled();

    const closeCb = (stuck.close as any).mock.calls[0][0] as () => void;
    closeCb();
    expect(events).toEqual(['stop', 'closeDb']);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('does not start a new scheduled pass during the grace window (#316)', () => {
    vi.useFakeTimers();
    const scheduler = new NodeScheduler();
    const pass = vi.fn();
    const stop = scheduler.every(100, pass);
    const stuck = { close: vi.fn(), closeIdleConnections: vi.fn() } as unknown as http.Server;
    const { proc, emitter, exit } = fakeProcess();
    installGracefulShutdown({
      servers: () => [stuck],
      beforeCloseDb: () => { stop(); },
      closeDb: vi.fn(),
      proc,
      graceMs: 1_000,
      logger: { log: vi.fn(), error: vi.fn() },
    });

    emitter.emit('SIGTERM');
    vi.advanceTimersByTime(500);
    expect(pass).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('stops scheduler-level jobs and ignores scheduling after stop (#316)', () => {
    vi.useFakeTimers();
    const scheduler = new NodeScheduler();
    const pass = vi.fn();
    scheduler.every(100, pass);
    scheduler.after(100, pass);
    const stuck = { close: vi.fn(), closeIdleConnections: vi.fn() } as unknown as http.Server;
    const { proc, emitter, exit } = fakeProcess();
    installGracefulShutdown({
      servers: () => [stuck],
      beforeCloseDb: () => { scheduler.stop(); },
      closeDb: vi.fn(),
      proc,
      graceMs: 1_000,
      logger: { log: vi.fn(), error: vi.fn() },
    });

    emitter.emit('SIGTERM');
    // A listen callback racing the signal may still try to arm a job.
    const late = vi.fn();
    scheduler.every(100, late);
    scheduler.after(100, late);
    vi.advanceTimersByTime(500);
    expect(pass).not.toHaveBeenCalled();
    expect(late).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('still closes the database when the stop step throws (#316)', async () => {
    const { proc, emitter, exit } = fakeProcess();
    const closeDb = vi.fn();
    const logger = { log: vi.fn(), error: vi.fn() };
    installGracefulShutdown({
      servers: () => [],
      beforeCloseDb: () => { throw new Error('stop boom'); },
      closeDb,
      proc,
      logger,
    });

    emitter.emit('SIGINT');
    expect(logger.error).toHaveBeenCalled();
    expect(closeDb).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });
});
