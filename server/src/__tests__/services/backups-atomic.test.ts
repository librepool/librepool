import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDb, getDb } from '../../db/index.js';
import { createBackup } from '../../services/backups.js';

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
    const realWrite = fs.writeFileSync.bind(fs);
    vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(((file: fs.PathLike, data: string | Uint8Array, options?: fs.WriteFileOptions) => {
      realWrite(file, typeof data === 'string' ? data.slice(0, 40) : data, options);
      throw new Error('ENOSPC: no space left on device');
    }) as typeof fs.writeFileSync);

    expect(() => createBackup(getDb(), { tables: ['models'], backupPath: '' })).toThrow(/ENOSPC/);
    expect(fs.readdirSync(backupDir)).toEqual([]);
    expect(backupCount()).toBe(0);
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
