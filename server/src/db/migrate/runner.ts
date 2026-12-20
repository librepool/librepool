import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

import type { Db } from '../types.js';
import { DEFAULT_MIGRATIONS, type MigrationModule } from './defaults.js';

export type MigrationDirection = 'up' | 'down';
export type MigrationState = 'applied' | 'pending';

export interface MigrationRunnerOptions {
  migrationsDir?: string;
  migrationFileExtension?: '.ts' | '.js';
}

export interface MigrationStatus {
  filename: string;
  status: MigrationState;
  appliedAt: string | null;
}

interface AppliedMigrationRow {
  filename: string;
  applied_at: string;
}

interface MigrationRecord {
  filename: string;
  module?: MigrationModule;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MIGRATIONS_DIR = path.resolve(__dirname, '../migrations');

const CREATE_MIGRATIONS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS migrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    filename TEXT NOT NULL UNIQUE,
    applied_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`;

export async function runMigrations(
  db: Db,
  direction: MigrationDirection = 'up',
  options: MigrationRunnerOptions = {},
): Promise<void> {
  initializeMigrationTracking(db);
  const records = getMigrationRecords(options);

  if (direction === 'up') {
    verifyAppliedMigrationChecksums(db, options);
    await runPendingMigrations(db, records, options);
    backfillMigrationChecksums(db, options);
    return;
  }

  if (direction === 'down') {
    verifyAppliedMigrationChecksums(db, options);
    await runLatestDownMigration(db, records, options);
    return;
  }

  throw new Error(`Unknown migration direction: ${direction}`);
}

export function runMigrationsSync(
  db: Db,
  direction: MigrationDirection = 'up',
): void {
  initializeMigrationTracking(db);
  const records = getDefaultMigrationRecords();
  const options: MigrationRunnerOptions = {};

  if (direction === 'up') {
    verifyAppliedMigrationChecksums(db, options);
    runPendingMigrationsSync(db, records);
    backfillMigrationChecksums(db, options);
    return;
  }

  if (direction === 'down') {
    verifyAppliedMigrationChecksums(db, options);
    runLatestDownMigrationSync(db, records);
    return;
  }

  throw new Error(`Unknown migration direction: ${direction}`);
}

export function getMigrationStatuses(
  db: Db,
  options: MigrationRunnerOptions = {},
): MigrationStatus[] {
  initializeMigrationTracking(db);

  const applied = getAppliedMigrations(db);
  return getMigrationRecords(options).map(record => ({
    filename: record.filename,
    status: applied.has(record.filename) ? 'applied' : 'pending',
    appliedAt: applied.get(record.filename) ?? null,
  }));
}

function initializeMigrationTracking(db: Db): void {
  ensureMigrationsTable(db);
}

function ensureMigrationsTable(db: Db): void {
  db.exec(CREATE_MIGRATIONS_TABLE_SQL);
}

async function runPendingMigrations(
  db: Db,
  records: readonly MigrationRecord[],
  options: MigrationRunnerOptions,
): Promise<void> {
  const applied = getAppliedMigrations(db);

  for (const record of records) {
    if (applied.has(record.filename)) continue;

    const migration = await loadMigrationModule(record, options);
    const applyMigration = db.transaction(() => {
      migration.up(db);
      recordAppliedMigration(db, record.filename, options);
    });

    applyMigration();
    applied.set(record.filename, new Date().toISOString());
  }
}

async function runLatestDownMigration(
  db: Db,
  records: readonly MigrationRecord[],
  options: MigrationRunnerOptions,
): Promise<void> {
  const row = db.prepare(`
    SELECT filename
      FROM migrations
     ORDER BY id DESC
     LIMIT 1
  `).get() as { filename: string } | undefined;

  if (!row) return;

  const record = records.find(record => record.filename === row.filename);
  if (!record) throw new Error(`Migration file not found: ${row.filename}`);

  const migration = await loadMigrationModule(record, options);
  const revertMigration = db.transaction(() => {
    migration.down(db);
    db.prepare('DELETE FROM migrations WHERE filename = ?').run(row.filename);
  });

  revertMigration();
}

function runPendingMigrationsSync(
  db: Db,
  records: readonly MigrationRecord[],
): void {
  const applied = getAppliedMigrations(db);

  for (const record of records) {
    if (applied.has(record.filename)) continue;
    if (!record.module) throw new Error(`Migration ${record.filename} cannot run synchronously`);

    const applyMigration = db.transaction(() => {
      record.module!.up(db);
      recordAppliedMigration(db, record.filename, {});
    });

    applyMigration();
    applied.set(record.filename, new Date().toISOString());
  }
}

function runLatestDownMigrationSync(
  db: Db,
  records: readonly MigrationRecord[],
): void {
  const row = db.prepare(`
    SELECT filename
      FROM migrations
     ORDER BY id DESC
     LIMIT 1
  `).get() as { filename: string } | undefined;

  if (!row) return;

  const record = records.find(record => record.filename === row.filename);
  if (!record?.module) throw new Error(`Migration ${row.filename} cannot run synchronously`);

  const revertMigration = db.transaction(() => {
    record.module!.down(db);
    db.prepare('DELETE FROM migrations WHERE filename = ?').run(row.filename);
  });

  revertMigration();
}

function getAppliedMigrations(db: Db): Map<string, string> {
  const rows = db.prepare(`
    SELECT filename, applied_at
      FROM migrations
     ORDER BY filename ASC
  `).all() as AppliedMigrationRow[];

  return new Map(rows.map(row => [row.filename, row.applied_at]));
}

function recordAppliedMigration(
  db: Db,
  filename: string,
  options: MigrationRunnerOptions,
): void {
  if (hasChecksumColumn(db)) {
    const checksum = getMigrationFileChecksum(filename, options);
    db.prepare('INSERT INTO migrations (filename, checksum) VALUES (?, ?)').run(filename, checksum);
    return;
  }

  db.prepare('INSERT INTO migrations (filename) VALUES (?)').run(filename);
}

function verifyAppliedMigrationChecksums(
  db: Db,
  options: MigrationRunnerOptions,
): void {
  if (!hasChecksumColumn(db)) return;

  const rows = db.prepare(`
    SELECT filename, checksum
      FROM migrations
     WHERE checksum IS NOT NULL
     ORDER BY filename ASC
  `).all() as { filename: string; checksum: string }[];

  for (const row of rows) {
    const checksum = getMigrationFileChecksum(row.filename, options);
    if (checksum === null) continue;
    if (checksum !== row.checksum) {
      throw new Error(`migration ${row.filename} was edited after being applied to this database`);
    }
  }
}

function backfillMigrationChecksums(
  db: Db,
  options: MigrationRunnerOptions,
): void {
  if (!hasChecksumColumn(db)) return;

  const rows = db.prepare(`
    SELECT filename
      FROM migrations
     WHERE checksum IS NULL
     ORDER BY filename ASC
  `).all() as { filename: string }[];
  if (rows.length === 0) return;

  const update = db.prepare('UPDATE migrations SET checksum = ? WHERE filename = ? AND checksum IS NULL');
  const backfill = db.transaction(() => {
    for (const row of rows) {
      const checksum = getMigrationFileChecksum(row.filename, options);
      if (checksum !== null) update.run(checksum, row.filename);
    }
  });
  backfill();
}

function hasChecksumColumn(db: Db): boolean {
  const columns = db.prepare('PRAGMA table_info(migrations)').all() as { name: string }[];
  return columns.some(column => column.name === 'checksum');
}

function getMigrationFileChecksum(
  filename: string,
  options: MigrationRunnerOptions,
): string | null {
  const migrationPath = resolveMigrationFilePath(filename, options);
  if (!migrationPath) return null;

  try {
    return createHash('sha256').update(fs.readFileSync(migrationPath)).digest('hex');
  } catch {
    return null;
  }
}

function resolveMigrationFilePath(
  filename: string,
  options: MigrationRunnerOptions,
): string | null {
  // Hash only the exact registered source file. Compiled builds load the
  // imported module without the .ts source on disk; falling back to a
  // generated .js sibling would hash build output instead, which differs from
  // source-run checksums and can change with a rebuild, causing false
  // "edited after being applied" errors. Unreadable files degrade to
  // unverified, matching bundled desktop builds.
  const migrationPath = path.join(getMigrationsDir(options), filename);
  return fs.existsSync(migrationPath) ? migrationPath : null;
}

function getMigrationRecords(options: MigrationRunnerOptions): MigrationRecord[] {
  if (isDefaultMigrationSet(options)) return getDefaultMigrationRecords();

  return getMigrationFilenames(options).map(filename => ({ filename }));
}

function getDefaultMigrationRecords(): MigrationRecord[] {
  return DEFAULT_MIGRATIONS.map(migration => ({
    filename: migration.filename,
    module: migration.module,
  }));
}

function getMigrationFilenames(options: MigrationRunnerOptions): string[] {
  const migrationsDir = getMigrationsDir(options);
  if (!fs.existsSync(migrationsDir)) return [];

  const extension = getMigrationFileExtension(options);
  return fs.readdirSync(migrationsDir, { withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => entry.name)
    .filter(filename => filename.endsWith(extension) && !filename.endsWith('.d.ts'))
    .sort((left, right) => left.localeCompare(right));
}

async function loadMigrationModule(
  record: MigrationRecord,
  options: MigrationRunnerOptions,
): Promise<MigrationModule> {
  if (record.module) return record.module;

  const migrationPath = path.join(getMigrationsDir(options), record.filename);
  if (!fs.existsSync(migrationPath)) {
    throw new Error(`Migration file not found: ${record.filename}`);
  }

  const imported = await import(pathToFileURL(migrationPath).href) as Partial<MigrationModule>;
  if (typeof imported.up !== 'function' || typeof imported.down !== 'function') {
    throw new Error(`Migration ${record.filename} must export up(db) and down(db) functions`);
  }

  return {
    up: imported.up,
    down: imported.down,
  };
}

function isDefaultMigrationSet(options: MigrationRunnerOptions): boolean {
  return options.migrationsDir === undefined && options.migrationFileExtension === undefined;
}

function getMigrationsDir(options: MigrationRunnerOptions): string {
  return options.migrationsDir ?? DEFAULT_MIGRATIONS_DIR;
}

function getMigrationFileExtension(options: MigrationRunnerOptions): '.ts' | '.js' {
  if (options.migrationFileExtension) return options.migrationFileExtension;
  return fileURLToPath(import.meta.url).endsWith('.ts') ? '.ts' : '.js';
}
