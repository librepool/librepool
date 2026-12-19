import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import { createApp } from '../../app.js';
import { getDb, getUnifiedApiKey, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { AUTH_FAILURE_COOLDOWN_MS } from '../../lib/fallback-loop.js';

let server: Server;
let url: string;
let target: string;
let panel: string[];

beforeAll(async () => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  const db = getDb();
  const models = db.prepare("SELECT id, model_id FROM models WHERE platform = 'groq' AND enabled = 1 ORDER BY id LIMIT 3")
    .all() as { id: number; model_id: string }[];
  [target, ...panel] = models.map(m => m.model_id);
  // Keep just one auto judge. Skipping that model forces best-of, even
  // though its second key could still synthesize the panel answers.
  db.prepare("DELETE FROM settings WHERE key = 'active_profile_id'").run();
  db.prepare('UPDATE fallback_config SET enabled = (model_db_id = ?)').run(models[0].id);

  server = createApp().listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  url = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/v1/chat/completions';
});

beforeEach(() => {
  const db = getDb();
  db.exec('DELETE FROM api_keys; DELETE FROM requests; DELETE FROM rate_limit_cooldowns;');
  for (const key of ['first', 'second']) {
    const { encrypted, iv, authTag } = encrypt('fusion-test-' + key);
    db.prepare("INSERT INTO api_keys (platform, encrypted_key, iv, auth_tag, status) VALUES ('groq', ?, ?, ?, 'healthy')")
      .run(encrypted, iv, authTag);
  }
});

afterEach(() => vi.restoreAllMocks());
afterAll(() => { server.close(); });

async function run(slot: 'panel' | 'judge', stream: boolean, failure: 'auth' | 'validation' | 'partial', pinned = false) {
  const localFetch = global.fetch;
  let rejected: string | undefined;
  vi.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
    if (String(input) === url) return localFetch(input, init);
    if (String(input).endsWith('/models')) return Response.json({}, { status: 401 });
    const body = JSON.parse(String(init?.body));
    if (body.model === target) {
      const key = new Headers(init?.headers).get('authorization')!;
      rejected ??= key;
      if (key === rejected) {
        // A bare validation error is terminal. The adapter marks an HTTP
        // 400 from the provider separately as an upstream rejection.
        if (failure === 'validation') throw Object.assign(new Error('Invalid request'), { status: 400 });
        if (failure === 'partial') {
          return new Response(new ReadableStream({
            start(c) { c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n')); },
            pull(c) { c.error(Object.assign(new Error('Unauthorized'), { status: 401 })); },
          }));
        }
        return Response.json({ error: { message: 'Invalid API key' } }, { status: 401 });
      }
    }
    const content = body.model === target ? 'sibling answer' : 'panel answer';
    if (body.stream) return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\ndata: [DONE]\n\n');
    return Response.json({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] });
  });

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + getUnifiedApiKey() },
    body: JSON.stringify({
      model: 'fusion', messages: [{ role: 'user', content: 'q' }], stream,
      fusion: { models: slot === 'panel' ? [target] : panel, judge: pinned ? target : undefined },
    }),
  });
  const raw = await res.text();
  const answer = stream
    ? raw.split('\n').filter(l => l.startsWith('data: {')).map(l => JSON.parse(l.slice(6)).choices?.[0]?.delta?.content).join('')
    : JSON.parse(raw).choices?.[0]?.message?.content;
  const attempts = getDb().prepare('SELECT key_id, status FROM requests WHERE model_id = ? ORDER BY id')
    .all(target) as { key_id: number; status: string }[];
  return { status: res.status, answer, attempts };
}

it.each([
  ['panel', false, false], ['judge', false, false], ['judge', true, false],
  ['judge', false, true], ['judge', true, true],
] as const)('retries a sibling key on %s 401 (stream=%s, pinned=%s)', async (slot, stream, pinned) => {
  const { status, answer, attempts } = await run(slot, stream, 'auth', pinned);
  expect(status).toBe(200);
  expect(answer).toBe('sibling answer');
  expect(attempts.map(a => a.status)).toEqual(['error', 'success']);
  expect(attempts[1].key_id).not.toBe(attempts[0].key_id);
  const rows = getDb().prepare('SELECT key_id, expires_at_ms FROM rate_limit_cooldowns')
    .all() as { key_id: number; expires_at_ms: number }[];
  expect(rows).toHaveLength(1);
  expect(rows[0].key_id).toBe(attempts[0].key_id);
  expect(rows[0].expires_at_ms - Date.now()).toBeGreaterThan(AUTH_FAILURE_COOLDOWN_MS - 10_000);
  expect(rows[0].expires_at_ms - Date.now()).toBeLessThanOrEqual(AUTH_FAILURE_COOLDOWN_MS);
  await vi.waitFor(() => expect(getDb().prepare("SELECT id FROM api_keys WHERE status = 'invalid'").all())
    .toEqual([{ id: attempts[0].key_id }]));
});

it.each([['panel', false], ['judge', false], ['judge', true]] as const)(
  'does not rotate keys for a bare validation 400 on %s (stream=%s)', async (slot, stream) => {
    const { status, answer, attempts } = await run(slot, stream, 'validation');
    expect(status).toBe(slot === 'panel' ? 502 : 200);
    if (slot === 'judge') expect(answer).toBe('panel answer');
    expect(attempts).toHaveLength(1);
    expect(getDb().prepare('SELECT * FROM rate_limit_cooldowns').all()).toEqual([]);
  },
);

it('keeps the partial judge answer without retrying after the first delta', async () => {
  const { answer, attempts } = await run('judge', true, 'partial');
  expect(answer).toBe('partial');
  expect(attempts).toHaveLength(1);
  expect(getDb().prepare('SELECT key_id FROM rate_limit_cooldowns').all()).toEqual([{ key_id: attempts[0].key_id }]);
});
