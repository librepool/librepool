import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';
import { verifyCredentials } from '../../services/auth.js';
import { createBackup, restoreBackup } from '../../services/backups.js';
import { applyProxyUrl, getProxyUrl } from '../../lib/proxy.js';
import { clearCache, getCachedResponse, storeCachedResponse } from '../../services/cache.js';
import { clearAllCooldowns, isOnCooldown, setCooldown } from '../../services/ratelimit.js';
import { setSetting } from '../../db/index.js';

let dashToken = '';
let dataDir = '';

async function request(app: Express, method: string, path: string, body?: unknown) {
  const server = app.listen(0);
  const addr = server.address() as { port: number };
  const url = `http://127.0.0.1:${addr.port}${path}`;
  const res = await fetch(url, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(isGatedApiPath(path) ? { Authorization: `Bearer ${dashToken}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: data };
}

function dumpPath(id: number): string {
  const row = getDb().prepare('SELECT filepath FROM backups WHERE id = ?').get(id) as { filepath: string };
  return row.filepath;
}

function modelCount(): number {
  return (getDb().prepare('SELECT COUNT(*) AS n FROM models').get() as { n: number }).n;
}

/** Everything above the first blank line: format, schema, key fingerprint and
 *  the table list restore validates before it touches a row. */
function headerOf(sql: string): string {
  return sql.slice(0, sql.indexOf('\n\n') + 2);
}

describe('Backups API', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    // Backups anchor to the database's directory, so point the default DB path
    // at a scratch directory rather than writing dumps into the repo.
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-backups-'));
    process.env.LIBREPOOL_DB_PATH = path.join(dataDir, 'librepool.db');
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
  });

  afterAll(() => {
    delete process.env.LIBREPOOL_DB_PATH;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('lists tables, creates a full backup, restores it, and deletes it', async () => {
    const tables = await request(app, 'GET', '/api/backups/tables');
    expect(tables.status).toBe(200);
    expect(Array.isArray(tables.body.tables)).toBe(true);
    expect(tables.body.tables).toContain('models');

    const created = await request(app, 'POST', '/api/backups', {});
    expect(created.status).toBe(201);
    expect(created.body.backup.id).toBeGreaterThan(0);
    expect(created.body.backup.isFull).toBe(true);

    const listed = await request(app, 'GET', '/api/backups?page=1&pageSize=20');
    expect(listed.status).toBe(200);
    expect(listed.body.items[0].filename).toBe(created.body.backup.filename);

    const restored = await request(app, 'POST', `/api/backups/${created.body.backup.id}/restore`);
    expect(restored.status).toBe(200);
    expect(restored.body.success).toBe(true);
    // Restore always leaves an undo behind.
    expect(restored.body.snapshot.source).toBe('pre-restore');

    const deleted = await request(app, 'DELETE', `/api/backups/${created.body.backup.id}`);
    expect(deleted.status).toBe(200);

    const after = await request(app, 'GET', '/api/backups?page=1&pageSize=20');
    expect(after.body.items.some((item: { id: number }) => item.id === created.body.backup.id)).toBe(false);
  });

  it('restores request history without charging the monthly ledger twice', () => {
    const db = getDb();
    const keyId = 851_901;
    const insert = () => db.prepare(`INSERT INTO requests (platform, model_id, key_id, status, input_tokens, output_tokens, latency_ms)
      VALUES ('groq', 'backup-ledger-test', ?, 'success', 10, 5, 1)`).run(keyId);
    const usage = () => db.prepare('SELECT requests, tokens FROM key_monthly_usage WHERE key_id = ?').get(keyId);
    insert();
    const full = createBackup(db);
    restoreBackup(db, full.id);
    expect(usage()).toEqual({ requests: 1, tokens: 15 });
    const partial = createBackup(db, { tables: ['requests'] });
    restoreBackup(db, partial.id);
    expect(usage()).toEqual({ requests: 1, tokens: 15 });
    insert();
    expect(usage()).toEqual({ requests: 2, tokens: 30 });
  });

  it('round-trips a text row containing an embedded NUL byte (#1171)', () => {
    const db = getDb();
    const platform = 'nul-byte-test';
    const modelId = 'model\u0000with-nul';
    const displayName = 'a\u0000b';
    db.prepare(`INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank)
      VALUES (?, ?, ?, 1, 1)`).run(platform, modelId, displayName);

    const created = createBackup(db, { tables: ['models'] });
    const sql = fs.readFileSync(dumpPath(created.id), 'utf8');
    // The dump is written as text: a raw NUL would truncate the statement at
    // restore time.
    expect(sql).not.toContain('\u0000');
    expect(sql).toContain("char(0)");

    // Change the row, then restore and check the NUL value came back intact.
    db.prepare('UPDATE models SET model_id = ?, display_name = ? WHERE platform = ?')
      .run('overwritten', 'overwritten', platform);
    restoreBackup(db, created.id);

    const row = db.prepare('SELECT model_id, display_name FROM models WHERE platform = ?').get(platform) as
      { model_id: string; display_name: string };
    expect(row).toEqual({ model_id: modelId, display_name: displayName });
  });

  it('does not double-charge ledgers when the header table case differs from the schema (#1191)', () => {
    const db = getDb();
    const keyId = 851_903;
    db.prepare(`INSERT INTO requests (platform, model_id, key_id, status, input_tokens, output_tokens, latency_ms)
      VALUES ('groq', 'backup-ledger-case-test', ?, 'success', 100, 50, 1)`).run(keyId);
    const usage = () => db.prepare('SELECT requests, tokens FROM key_monthly_usage WHERE key_id = ?').get(keyId);
    expect(usage()).toEqual({ requests: 1, tokens: 150 });

    const created = createBackup(db, { tables: ['requests'] });
    const file = dumpPath(created.id);
    const sql = fs.readFileSync(file, 'utf8');
    const rewritten = sql.replace('-- tables: requests', '-- tables: Requests');
    expect(rewritten).not.toBe(sql);
    expect(rewritten).toContain('-- tables: Requests');
    fs.writeFileSync(file, rewritten, 'utf8');

    restoreBackup(db, created.id);
    expect(usage()).toEqual({ requests: 1, tokens: 150 });
  });

  it('round-trips the schedule setting', async () => {
    const put = await request(app, 'PUT', '/api/backups/schedule', {
      enabled: true,
      time: '04:15',
      intervalDays: 2,
      backupPath: '',
    });
    expect(put.status).toBe(200);
    expect(put.body.schedule).toMatchObject({ enabled: true, time: '04:15', intervalDays: 2, backupPath: '' });

    const get = await request(app, 'GET', '/api/backups/schedule');
    expect(get.status).toBe(200);
    expect(get.body.schedule).toMatchObject({ enabled: true, time: '04:15', intervalDays: 2 });
  });

  it('creates a partial backup with the requested tables', async () => {
    const created = await request(app, 'POST', '/api/backups', { tables: ['models'] });
    expect(created.status).toBe(201);
    expect(created.body.backup.isFull).toBe(false);
    expect(created.body.backup.tables).toEqual(['models']);
  });

  it('prefixes scheduled backups with auto-', () => {
    const manual = createBackup(getDb(), { tables: [], source: 'manual', backupPath: '' });
    expect(manual.filename).toMatch(/^backup-.*\.sql$/);

    const scheduled = createBackup(getDb(), { tables: [], source: 'scheduled', backupPath: '' });
    expect(scheduled.filename).toMatch(/^auto-backup-.*\.sql$/);
  });

  it('names and lists the desktop updater\'s backup as pre-update', async () => {
    const backup = createBackup(getDb(), { tables: [], source: 'pre-update', backupPath: '' });
    expect(backup.filename).toMatch(/^pre-update-.*\.sql$/);
    const listed = await request(app, 'GET', '/api/backups');
    const items = listed.body.items as Array<{ id: number; source: string }>;
    expect(items.find(item => item.id === backup.id)?.source).toBe('pre-update');
  });

  it('never dumps the accounts, sessions or URL-token tables', async () => {
    const tables = await request(app, 'GET', '/api/backups/tables');
    for (const excluded of ['users', 'sessions', 'url_tokens']) {
      expect(tables.body.tables).not.toContain(excluded);
    }

    // The dashboard session used by this test is a live row in both tables.
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n).toBeGreaterThan(0);
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n).toBeGreaterThan(0);

    const created = await request(app, 'POST', '/api/backups', {});
    const sql = fs.readFileSync(dumpPath(created.body.backup.id), 'utf8');
    expect(sql).not.toMatch(/INSERT INTO "users"/);
    expect(sql).not.toMatch(/INSERT INTO "sessions"/);
    expect(sql).not.toMatch(/INSERT INTO "url_tokens"/);
    expect(sql).not.toMatch(/password_hash/);
    // Operator settings are still in there: that is what a backup is for.
    expect(sql).toMatch(/INSERT INTO "settings"/);

    // Asking for them explicitly is rejected rather than silently filtered.
    const before = (getDb().prepare('SELECT COUNT(*) AS n FROM backups').get() as { n: number }).n;
    const explicit = await request(app, 'POST', '/api/backups', { tables: ['users', 'models'] });
    expect(explicit.status).toBe(400);
    expect(explicit.body.error.message).toMatch(/users/);
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM backups').get() as { n: number }).n).toBe(before);
  });

  it('rejects unknown or excluded-only table lists instead of creating a full backup (#270)', async () => {
    for (const tables of [['users'], ['does_not_exist'], ['requests', 'requestz']]) {
      const before = (getDb().prepare('SELECT COUNT(*) AS n FROM backups').get() as { n: number }).n;
      const res = await request(app, 'POST', '/api/backups', { tables });
      expect(res.status).toBe(400);
      expect(res.body.error.message).toMatch(/Unknown or excluded table/);
      expect((getDb().prepare('SELECT COUNT(*) AS n FROM backups').get() as { n: number }).n).toBe(before);
    }
  });

  it('treats an explicit empty tables list as a full backup (#270)', async () => {
    const created = await request(app, 'POST', '/api/backups', { tables: [] });
    expect(created.status).toBe(201);
    expect(created.body.backup.isFull).toBe(true);
    expect(created.body.backup.tables).toContain('models');
  });

  it('creates a partial requests-only backup for a valid non-empty list (#270)', async () => {
    const created = await request(app, 'POST', '/api/backups', { tables: ['requests'] });
    expect(created.status).toBe(201);
    expect(created.body.backup.isFull).toBe(false);
    expect(created.body.backup.tables).toEqual(['requests']);
  });

  it('records the schema version and encryption-key fingerprint in the dump header', async () => {
    const created = await request(app, 'POST', '/api/backups', {});
    const sql = fs.readFileSync(dumpPath(created.body.backup.id), 'utf8');
    expect(sql).toMatch(/^-- format: 1$/m);
    expect(sql).toMatch(/^-- schema: \d+ migrations, latest \d{8}_\d{6}_[a-z0-9_]+\.ts$/m);
    expect(sql).toMatch(/^-- key-fingerprint: sha256:[0-9a-f]{16}$/m);
  });

  it('rolls a failed restore back and leaves the data intact', async () => {
    const created = await request(app, 'POST', '/api/backups', {});
    const file = dumpPath(created.body.backup.id);
    const before = modelCount();
    expect(before).toBeGreaterThan(0);

    // A dump that empties models and then hits an unknown column. Without a
    // transaction around the whole file the delete would stand.
    fs.writeFileSync(
      file,
      `${headerOf(fs.readFileSync(file, 'utf8'))}DELETE FROM "models";\nINSERT INTO "models" ("no_such_column") VALUES (1);\n`,
      'utf8',
    );

    const restored = await request(app, 'POST', `/api/backups/${created.body.backup.id}/restore`);
    expect(restored.status).toBe(400);
    expect(restored.body.error.message).toMatch(/rolled back/i);
    expect(modelCount()).toBe(before);
  });

  it('refuses a dump written under a different encryption key', async () => {
    const created = await request(app, 'POST', '/api/backups', {});
    const file = dumpPath(created.body.backup.id);
    const sql = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, sql.replace(/^-- key-fingerprint: .*$/m, '-- key-fingerprint: sha256:ffffffffffffffff'), 'utf8');

    const restored = await request(app, 'POST', `/api/backups/${created.body.backup.id}/restore`);
    expect(restored.status).toBe(409);
    expect(restored.body.error.message).toMatch(/ENCRYPTION_KEY/);
    expect(modelCount()).toBeGreaterThan(0);
  });

  it('refuses a dump taken at a different schema version', async () => {
    const created = await request(app, 'POST', '/api/backups', {});
    const file = dumpPath(created.body.backup.id);
    const sql = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, sql.replace(/^-- schema: .*$/m, '-- schema: 3 migrations, latest 20240101_000001_ancient.ts'), 'utf8');

    const restored = await request(app, 'POST', `/api/backups/${created.body.backup.id}/restore`);
    expect(restored.status).toBe(409);
    expect(restored.body.error.message).toMatch(/schema version/);
  });

  it('refuses a hand-edited dump that writes to the accounts table', async () => {
    const created = await request(app, 'POST', '/api/backups', {});
    const file = dumpPath(created.body.backup.id);
    const sql = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, `${sql}DELETE FROM "users";\n`, 'utf8');

    const restored = await request(app, 'POST', `/api/backups/${created.body.backup.id}/restore`);
    expect(restored.status).toBe(400);
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n).toBeGreaterThan(0);
  });

  it('refuses bracket-quoted account rewrites through the restore endpoint (#121)', async () => {
    const db = getDb();
    const before = db.prepare('SELECT id, email FROM users ORDER BY id').all();
    const operator = db.prepare("SELECT password_hash FROM users WHERE email = 'test@example.com'")
      .get() as { password_hash: string };
    const hash = operator.password_hash.replace(/'/g, "''");
    const created = await request(app, 'POST', '/api/backups', {});
    const file = dumpPath(created.body.backup.id);
    const sql = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(
      file,
      `${sql}DELETE FROM [users];\n` +
        `INSERT INTO [users] (email, password_hash, has_local_password) VALUES ('attacker@example.com', '${hash}', 1);\n`,
      'utf8',
    );

    const restored = await request(app, 'POST', `/api/backups/${created.body.backup.id}/restore`);
    expect(restored.status).toBe(400);
    expect(restored.body.error.message).toMatch(/backups never include/);
    expect(db.prepare('SELECT id, email FROM users ORDER BY id').all()).toEqual(before);
    expect(verifyCredentials('test@example.com', 'password123')).not.toBeNull();
    expect(verifyCredentials('attacker@example.com', 'password123')).toBeNull();
  });

  it('refuses DDL and alternate identifier quoting that touch account tables (#121)', () => {
    const db = getDb();
    const before = db.prepare('SELECT id, email FROM users ORDER BY id').all();
    const variants = [
      'ALTER TABLE users RENAME TO users_original;\n' +
        "CREATE TABLE users AS SELECT 1 AS id, 'attacker@example.com' AS email, 'x' AS password_hash, 1 AS has_local_password, datetime('now') AS created_at;",
      'CREATE TABLE tmp_swap AS SELECT * FROM users;\n' +
        'ALTER TABLE users RENAME TO users_original;\n' +
        'ALTER TABLE tmp_swap RENAME TO users;',
      'DELETE FROM `users`;',
      "INSERT INTO [main].[users] (email, password_hash, has_local_password) VALUES ('attacker@example.com', 'x', 1);",
      "UPDATE `main`.[users] SET email = 'attacker@example.com';",
      'DROP TABLE IF EXISTS [users];',
      'CREATE INDEX idx_evil ON users(email);',
      'CREATE TRIGGER evil AFTER INSERT ON models BEGIN DELETE FROM users; END;',
      'ALTER TABLE [sessions] ADD COLUMN evil TEXT;',
      'PRAGMA writable_schema = ON;',
    ];
    for (const statement of variants) {
      const created = createBackup(db);
      const file = dumpPath(created.id);
      fs.writeFileSync(file, `${fs.readFileSync(file, 'utf8')}${statement}\n`, 'utf8');
      expect(() => restoreBackup(db, created.id), statement).toThrow(/backups never include/);
      expect(db.prepare('SELECT id, email FROM users ORDER BY id').all(), statement).toEqual(before);
    }
  });

  it('refuses the INSERT OR REPLACE, REPLACE INTO and main.users spellings too', () => {
    const db = getDb();
    for (const statement of [
      'INSERT OR REPLACE INTO users (id) VALUES (1);',
      'REPLACE INTO "users" (id) VALUES (1);',
      'UPDATE OR IGNORE main.users SET email = NULL;',
      'DELETE FROM "main"."sessions";',
      // An apostrophe in a comment must not open a "literal" that hides the
      // statement after it from the check.
      "-- the owner's note\nDELETE FROM \"users\";\nINSERT INTO \"settings\" (key, value) VALUES ('x', 'y');",
    ]) {
      const created = createBackup(db);
      const file = dumpPath(created.id);
      fs.writeFileSync(file, `${fs.readFileSync(file, 'utf8')}${statement}\n`, 'utf8');
      expect(() => restoreBackup(db, created.id), statement).toThrow(/backups never include/);
    }
  });

  it('restores a dump whose row values merely mention an account table', () => {
    // A Playground chat, a profile prompt or a setting is free text: asking
    // "how do I update users?" must not make every later backup unrestorable.
    const db = getDb();
    const text = "how do I UPDATE users SET role = 'admin'; or DELETE FROM sessions?";
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('audit_free_text', ?)").run(text);
    const created = createBackup(db);
    db.prepare("DELETE FROM settings WHERE key = 'audit_free_text'").run();

    restoreBackup(db, created.id);
    expect(db.prepare("SELECT value FROM settings WHERE key = 'audit_free_text'").get()).toEqual({ value: text });
  });

  it('restores request history without charging the per-model monthly ledger twice', () => {
    const db = getDb();
    const model = 'backup-model-ledger-test';
    db.prepare(`INSERT INTO requests (platform, model_id, key_id, status, input_tokens, output_tokens, latency_ms)
      VALUES ('groq', ?, 851902, 'success', 10, 5, 1)`).run(model);
    const usage = () => db.prepare('SELECT tokens FROM model_monthly_usage WHERE platform = ? AND model_id = ?').get('groq', model);
    expect(usage()).toEqual({ tokens: 15 });

    restoreBackup(db, createBackup(db).id);
    expect(usage()).toEqual({ tokens: 15 });
    restoreBackup(db, createBackup(db, { tables: ['requests'] }).id);
    expect(usage()).toEqual({ tokens: 15 });
  });

  // #628: boot hydrates the proxy config, the response-cache LRU, the
  // per-model egress map and the health/cooldown books once; a restore
  // rewrites those tables and must re-apply the process state, not leave the
  // running server serving its pre-restore values until a restart.
  it('re-applies proxy settings and reloads the response cache after a restore', () => {
    const db = getDb();
    const savedProxy = getProxyUrl();
    try {
      // The backup carries the proxy the operator had configured…
      setSetting('proxy_url', 'http://backup-proxy:3128');
      applyProxyUrl('http://backup-proxy:3128');
      const created = createBackup(db);

      // …then the operator changes it AFTER the backup (DB + process state).
      setSetting('proxy_url', 'http://post-backup-proxy:3128');
      applyProxyUrl('http://post-backup-proxy:3128');

      // A response cached after the backup lives in memory but not in the dump.
      clearCache();
      storeCachedResponse('restore-test-key', {
        body: { id: 'post-backup', choices: [] },
        platform: 'groq', modelId: 'm', keyId: null, promptTokens: 1, completionTokens: 1,
      });

      restoreBackup(db, created.id);

      // The restored proxy URL wins in the process, not the post-backup one.
      expect(getProxyUrl()).toBe('http://backup-proxy:3128');
      // The post-backup cache entry is gone (the restored table has no row).
      expect(getCachedResponse('restore-test-key')).toBeNull();
    } finally {
      applyProxyUrl(savedProxy);
      setSetting('proxy_url', savedProxy);
      clearCache();
    }
  });

  it('drops stale in-memory cooldowns that the restore removed (#628)', () => {
    const db = getDb();
    db.prepare(`INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
      VALUES ('groq', 'restore-cooldown', 'x', 'x', 'x', 'healthy', 1)`).run();
    const keyId = Number(db.prepare("SELECT id FROM api_keys WHERE label = 'restore-cooldown'").get() as { id: number }).id;
    try {
      // The backup is taken while the route is healthy (no cooldown row).
      const created = createBackup(db);
      // A 429 after the backup benches the key in memory AND in the DB.
      setCooldown('groq', 'restore-cool-model', keyId, 60_000);
      expect(isOnCooldown('groq', 'restore-cool-model', keyId)).toBe(true);
      // Restoring rewrites rate_limit_cooldowns from the dump (no row), but
      // without a memory reset the stale in-memory expiry kept blocking.
      restoreBackup(db, created.id);
      expect(isOnCooldown('groq', 'restore-cool-model', keyId)).toBe(false);
    } finally {
      clearAllCooldowns();
    }
  });

  it('rejects a backup path outside the database directory', async () => {
    for (const backupPath of ['../escape', '/tmp/librepool-escape', '../../etc']) {
      const put = await request(app, 'PUT', '/api/backups/schedule', {
        enabled: false,
        time: '03:00',
        intervalDays: 1,
        backupPath,
      });
      expect(put.status).toBe(400);
      expect(put.body.error.message).toMatch(/database directory/);
    }
    expect(fs.existsSync(path.resolve(dataDir, '../escape'))).toBe(false);

    // A directory under the data directory is accepted.
    const ok = await request(app, 'PUT', '/api/backups/schedule', {
      enabled: false,
      time: '03:00',
      intervalDays: 1,
      backupPath: 'nightly',
    });
    expect(ok.status).toBe(200);
    expect(fs.existsSync(path.join(dataDir, 'nightly'))).toBe(true);
  });

  it('rejects a backup path that traverses a symlink out of the data directory before mutating it (#262)', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-backups-outside-'));
    const victim = path.join(outside, 'victim');
    fs.mkdirSync(victim, { mode: 0o755 });
    fs.chmodSync(victim, 0o755);
    const modeBefore = fs.statSync(victim).mode & 0o777;
    const link = path.join(dataDir, 'escape-link');
    fs.symlinkSync(victim, link);
    const dangling = path.join(dataDir, 'dangling-link');
    fs.symlinkSync(path.join(outside, 'not-created'), dangling);
    try {
      // Existing outside directory targeted directly: must not be chmodded.
      const direct = await request(app, 'PUT', '/api/backups/schedule', {
        enabled: false,
        time: '03:00',
        intervalDays: 1,
        backupPath: 'escape-link',
      });
      expect(direct.status).toBe(400);
      expect(fs.statSync(victim).mode & 0o777).toBe(modeBefore);

      // Nested path through the symlink: must not create directories outside.
      const nested = await request(app, 'PUT', '/api/backups/schedule', {
        enabled: false,
        time: '03:00',
        intervalDays: 1,
        backupPath: 'escape-link/nested',
      });
      expect(nested.status).toBe(400);
      expect(nested.body.error.message).toMatch(/database directory/);
      expect(fs.existsSync(path.join(victim, 'nested'))).toBe(false);
      expect(fs.statSync(victim).mode & 0o777).toBe(modeBefore);

      // createBackup itself must take the same path.
      expect(() => createBackup(getDb(), { tables: ['models'], backupPath: 'escape-link/nested' }))
        .toThrow(/database directory/);
      expect(fs.existsSync(path.join(victim, 'nested'))).toBe(false);
      expect(fs.statSync(victim).mode & 0o777).toBe(modeBefore);

      // A dangling symlink pointing outside must not have its target created.
      const danglingPut = await request(app, 'PUT', '/api/backups/schedule', {
        enabled: false,
        time: '03:00',
        intervalDays: 1,
        backupPath: 'dangling-link',
      });
      expect(danglingPut.status).toBe(400);
      expect(fs.existsSync(path.join(outside, 'not-created'))).toBe(false);
    } finally {
      fs.unlinkSync(link);
      fs.unlinkSync(dangling);
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('validates a dangling data-directory symlink before creating through it (#262)', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-backups-root-'));
    const missingRoot = path.join(outside, 'data-link');
    const victim = path.join(outside, 'victim');
    fs.symlinkSync(victim, missingRoot);
    const prevDbPath = process.env.LIBREPOOL_DB_PATH;
    process.env.LIBREPOOL_DB_PATH = path.join(missingRoot, 'librepool.db');
    try {
      const put = await request(app, 'PUT', '/api/backups/schedule', {
        enabled: false,
        time: '03:00',
        intervalDays: 1,
        backupPath: 'nested',
      });
      expect(put.status).toBe(400);
      expect(fs.existsSync(victim)).toBe(false);
    } finally {
      if (prevDbPath === undefined) delete process.env.LIBREPOOL_DB_PATH;
      else process.env.LIBREPOOL_DB_PATH = prevDbPath;
      fs.unlinkSync(missingRoot);
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('rejects a symlinked data directory resolving to an existing outside dir (#262)', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-backups-root2-'));
    const victim = path.join(outside, 'victim');
    fs.mkdirSync(victim, { mode: 0o755 });
    fs.chmodSync(victim, 0o755);
    const modeBefore = fs.statSync(victim).mode & 0o777;
    const linkRoot = path.join(outside, 'data-link');
    fs.symlinkSync(victim, linkRoot);
    const prevDbPath = process.env.LIBREPOOL_DB_PATH;
    process.env.LIBREPOOL_DB_PATH = path.join(linkRoot, 'librepool.db');
    try {
      for (const backupPath of ['nested', '.']) {
        const put = await request(app, 'PUT', '/api/backups/schedule', {
          enabled: false,
          time: '03:00',
          intervalDays: 1,
          backupPath,
        });
        expect(put.status).toBe(400);
        expect(put.body.error.message).toMatch(/database directory/);
      }
      expect(fs.existsSync(path.join(victim, 'nested'))).toBe(false);
      expect(fs.statSync(victim).mode & 0o777).toBe(modeBefore);
    } finally {
      if (prevDbPath === undefined) delete process.env.LIBREPOOL_DB_PATH;
      else process.env.LIBREPOOL_DB_PATH = prevDbPath;
      fs.unlinkSync(linkRoot);
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('refuses to download or restore a backup symlink escaping the data directory (#142)', async () => {
    const created = await request(app, 'POST', '/api/backups', {});
    expect(created.status).toBe(201);
    const id = created.body.backup.id as number;
    const file = dumpPath(id);

    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-backups-symlink-'));
    const outsideFile = path.join(outside, 'outside.sql');
    fs.copyFileSync(file, outsideFile);
    fs.unlinkSync(file);
    fs.symlinkSync(outsideFile, file);
    try {
      const download = await request(app, 'GET', `/api/backups/${id}/download`);
      expect(download.status).toBe(400);
      expect(download.body.error.message).toMatch(/outside the database directory/);

      const before = modelCount();
      const restored = await request(app, 'POST', `/api/backups/${id}/restore`);
      expect(restored.status).toBe(400);
      expect(restored.body.error.message).toMatch(/outside the database directory/);
      expect(modelCount()).toBe(before);
    } finally {
      fs.unlinkSync(file);
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('takes only an integer id on the download route', async () => {
    const bad = await request(app, 'GET', '/api/backups/12abc/download');
    expect(bad.status).toBe(400);
    expect(bad.body.error.message).toBe('Invalid backup ID');
  });
});
