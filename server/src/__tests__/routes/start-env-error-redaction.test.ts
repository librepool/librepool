import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey, setSetting } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import * as fallbackLoop from '../../lib/fallback-loop.js';

// #114: `librepool start` sets NODE_ENV='' and the packaged desktop app never
// sets it. Both must behave like production for error disclosure, so a
// mid-stream failure after headers flushed returns the generic message rather
// than raw internal/provider detail.
function seedSingleDeterministicRoute() {
  const db = getDb();
  db.prepare("UPDATE models SET enabled = CASE WHEN platform = 'groq' AND model_id = 'llama-3.3-70b-versatile' THEN 1 ELSE 0 END").run();
  const enc = encrypt('gsk_start_env_redaction_test');
  db.prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES ('groq', 'k1', ?, ?, ?, 'healthy', 1)
  `).run(enc.encrypted, enc.iv, enc.authTag);
}

describe('librepool start / desktop environment hides mid-stream errors (#114)', () => {
  let app: Express;
  const ORIGINAL_NODE_ENV = process.env.NODE_ENV;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
  });

  beforeEach(() => {
    const db = getDb();
    db.prepare('DELETE FROM api_keys').run();
    db.prepare('DELETE FROM requests').run();
    db.prepare('DELETE FROM rate_limit_cooldowns').run();
    db.prepare('DELETE FROM rate_limit_usage').run();
    setSetting('ollama_emulation', 'open-loopback');
    seedSingleDeterministicRoute();
    process.env.STREAM_KEEPALIVE_MS = '10000';
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete process.env.STREAM_KEEPALIVE_MS;
    if (ORIGINAL_NODE_ENV === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = ORIGINAL_NODE_ENV;
  });

  it.each([
    { label: 'blank NODE_ENV (librepool start)', value: '' },
    { label: 'unset NODE_ENV (desktop)', value: undefined },
  ])('returns the generic message for a mid-stream failure with $label', async ({ value }) => {
    if (value === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = value;

    let resolveEntered!: () => void;
    const entered = new Promise<void>(resolve => { resolveEntered = resolve; });
    vi.spyOn(fallbackLoop, 'runFallbackLoop').mockImplementationOnce(async () => {
      resolveEntered();
      await new Promise<void>(resolve => setTimeout(resolve, 12_000));
      throw new Error('upstream exploded at /private/internal/path');
    });

    const server = app.listen(0, '127.0.0.1');
    if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
    const addr = server.address() as { port: number };
    try {
      const fetchPromise = fetch(`http://127.0.0.1:${addr.port}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + getUnifiedApiKey(),
        },
        body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'boom' }] }),
      }).then(async (res) => ({ status: res.status, text: await res.text() }));

      await entered;
      await vi.advanceTimersByTimeAsync(10_500);
      await vi.advanceTimersByTimeAsync(2000);
      const result = await fetchPromise;
      expect(result.status).toBe(200);
      const dataLine = result.text.split('\n').find(l => l.startsWith('data: ') && l !== 'data: [DONE]')!;
      const frame = JSON.parse(dataLine.slice(6));
      expect(frame.error.message).toBe('Internal server error');
      expect(result.text).not.toContain('upstream exploded');
      expect(result.text).not.toContain('/private/internal/path');
    } finally {
      server.close();
    }
  });
});
