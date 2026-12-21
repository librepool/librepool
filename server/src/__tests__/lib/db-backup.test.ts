import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { _renameRetry, _resetDbBackupStateForTesting, backupDbNow, parseHuggingFaceTarget, restoreDbBackupIfNeeded, startDbBackupPump } from '../../lib/db-backup.js';
import { aclEntries } from '../helpers/acl.js';
import { applyProxyEnabled } from '../../lib/proxy.js';

const ORIGINAL_BACKUP_PATH = process.env.LIBREPOOL_DB_BACKUP_PATH;
const ORIGINAL_BACKUP_TARGET = process.env.LIBREPOOL_DB_BACKUP_TARGET;
const ORIGINAL_BACKUP_URL = process.env.LIBREPOOL_DB_BACKUP_URL;
const ORIGINAL_BACKUP_KEY = process.env.LIBREPOOL_DB_BACKUP_KEY;
const ORIGINAL_BACKUP_TOKEN = process.env.LIBREPOOL_DB_BACKUP_TOKEN;
const ORIGINAL_ENCRYPTION_KEY = process.env.ENCRYPTION_KEY;
const ORIGINAL_BACKUP_INTERVAL_MS = process.env.LIBREPOOL_DB_BACKUP_INTERVAL_MS;

function restoreEnv() {
  if (ORIGINAL_BACKUP_PATH === undefined) delete process.env.LIBREPOOL_DB_BACKUP_PATH;
  else process.env.LIBREPOOL_DB_BACKUP_PATH = ORIGINAL_BACKUP_PATH;
  if (ORIGINAL_BACKUP_TARGET === undefined) delete process.env.LIBREPOOL_DB_BACKUP_TARGET;
  else process.env.LIBREPOOL_DB_BACKUP_TARGET = ORIGINAL_BACKUP_TARGET;
  if (ORIGINAL_BACKUP_URL === undefined) delete process.env.LIBREPOOL_DB_BACKUP_URL;
  else process.env.LIBREPOOL_DB_BACKUP_URL = ORIGINAL_BACKUP_URL;
  if (ORIGINAL_BACKUP_KEY === undefined) delete process.env.LIBREPOOL_DB_BACKUP_KEY;
  else process.env.LIBREPOOL_DB_BACKUP_KEY = ORIGINAL_BACKUP_KEY;
  if (ORIGINAL_BACKUP_TOKEN === undefined) delete process.env.LIBREPOOL_DB_BACKUP_TOKEN;
  else process.env.LIBREPOOL_DB_BACKUP_TOKEN = ORIGINAL_BACKUP_TOKEN;
  if (ORIGINAL_ENCRYPTION_KEY === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = ORIGINAL_ENCRYPTION_KEY;
  if (ORIGINAL_BACKUP_INTERVAL_MS === undefined) delete process.env.LIBREPOOL_DB_BACKUP_INTERVAL_MS;
  else process.env.LIBREPOOL_DB_BACKUP_INTERVAL_MS = ORIGINAL_BACKUP_INTERVAL_MS;
}

describe('encrypted SQLite backup', () => {
  afterEach(() => restoreEnv());

  it('backs up and restores a SQLite file from a configured path', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-db-backup-'));
    const dbPath = path.join(dir, 'librepool.db');
    const backupPath = path.join(dir, 'backup.bin');
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    process.env.LIBREPOOL_DB_BACKUP_PATH = backupPath;

    const db = new Database(dbPath);
    db.exec('CREATE TABLE items (name TEXT NOT NULL); INSERT INTO items (name) VALUES (\'survived\')');
    const backup = await backupDbNow(db, dbPath);
    db.close();

    expect(backup.ok).toBe(true);
    expect(fs.existsSync(backupPath)).toBe(true);
    expect(fs.readFileSync(backupPath).includes(Buffer.from('survived'))).toBe(false);

    fs.rmSync(dbPath);
    const restore = await restoreDbBackupIfNeeded(dbPath);
    expect(restore.restored).toBe(true);

    const restored = new Database(dbPath);
    expect((restored.prepare('SELECT name FROM items').get() as { name: string }).name).toBe('survived');
    restored.close();
  });

  it('caps LIBREPOOL_DB_BACKUP_INTERVAL_MS at the 32-bit timer ceiling and falls back to the default (#183)', () => {
    process.env.LIBREPOOL_DB_BACKUP_PATH = path.join(os.tmpdir(), 'librepool-interval-cap.bin');
    process.env.LIBREPOOL_DB_BACKUP_INTERVAL_MS = '3000000000';
    const every = vi.fn(() => () => {});
    const stop = startDbBackupPump({} as any, { every, after: vi.fn() } as any, ':memory:');
    expect(stop).toBeTypeOf('function');
    expect(every).toHaveBeenCalledWith(5 * 60 * 1000, expect.any(Function));
    stop?.();

    process.env.LIBREPOOL_DB_BACKUP_INTERVAL_MS = '2147483647';
    const everyAtCeiling = vi.fn(() => () => {});
    const stop2 = startDbBackupPump({} as any, { every: everyAtCeiling, after: vi.fn() } as any, ':memory:');
    expect(everyAtCeiling).toHaveBeenCalledWith(2_147_483_647, expect.any(Function));
    stop2?.();
  });

  it('captures committed WAL frames when another reader blocks a checkpoint (#310)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-db-backup-wal-'));
    const dbPath = path.join(dir, 'librepool.db');
    const backupPath = path.join(dir, 'backup.bin');
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    process.env.LIBREPOOL_DB_BACKUP_PATH = backupPath;

    const db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.exec("CREATE TABLE items (name TEXT NOT NULL); INSERT INTO items (name) VALUES ('old')");
    db.pragma('wal_checkpoint(TRUNCATE)');

    // Hold an older read snapshot so TRUNCATE cannot move the latest commit's
    // frame into the main database file.
    const reader = new Database(dbPath);
    reader.exec('BEGIN');
    reader.prepare('SELECT * FROM items').all();
    db.exec("INSERT INTO items (name) VALUES ('latest')");
    db.pragma('busy_timeout = 50');
    const checkpoint = db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>;
    expect(checkpoint[0]?.busy).toBe(1);

    const backup = await backupDbNow(db, dbPath);
    reader.exec('ROLLBACK');
    reader.close();
    db.close();

    expect(backup.ok).toBe(true);
    fs.rmSync(dbPath);
    expect((await restoreDbBackupIfNeeded(dbPath)).restored).toBe(true);
    const restored = new Database(dbPath);
    const names = (restored.prepare('SELECT name FROM items ORDER BY name').all() as { name: string }[]).map(r => r.name);
    restored.close();
    expect(names).toEqual(['latest', 'old']);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('skips re-uploading an unchanged database and uploads again after a change (#179)', async () => {
    _resetDbBackupStateForTesting();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-db-backup-unchanged-'));
    const dbPath = path.join(dir, 'librepool.db');
    const backupPath = path.join(dir, 'backup.bin');
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    process.env.LIBREPOOL_DB_BACKUP_PATH = backupPath;
    try {
      const db = new Database(dbPath);
      db.exec("CREATE TABLE items (name TEXT NOT NULL); INSERT INTO items (name) VALUES ('first')");

      const first = await backupDbNow(db, dbPath);
      expect(first.ok).toBe(true);
      const firstBytes = fs.readFileSync(backupPath);

      // Same database: encryption uses a fresh IV, so any real upload would
      // change the target's bytes. The skip must leave them untouched.
      const second = await backupDbNow(db, dbPath);
      expect(second).toEqual({ ok: true, target: backupPath, skipped: 'unchanged' });
      expect(fs.readFileSync(backupPath).equals(firstBytes)).toBe(true);

      db.exec("INSERT INTO items (name) VALUES ('second')");
      const third = await backupDbNow(db, dbPath);
      db.close();
      expect(third.ok).toBe(true);
      expect(third.skipped).toBeUndefined();
      expect(fs.readFileSync(backupPath).equals(firstBytes)).toBe(false);

      fs.rmSync(dbPath);
      expect((await restoreDbBackupIfNeeded(dbPath)).restored).toBe(true);
      const restored = new Database(dbPath);
      const names = (restored.prepare('SELECT name FROM items ORDER BY name').all() as { name: string }[]).map(r => r.name);
      restored.close();
      expect(names).toEqual(['first', 'second']);
    } finally {
      _resetDbBackupStateForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never overwrites a backup that appears after a boot that found none', async () => {
    // The NAS holding the backup is mounted after the server starts: at boot
    // the path is missing, so the server starts on an empty database. When the
    // real backup shows up, the pump must not replace it with that empty one.
    _resetDbBackupStateForTesting();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeapi-db-backup-late-'));
    const dbPath = path.join(dir, 'freeapi.db');
    const backupPath = path.join(dir, 'nas', 'backup.bin');
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    process.env.LIBREPOOL_DB_BACKUP_PATH = backupPath;
    try {
      expect((await restoreDbBackupIfNeeded(dbPath)).skipped).toBe('no backup found');

      const fresh = new Database(dbPath);
      fresh.exec('CREATE TABLE items (name TEXT NOT NULL)');
      // Its own uploads keep working while the target holds only its own blob.
      expect((await backupDbNow(fresh, dbPath)).ok).toBe(true);
      expect((await backupDbNow(fresh, dbPath)).ok).toBe(true);

      // The real backup arrives (the mount covers the path).
      const realBlob = Buffer.from(fs.readFileSync(backupPath)).fill(7, 20);
      fs.writeFileSync(backupPath, realBlob);
      const tick = await backupDbNow(fresh, dbPath);
      fresh.close();

      expect(tick.ok).toBe(false);
      expect(fs.readFileSync(backupPath).equals(realBlob)).toBe(true);
    } finally {
      _resetDbBackupStateForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('backup HTTP transport proxy routing (#253)', () => {
  afterEach(() => restoreEnv());

  it('uploads and restores through proxyFetch instead of a direct socket when backup requires a proxy', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-db-backup-proxy-'));
    const dbPath = path.join(dir, 'librepool.db');
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    process.env.LIBREPOOL_DB_BACKUP_TARGET = 'https://backup.test/backup.bin';
    const fetchMock = vi.fn(async () => new Response('not found', { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);
    applyProxyEnabled(false);
    process.env.PROXY_REQUIRED_PLATFORMS = 'backup';
    const db = new Database(dbPath);
    db.exec('CREATE TABLE items (name TEXT NOT NULL)');
    try {
      await expect(backupDbNow(db, dbPath)).rejects.toMatchObject({
        code: 'PROXY_REQUIRED_UNAVAILABLE',
        message: expect.stringContaining('Outbound proxy required for backup'),
      });
      const missingDb = path.join(dir, 'restore.db');
      await expect(restoreDbBackupIfNeeded(missingDb)).rejects.toMatchObject({
        code: 'PROXY_REQUIRED_UNAVAILABLE',
        message: expect.stringContaining('Outbound proxy required for backup'),
      });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      db.close();
      delete process.env.PROXY_REQUIRED_PLATFORMS;
      applyProxyEnabled(true);
      vi.unstubAllGlobals();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('backup file permissions', () => {
  // The blob is AES-256-GCM encrypted and the restored file is a plain SQLite
  // database, but both live on a host that also holds the key — usually in a
  // .env in the same tree — so neither may be left world-readable.
  //
  // As elsewhere, each platform asserts what it can actually enforce: Node
  // synthesizes a 0o666 mode on Windows regardless of the ACL, so a POSIX-mode
  // assertion there would pass or fail for reasons unrelated to the guarantee.
  const isWindows = process.platform === 'win32';
  const itPosix = it.skipIf(isWindows);
  const itWindows = it.skipIf(!isWindows);

  afterEach(() => restoreEnv());

  async function backupInto(dir: string): Promise<string> {
    const dbPath = path.join(dir, 'librepool.db');
    const backupPath = path.join(dir, 'backup.bin');
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    process.env.LIBREPOOL_DB_BACKUP_PATH = backupPath;

    const db = new Database(dbPath);
    db.exec('CREATE TABLE items (name TEXT NOT NULL)');
    await backupDbNow(db, dbPath);
    db.close();
    return backupPath;
  }

  itPosix('writes the backup blob owner-only', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-backup-perms-'));
    const backupPath = await backupInto(dir);

    expect(fs.statSync(backupPath).mode & 0o077).toBe(0);
  });

  itPosix('tightens a backup target that already existed', async () => {
    // writeFileSync's mode argument only applies when the file is created, so
    // every backup after the first overwrites a file that keeps whatever mode
    // it already had. Without the explicit restrict call this is the case that
    // stays group-readable forever.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-backup-perms-'));
    const backupPath = path.join(dir, 'backup.bin');
    fs.writeFileSync(backupPath, 'stale');
    // chmod rather than a creation mode: the mode argument is filtered through
    // the runner's umask, so a strict umask would leave this pre-condition
    // asserting the very thing it means to rule out.
    fs.chmodSync(backupPath, 0o644);
    expect(fs.statSync(backupPath).mode & 0o077).not.toBe(0);

    await backupInto(dir);

    expect(fs.statSync(backupPath).mode & 0o077).toBe(0);
  });

  itPosix('writes the restored database owner-only', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-backup-perms-'));
    const dbPath = path.join(dir, 'librepool.db');
    await backupInto(dir);
    fs.rmSync(dbPath);

    // The restore lands before connectDb runs, and sometimes in a different
    // process entirely; the decrypted database must not be readable in between.
    expect((await restoreDbBackupIfNeeded(dbPath)).restored).toBe(true);
    expect(fs.statSync(dbPath).mode & 0o077).toBe(0);
  });

  itWindows('replaces the inherited ACL on the backup blob', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-backup-perms-'));
    const backupPath = await backupInto(dir);

    const entries = aclEntries(backupPath);
    expect(entries.filter(e => e.includes('(I)'))).toEqual([]);
    expect(entries).toHaveLength(3);
  });
});

describe('atomic database restore (#587)', () => {
  const isWindows = process.platform === 'win32';
  const itPosix = it.skipIf(isWindows);

  afterEach(() => {
    vi.restoreAllMocks();
    restoreEnv();
  });

  async function backupForRestore(dir: string): Promise<string> {
    const dbPath = path.join(dir, 'librepool.db');
    const backupPath = path.join(dir, 'backup.bin');
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    process.env.LIBREPOOL_DB_BACKUP_PATH = backupPath;
    const db = new Database(dbPath);
    db.exec("CREATE TABLE items (name TEXT NOT NULL); INSERT INTO items (name) VALUES ('survived')");
    expect((await backupDbNow(db, dbPath)).ok).toBe(true);
    db.close();
    fs.rmSync(dbPath);
    return dbPath;
  }

  const leftovers = (dir: string) => fs.readdirSync(dir).filter(name => name.includes('.tmp') || name.endsWith('.restoring'));

  itPosix('restores through a unique owner-only temp file that is fsynced before the rename (#587)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-restore-atomic-'));
    try {
      const dbPath = await backupForRestore(dir);
      const open = vi.spyOn(fs, 'openSync');
      const fsync = vi.spyOn(fs, 'fsyncSync');
      const realRename = fs.renameSync;
      const rename = vi.spyOn(fs, 'renameSync');
      let tmpModeBeforeRename = -1;

      rename.mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
        tmpModeBeforeRename = fs.statSync(from).mode;
        realRename(from, to);
      }) as typeof fs.renameSync);

      expect((await restoreDbBackupIfNeeded(dbPath)).restored).toBe(true);

      expect(rename).toHaveBeenCalledTimes(1);
      const [from, to] = rename.mock.calls[0] as [string, string];
      expect(to).toBe(dbPath);
      expect(from).not.toBe(`${dbPath}.restoring`);
      expect(path.dirname(from)).toBe(path.dirname(dbPath));
      expect(tmpModeBeforeRename & 0o077).toBe(0);
      const tempOpen = open.mock.calls.findIndex(call => call[0] === from);
      expect(tempOpen).toBeGreaterThanOrEqual(0);
      expect(open.mock.calls[tempOpen]?.[1]).toBe('wx');
      expect(open.mock.calls[tempOpen]?.[2]).toBe(0o600);
      expect(fsync.mock.invocationCallOrder[0]).toBeLessThan(rename.mock.invocationCallOrder[0]);
      expect(fs.statSync(dbPath).mode & 0o077).toBe(0);
      expect(leftovers(dir)).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  itPosix('fsyncs the parent directory after renaming the restored database (#587)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-restore-dirfsync-'));
    try {
      const dbPath = await backupForRestore(dir);
      const open = vi.spyOn(fs, 'openSync');
      const fsync = vi.spyOn(fs, 'fsyncSync');
      const rename = vi.spyOn(fs, 'renameSync');

      expect((await restoreDbBackupIfNeeded(dbPath)).restored).toBe(true);

      const dirOpenIndex = open.mock.calls.findIndex(call => call[0] === dir && call[1] === 'r');
      expect(dirOpenIndex).toBeGreaterThanOrEqual(0);
      const dirFd = open.mock.results[dirOpenIndex]?.value as number;
      expect(fsync.mock.calls.some(call => call[0] === dirFd)).toBe(true);
      const dirFsyncOrder = Math.max(...fsync.mock.invocationCallOrder.filter((_, i) => fsync.mock.calls[i]?.[0] === dirFd));
      expect(dirFsyncOrder).toBeGreaterThan(rename.mock.invocationCallOrder[0]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('removes the temp file and leaves no database behind when the restore rename fails (#587)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-restore-cleanup-'));
    try {
      const dbPath = await backupForRestore(dir);
      vi.spyOn(fs, 'renameSync').mockImplementation((() => {
        throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
      }) as typeof fs.renameSync);

      await expect(restoreDbBackupIfNeeded(dbPath)).rejects.toThrow(/EXDEV/);
      expect(fs.existsSync(dbPath)).toBe(false);
      expect(leftovers(dir)).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  itPosix('does not reuse a stale .restoring file with wider permissions (#587)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-restore-stale-'));
    try {
      const dbPath = await backupForRestore(dir);
      const stale = `${dbPath}.restoring`;
      fs.writeFileSync(stale, 'stale');
      fs.chmodSync(stale, 0o644);

      expect((await restoreDbBackupIfNeeded(dbPath)).restored).toBe(true);
      expect(fs.statSync(dbPath).mode & 0o077).toBe(0);
      // The stale fixed-name file is not written through or moved into place.
      expect(fs.existsSync(stale)).toBe(true);
      expect(fs.readFileSync(stale, 'utf8')).toBe('stale');
      const restored = new Database(dbPath);
      expect((restored.prepare('SELECT name FROM items').get() as { name: string }).name).toBe('survived');
      restored.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('parseHuggingFaceTarget', () => {
  it('maps a dataset download URL onto the commit API', () => {
    expect(parseHuggingFaceTarget('https://huggingface.co/datasets/acme/state/resolve/main/backups/librepool.db.enc')).toEqual({
      commitUrl: 'https://huggingface.co/api/datasets/acme/state/commit/main',
      filePath: 'backups/librepool.db.enc',
    });
  });

  it('treats the prefix-less repo path as a model repo', () => {
    expect(parseHuggingFaceTarget('https://huggingface.co/acme/state/resolve/main/librepool.db.enc')).toEqual({
      commitUrl: 'https://huggingface.co/api/models/acme/state/commit/main',
      filePath: 'librepool.db.enc',
    });
  });

  it('maps a space download URL', () => {
    expect(parseHuggingFaceTarget('https://huggingface.co/spaces/acme/app/resolve/main/data/librepool.db.enc')?.commitUrl)
      .toBe('https://huggingface.co/api/spaces/acme/app/commit/main');
  });

  it('keeps malformed percent escapes in the path literal instead of throwing (#185)', () => {
    expect(parseHuggingFaceTarget('https://huggingface.co/datasets/acme/state/resolve/main/100%.db')?.filePath).toBe('100%.db');
    expect(parseHuggingFaceTarget('https://huggingface.co/datasets/acme/state/resolve/main/my%20backup.db')?.filePath).toBe('my backup.db');
  });

  it('leaves every other target alone', () => {
    expect(parseHuggingFaceTarget('https://example.com/acme/state/resolve/main/librepool.db.enc')).toBeNull();
    // A HF URL that is not a /resolve/ download has no commit route to derive.
    expect(parseHuggingFaceTarget('https://huggingface.co/acme/state')).toBeNull();
    expect(parseHuggingFaceTarget('/var/backups/librepool.db.enc')).toBeNull();
  });
});

describe('Hugging Face backup target', () => {
  // The /resolve/ URL a HF repo serves downloads from is read-only: the PUT this
  // used to send was answered 404 and the blob never landed, so an ephemeral
  // host restored nothing on its next cold start. Uploads go through the commit
  // API, and the blob travels as base64 text because repos on Xet storage reject
  // binary pushed through that route.
  const TARGET = 'https://huggingface.co/datasets/acme/state/resolve/main/backups/librepool.db.enc';

  afterEach(() => {
    vi.unstubAllGlobals();
    restoreEnv();
  });

  function seedDb(dir: string): string {
    const dbPath = path.join(dir, 'librepool.db');
    const db = new Database(dbPath);
    db.exec('CREATE TABLE items (name TEXT NOT NULL); INSERT INTO items (name) VALUES (\'survived\')');
    db.close();
    return dbPath;
  }

  it('uploads through the commit API as base64 and restores it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-hf-backup-'));
    const dbPath = seedDb(dir);
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    process.env.LIBREPOOL_DB_BACKUP_TARGET = TARGET;
    process.env.LIBREPOOL_DB_BACKUP_TOKEN = 'hf_token';

    let stored = '';
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      if (init.method === 'POST') {
        stored = String(init.body);
        return new Response('{}', { status: 200 });
      }
      return new Response(stored, { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const db = new Database(dbPath);
    expect((await backupDbNow(db, dbPath)).ok).toBe(true);
    db.close();

    const [uploadUrl, uploadInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(uploadUrl).toBe('https://huggingface.co/api/datasets/acme/state/commit/main');
    expect(uploadInit.method).toBe('POST');
    expect((uploadInit.headers as Record<string, string>)['Content-Type']).toBe('application/x-ndjson');
    expect((uploadInit.headers as Record<string, string>).Authorization).toBe('Bearer hf_token');

    const [header, file] = String(uploadInit.body).split('\n').map(line => JSON.parse(line));
    expect(header).toEqual({ key: 'header', value: { summary: 'chore: update backups/librepool.db.enc' } });
    expect(file.key).toBe('file');
    expect(file.value.path).toBe('backups/librepool.db.enc');
    // Base64 text, not bytes — 'base64' here would make HF write the binary back.
    expect(file.value.encoding).toBe('utf-8');
    expect(file.value.content).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    expect(file.value.content).not.toContain('survived');

    // What HF serves back from /resolve/ is that base64 text; the restore has to
    // decode it before it is a database again.
    stored = file.value.content;
    fs.rmSync(dbPath);
    expect((await restoreDbBackupIfNeeded(dbPath)).restored).toBe(true);

    const restored = new Database(dbPath);
    expect((restored.prepare('SELECT name FROM items').get() as { name: string }).name).toBe('survived');
    restored.close();
  });

  it('still restores a blob that was stored raw', async () => {
    // Anything a previous build managed to land is raw ciphertext. Sniffing the
    // magic header keeps that path recoverable instead of base64-decoding it
    // into garbage.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-hf-legacy-'));
    const dbPath = seedDb(dir);
    const blobPath = path.join(dir, 'backup.bin');
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    process.env.LIBREPOOL_DB_BACKUP_PATH = blobPath;

    const db = new Database(dbPath);
    await backupDbNow(db, dbPath);
    db.close();
    const raw = fs.readFileSync(blobPath);

    delete process.env.LIBREPOOL_DB_BACKUP_PATH;
    process.env.LIBREPOOL_DB_BACKUP_TARGET = TARGET;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(raw, { status: 200 })));

    fs.rmSync(dbPath);
    expect((await restoreDbBackupIfNeeded(dbPath)).restored).toBe(true);
    const restored = new Database(dbPath);
    expect((restored.prepare('SELECT name FROM items').get() as { name: string }).name).toBe('survived');
    restored.close();
  });

  it('refuses to upload without a token rather than 401ing on a schedule', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-hf-token-'));
    const dbPath = seedDb(dir);
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    process.env.LIBREPOOL_DB_BACKUP_TARGET = TARGET;
    delete process.env.LIBREPOOL_DB_BACKUP_TOKEN;

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const db = new Database(dbPath);
    await expect(backupDbNow(db, dbPath)).rejects.toThrow(/LIBREPOOL_DB_BACKUP_TOKEN is required/);
    db.close();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('surfaces a rejected commit', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-hf-error-'));
    const dbPath = seedDb(dir);
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    process.env.LIBREPOOL_DB_BACKUP_TARGET = TARGET;
    process.env.LIBREPOOL_DB_BACKUP_TOKEN = 'hf_token';
    vi.stubGlobal('fetch', vi.fn(async () => new Response('repo not found', { status: 404 })));

    const db = new Database(dbPath);
    await expect(backupDbNow(db, dbPath)).rejects.toThrow(/HF commit HTTP 404 — repo not found/);
    db.close();
  });

  it('leaves a plain HTTP target on the PUT path', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-http-backup-'));
    const dbPath = seedDb(dir);
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    process.env.LIBREPOOL_DB_BACKUP_TARGET = 'https://storage.example.com/librepool.db.enc';
    process.env.LIBREPOOL_DB_BACKUP_TOKEN = 'plain_token';

    const fetchMock = vi.fn(async () => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const db = new Database(dbPath);
    expect((await backupDbNow(db, dbPath)).ok).toBe(true);
    db.close();

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://storage.example.com/librepool.db.enc');
    expect(init.method).toBe('PUT');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/octet-stream');
    expect(Buffer.isBuffer(init.body)).toBe(true);
  });
});

describe('atomic backup file write (#2239)', () => {
  afterEach(() => {
    restoreEnv();
    vi.restoreAllMocks();
  });

  function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeapi-backup-atomic-'));
    const dbPath = path.join(dir, 'freeapi.db');
    const backupPath = path.join(dir, 'backup.bin');
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    process.env.LIBREPOOL_DB_BACKUP_PATH = backupPath;
    const db = new Database(dbPath);
    db.exec("CREATE TABLE items (name TEXT NOT NULL); INSERT INTO items (name) VALUES ('first')");
    return { dir, dbPath, backupPath, db };
  }

  const leftovers = (dir: string) => fs.readdirSync(dir).filter(name => name.includes('.tmp'));

  it('keeps the previous backup whole when the disk fills mid-write', async () => {
    const { dir, dbPath, backupPath, db } = setup();
    try {
      expect((await backupDbNow(db, dbPath)).ok).toBe(true);
      const good = fs.readFileSync(backupPath);
      db.exec("INSERT INTO items (name) VALUES ('second')");

      // Half the bytes land, then ENOSPC: on main this left a truncated blob
      // as the only copy.
      const realWrite = fs.writeSync;
      vi.spyOn(fs, 'writeSync').mockImplementationOnce(((fd: number, buf: Buffer, offset: number, length: number) => {
        realWrite(fd, buf, offset, Math.floor(length / 2));
        throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
      }) as typeof fs.writeSync);

      await expect(backupDbNow(db, dbPath)).rejects.toThrow(/ENOSPC/);
      expect(fs.readFileSync(backupPath).equals(good)).toBe(true);
      expect(leftovers(dir)).toEqual([]);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes the data to a temp file beside the target, fsyncs it, then renames it into place', async () => {
    const { dir, dbPath, backupPath, db } = setup();
    try {
      const fsync = vi.spyOn(fs, 'fsyncSync');
      const rename = vi.spyOn(fs, 'renameSync');
      expect((await backupDbNow(db, dbPath)).ok).toBe(true);

      expect(rename).toHaveBeenCalledTimes(1);
      const [from, to] = rename.mock.calls[0] as [string, string];
      expect(to).toBe(backupPath);
      expect(path.dirname(String(from))).toBe(path.dirname(path.resolve(backupPath)));
      expect(fsync.mock.invocationCallOrder[0]).toBeLessThan(rename.mock.invocationCallOrder[0]);
      expect(leftovers(dir)).toEqual([]);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retries a rename that a short-lived lock refuses (Windows antivirus)', async () => {
    const { dir, dbPath, backupPath, db } = setup();
    try {
      vi.spyOn(_renameRetry, 'delay').mockResolvedValue();
      const realRename = fs.renameSync;
      let refusals = 0;
      vi.spyOn(fs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
        if (refusals < 2) {
          refusals++;
          throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
        }
        realRename(from, to);
      }) as typeof fs.renameSync);

      expect((await backupDbNow(db, dbPath)).ok).toBe(true);
      expect(refusals).toBe(2);
      expect(fs.existsSync(backupPath)).toBe(true);
      expect(leftovers(dir)).toEqual([]);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gives up on a lock that does not clear, keeps the old backup and removes the temp file', async () => {
    const { dir, dbPath, backupPath, db } = setup();
    try {
      expect((await backupDbNow(db, dbPath)).ok).toBe(true);
      const good = fs.readFileSync(backupPath);
      db.exec("INSERT INTO items (name) VALUES ('second')");
      vi.spyOn(_renameRetry, 'delay').mockResolvedValue();
      const rename = vi.spyOn(fs, 'renameSync').mockImplementation((() => {
        throw Object.assign(new Error('EBUSY: resource busy or locked, rename'), { code: 'EBUSY' });
      }) as typeof fs.renameSync);

      await expect(backupDbNow(db, dbPath)).rejects.toThrow(/EBUSY/);
      expect(rename).toHaveBeenCalledTimes(5);
      expect(fs.readFileSync(backupPath).equals(good)).toBe(true);
      expect(leftovers(dir)).toEqual([]);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not retry a rename error that is not a lock', async () => {
    const { dir, dbPath, db } = setup();
    try {
      const rename = vi.spyOn(fs, 'renameSync').mockImplementation((() => {
        throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
      }) as typeof fs.renameSync);
      await expect(backupDbNow(db, dbPath)).rejects.toThrow(/EXDEV/);
      expect(rename).toHaveBeenCalledTimes(1);
      expect(leftovers(dir)).toEqual([]);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a truncated backup stops the restore with an error instead of starting on an empty database', async () => {
    // Documents the boot policy the reporter asked about: when the local
    // database is missing and the backup cannot be decrypted, restore throws
    // (index.ts then exits) rather than silently starting empty.
    const { dir, dbPath, backupPath, db } = setup();
    try {
      expect((await backupDbNow(db, dbPath)).ok).toBe(true);
      db.close();
      const blob = fs.readFileSync(backupPath);
      fs.writeFileSync(backupPath, blob.subarray(0, Math.floor(blob.length / 2)));
      fs.rmSync(dbPath);

      await expect(restoreDbBackupIfNeeded(dbPath)).rejects.toThrow(/could not restore SQLite backup/);
      expect(fs.existsSync(dbPath)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
