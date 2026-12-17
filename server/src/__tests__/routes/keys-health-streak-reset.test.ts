import { describe, it, expect, beforeAll, afterEach, beforeEach, vi } from 'vitest';
import type { Express } from 'express';

const validateKey = vi.fn();
vi.mock('../../providers/index.js', async (importOriginal) => {
  const actual = await importOriginal() as any;
  return {
    ...actual,
    resolveProvider: () => ({ name: 'fake', validateKey, supportsKeyValidation: true }),
  };
});

const { createApp } = await import('../../app.js');
const { initDb, getDb } = await import('../../db/index.js');
const { encrypt } = await import('../../lib/crypto.js');
const { checkKeyHealth, clearTransportFailureState } = await import('../../services/health.js');
const { mintDashboardToken, isGatedApiPath } = await import('../helpers/auth.js');

let app: Express;
let dashToken = '';
let nextId = 7000;

async function request(method: string, path: string, body?: unknown) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(isGatedApiPath(path) ? { Authorization: `Bearer ${dashToken}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: data };
}

function seedKey(platform = 'groq'): number {
  const id = ++nextId;
  const enc = encrypt(`key-${id}`);
  getDb().prepare(`
    INSERT INTO api_keys (id, platform, label, encrypted_key, iv, auth_tag, enabled, status)
    VALUES (?, ?, ?, ?, ?, ?, 1, 'healthy')
  `).run(id, platform, `k-${id}`, enc.encrypted, enc.iv, enc.authTag);
  return id;
}

function enabledOf(id: number): number {
  return (getDb().prepare('SELECT enabled FROM api_keys WHERE id = ?').get(id) as { enabled: number }).enabled;
}
function statusOf(id: number): string {
  return (getDb().prepare('SELECT status FROM api_keys WHERE id = ?').get(id) as { status: string }).status;
}

async function driveInvalid(id: number, times: number): Promise<void> {
  validateKey.mockResolvedValue(false);
  for (let i = 0; i < times; i++) await checkKeyHealth(id);
}

describe('operator actions reset health failure streaks (#521)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
  });

  beforeEach(() => {
    validateKey.mockReset();
    clearTransportFailureState();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    delete process.env.HEALTH_TRANSPORT_PARK_AFTER;
    vi.restoreAllMocks();
  });

  it('re-enabling a key needs a full fresh streak before auto-disabling again', async () => {
    const id = seedKey();
    await driveInvalid(id, 3);
    expect(enabledOf(id)).toBe(0);

    const res = await request('PATCH', `/api/keys/${id}`, { enabled: true });
    expect(res.status).toBe(200);
    expect(enabledOf(id)).toBe(1);

    await driveInvalid(id, 1);
    expect(enabledOf(id)).toBe(1);
    await driveInvalid(id, 2);
    expect(enabledOf(id)).toBe(0);
  });

  it('replacing the credential resets the invalid streak', async () => {
    const id = seedKey();
    await driveInvalid(id, 3);
    expect(enabledOf(id)).toBe(0);

    const res = await request('PATCH', `/api/keys/${id}`, { key: 'gsk_brand_new_credential_123' });
    expect(res.status).toBe(200);
    expect(enabledOf(id)).toBe(1);

    await driveInvalid(id, 1);
    expect(enabledOf(id)).toBe(1);
  });

  it('bulk re-enabling a platform resets the invalid streak', async () => {
    const id = seedKey();
    await driveInvalid(id, 3);
    expect(enabledOf(id)).toBe(0);

    const res = await request('PATCH', '/api/keys/platform/groq', { enabled: true });
    expect(res.status).toBe(200);
    expect(enabledOf(id)).toBe(1);

    await driveInvalid(id, 1);
    expect(enabledOf(id)).toBe(1);
  });

  it('replacing the credential resets the transport parking streak', async () => {
    process.env.HEALTH_TRANSPORT_PARK_AFTER = '2';
    const id = seedKey();
    validateKey.mockRejectedValue(new Error('getaddrinfo ENOTFOUND api.groq.com'));
    await checkKeyHealth(id);

    const res = await request('PATCH', `/api/keys/${id}`, { key: 'gsk_brand_new_credential_456' });
    expect(res.status).toBe(200);

    await checkKeyHealth(id);
    expect(statusOf(id)).not.toBe('error');
  });
});
