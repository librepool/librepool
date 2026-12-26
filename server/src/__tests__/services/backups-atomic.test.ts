import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDb, getDb } from '../../db/index.js';
import { createBackup, restoreBackup } from '../../services/backups.js';

function backupCount(): number {
  return (getDb().prepare('SELECT COUNT(*) AS n FROM backups').get() as { n: number }).n;
}

describe('atomic backup dumps (#256)', () => {
  let dataDir = '';
  let backupDir = '';

  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-backup-atomic-'));
    process.env.LIBREPOOL_DB_PATH = path.join(dataDir, 'librepool.db');
    initDb(':memory:');
    backupDir = path.join(dataDir, 'backups');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.LIBREPOOL_DB_PATH;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('writes a sibling temp file, renames it into place, and keeps the dump 0600', () => {
    const rename = vi.spyOn(fs, 'renameSync');
    const created = createBackup(getDb(), { tables: ['models'], backupPath: '' });

    expect(rename).toHaveBeenCalledTimes(1);
    const [from, to] = rename.mock.calls[0] as [fs.PathLike, fs.PathLike];
    expect(String(to)).toBe(path.join(backupDir, created.filename));
    expect(path.dirname(String(from))).toBe(backupDir);
    expect(String(from)).not.toBe(String(to));
    expect(fs.readdirSync(backupDir)).toEqual([created.filename]);
    expect(backupCount()).toBe(1);
    if (process.platform !== 'win32') {
      expect(fs.statSync(String(to)).mode & 0o777).toBe(0o600);
    }
  });

  it('removes the temp file and leaves no .sql dump when the write is interrupted', () => {
    const realWriteSync = fs.writeSync.bind(fs);
    let calls = 0;
    vi.spyOn(fs, 'writeSync').mockImplementation(((fd: number, buffer: NodeJS.ArrayBufferView | string) => {
      calls += 1;
      if (calls === 1) {
        const buf = typeof buffer === 'string' ? Buffer.from(buffer, 'utf8') : buffer;
        const partial = Math.min(24, buf.byteLength);
        return partial > 0 ? realWriteSync(fd, buf, 0, partial) : 0;
      }
      throw new Error('ENOSPC: no space left on device');
    }) as typeof fs.writeSync);

    expect(() => createBackup(getDb(), { tables: ['models'], backupPath: '' })).toThrow(/ENOSPC/);
    expect(fs.readdirSync(backupDir)).toEqual([]);
    expect(backupCount()).toBe(0);
  });

  it('loops over short writes so the whole dump reaches disk', () => {
    const realWriteSync = fs.writeSync.bind(fs);
    vi.spyOn(fs, 'writeSync').mockImplementation(((fd: number, buffer: NodeJS.ArrayBufferView | string, offset?: number | null) => {
      const buf = typeof buffer === 'string' ? Buffer.from(buffer, 'utf8') : buffer;
      const start = typeof offset === 'number' ? offset : 0;
      const remaining = buf.byteLength - start;
      if (remaining <= 0) return 0;
      return realWriteSync(fd, buf, start, Math.min(7, remaining));
    }) as typeof fs.writeSync);

    const db = getDb();
    db.exec('CREATE TABLE short_write_test (id INTEGER PRIMARY KEY, payload TEXT)');
    db.transaction(() => {
      for (let i = 0; i < 25; i++) {
        db.prepare('INSERT INTO short_write_test (id, payload) VALUES (?, ?)').run(i, `row-${i}-${'x'.repeat(50)}`);
      }
    })();
    const created = createBackup(db, { tables: ['short_write_test'], backupPath: '' });
    expect(created.filesize).toBeGreaterThan(1000);

    db.exec('DELETE FROM short_write_test');
    restoreBackup(db, created.id);
    expect((db.prepare('SELECT COUNT(*) AS n FROM short_write_test').get() as { n: number }).n).toBe(25);
    expect(db.prepare('SELECT payload FROM short_write_test WHERE id = 24').get())
      .toEqual({ payload: `row-24-${'x'.repeat(50)}` });
  });

  it('streams tables larger than one INSERT statement and restores every row', () => {
    const db = getDb();
    db.exec('CREATE TABLE streaming_dump_test (id INTEGER PRIMARY KEY, payload TEXT)');
    const expected: Array<{ id: number; payload: string }> = [];
    db.transaction(() => {
      for (let i = 0; i < 450; i++) {
        const payload = `row-${i}-${'y'.repeat(40)}`;
        expected.push({ id: i, payload });
        db.prepare('INSERT INTO streaming_dump_test (id, payload) VALUES (?, ?)').run(i, payload);
      }
    })();

    const created = createBackup(db, { tables: ['streaming_dump_test'], backupPath: '' });
    const row = db.prepare('SELECT filepath FROM backups WHERE id = ?').get(created.id) as { filepath: string };
    const sql = fs.readFileSync(row.filepath, 'utf8');
    // 450 rows -> 200 + 200 + 50 in three INSERT statements, not one giant one.
    expect(sql.match(/INSERT INTO "streaming_dump_test"/g)).toHaveLength(3);

    db.exec('DELETE FROM streaming_dump_test');
    restoreBackup(db, created.id);
    expect(db.prepare('SELECT id, payload FROM streaming_dump_test ORDER BY id').all()).toEqual(expected);
  });

  it('keeps no orphan .sql file when the rename fails after the dump was written', () => {
    vi.spyOn(fs, 'renameSync').mockImplementation((() => {
      throw new Error('injected rename failure');
    }) as typeof fs.renameSync);

    expect(() => createBackup(getDb(), { tables: ['models'], backupPath: '' })).toThrow(/injected rename failure/);
    expect(fs.readdirSync(backupDir)).toEqual([]);
    expect(backupCount()).toBe(0);
  });

  it('removes the renamed dump when recording the backups row fails', () => {
    const db = getDb();
    db.exec("CREATE TRIGGER fail_backup_insert BEFORE INSERT ON backups BEGIN SELECT RAISE(ABORT, 'injected insert failure'); END;");
    try {
      expect(() => createBackup(db, { tables: ['models'], backupPath: '' })).toThrow(/injected insert failure/);
      expect(fs.readdirSync(backupDir)).toEqual([]);
      expect(backupCount()).toBe(0);
    } finally {
      db.exec('DROP TRIGGER IF EXISTS fail_backup_insert');
    }
  });
});
