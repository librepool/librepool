import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { logger } from '../../lib/logger.js';
import {
  clearLogs,
  initServerLogs,
  resetServerLogsForTest,
  ringSnapshot,
} from '../../lib/server-logs.js';
import { installLogRedaction } from '../../lib/log-redaction.js';

const ALNUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
function filler(length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) out += ALNUM[(i * 7 + 3) % ALNUM.length];
  return out;
}

describe('typed logger', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    getDb().prepare('DELETE FROM server_logs').run();
    resetServerLogsForTest();
    initServerLogs();
    clearLogs();
  });

  afterEach(() => {
    clearLogs();
  });

  it('records level, message, and structured fields while mirroring once to stdout', () => {
    const seen: unknown[][] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => { seen.push(args); };
    const restore = installLogRedaction();

    logger.warn('[proxy] Failed to create dispatcher for "relay": boom', {
      provider: 'groq',
      model: 'llama-3.3-70b',
      event: 'proxy_dispatcher_error',
      requestId: 'req-7',
    });

    restore();
    console.warn = origWarn;

    expect(seen).toHaveLength(1);
    expect(String(seen[0]![0])).toContain('Failed to create dispatcher');

    const entries = ringSnapshot();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      level: 'warn',
      source: 'proxy',
      message: '[proxy] Failed to create dispatcher for "relay": boom',
      provider: 'groq',
      model: 'llama-3.3-70b',
      event: 'proxy_dispatcher_error',
      requestId: 'req-7',
    });
  });

  it('maps each level to the matching console writer', () => {
    const calls: string[] = [];
    const original = {
      log: console.log,
      debug: console.debug,
      warn: console.warn,
      error: console.error,
      trace: console.trace,
    };
    console.log = () => { calls.push('info'); };
    console.debug = () => { calls.push('debug'); };
    console.warn = () => { calls.push('warn'); };
    console.error = () => { calls.push('error'); };
    console.trace = () => { calls.push('trace'); };
    const restore = installLogRedaction();

    logger.info('[Test] info line');
    logger.debug('[Test] debug line');
    logger.warn('[Test] warn line');
    logger.error('[Test] error line');
    logger.trace('[Test] trace line');

    restore();
    Object.assign(console, original);

    expect(calls).toEqual(['info', 'debug', 'warn', 'error', 'trace']);
    expect(ringSnapshot().map(e => [e.level, e.message])).toEqual([
      ['info', '[Test] info line'],
      ['debug', '[Test] debug line'],
      ['warn', '[Test] warn line'],
      ['error', '[Test] error line'],
      ['trace', '[Test] trace line'],
    ]);
  });

  it('redacts credentials before recording and mirroring', () => {
    const secret = filler(40);
    const seen: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => { seen.push(args.map(String).join(' ')); };

    logger.error(`[proxy] dispatcher failed with sk-${secret}`, { event: 'proxy_dispatcher_error' });

    console.error = origError;
    expect(seen.join(' ')).not.toContain(secret);
    expect(seen.join(' ')).toContain('[redacted-key]');
    expect(ringSnapshot().at(-1)!.message).not.toContain(secret);
    expect(ringSnapshot().at(-1)!.message).toContain('[redacted-key]');
  });
});
