import crypto from 'node:crypto';
import fs from 'fs';
import path from 'path';
import { getDb, getDefaultDbPath, getSetting, setSetting } from '../db/index.js';
import type { Db } from '../db/types.js';
import { encryptionKeyFingerprint } from '../lib/crypto.js';
import { restrictDirToOwner, restrictToOwner } from '../lib/file-permissions.js';
import type { Scheduler } from '../lib/scheduler.js';
import { restoreProxySettings, flushProxyCache } from '../lib/proxy.js';
import { clearCache, loadCacheFromDb } from './cache.js';
import { invalidateModelEgressCache } from './model-egress.js';
import { clearAllKeyHealthState } from './health.js';
import { resetCooldownMemory } from './ratelimit.js';

const SCHEDULE_SETTING = 'backup_schedule';
const LAST_RUN_SETTING = 'backup_last_run_day';

// #1675: the automatic dump sources — the background scheduler and the
// desktop updater's pre-update snapshot — write a full dump each time they
// fire and nothing ever removed one. A single-user desktop install that
// updated a few times a month accumulated 60-70 MB per update indefinitely.
// Manual dumps are the operator's own intent and pre-restore snapshots are
// the only undo for a restore, so neither is ever auto-deleted; only the two
// sources the software creates by itself are bounded, by count. `0` disables
// the prune (the "documented opt-out" the issue asks for).
const DEFAULT_AUTO_DUMP_RETENTION = 10;
export const AUTO_DUMP_SOURCES: ReadonlySet<string> = new Set(['scheduled', 'pre-update']);

// #340: upper bound so a typo'd value cannot keep auto dumps forever. 0 still
// disables the prune.
const MAX_AUTO_DUMP_RETENTION = 10_000;

export function getAutoDumpRetention(): number {
  const raw = process.env.AUTO_BACKUP_DUMP_RETENTION;
  if (raw === undefined || raw.trim() === '') return DEFAULT_AUTO_DUMP_RETENTION;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_AUTO_DUMP_RETENTION) {
    return DEFAULT_AUTO_DUMP_RETENTION;
  }
  return parsed;
}

/** Bumped whenever the on-disk dump layout changes in a way an older restore
 *  path would misread. Restore refuses anything it does not know. */
const DUMP_FORMAT = 1;

export const BACKUP_SOURCES = ['manual', 'scheduled', 'pre-restore', 'pre-update'] as const;
export type BackupSource = (typeof BACKUP_SOURCES)[number];

export interface BackupSchedule {
  enabled: boolean;
  /** Local wall-clock time, HH:mm. */
  time: string;
  /** Minimum days between automatic backups. */
  intervalDays: number;
  /** Optional sub-directory of the database directory; '' means <db-dir>/backups. */
  backupPath: string;
}

export interface BackupMeta {
  id: number;
  filename: string;
  filesize: number;
  isFull: boolean;
  source: BackupSource;
  createdAt: string;
  tables: string[];
}

const DEFAULT_SCHEDULE: BackupSchedule = {
  enabled: false,
  time: '03:00',
  intervalDays: 1,
  backupPath: '',
};

function httpError(message: string, status: number): Error {
  return Object.assign(new Error(message), { status });
}

/* ------------------------------------------------------------------ */
/* Table selection                                                    */
/* ------------------------------------------------------------------ */

// Credentials and live login state. A dump is a file an operator downloads,
// mails to themselves and drops in cloud storage; it must not carry the
// password hashes and session tokens that authenticate the dashboard, and
// restoring one must not resurrect deleted accounts or revoked sessions (or
// log the current operator out mid-restore). `settings` is deliberately NOT
// here: routing strategy, the unified key and the proxy config are exactly
// what an operator expects a backup to bring back.
const EXCLUDED_TABLES = new Set(['users', 'sessions', 'url_tokens']);

/** `backups` is the on-disk backup index itself; dumping and restoring it
 *  would wipe the metadata that tracks the files. `migrations` is the schema
 *  ledger, which restore checks rather than overwrites. */
function isInternalTable(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === 'migrations' || lower === 'backups' || lower.startsWith('sqlite_');
}

export function isExcludedTable(name: string): boolean {
  return EXCLUDED_TABLES.has(name.toLowerCase());
}

function isBackupableTable(name: string): boolean {
  return !isInternalTable(name) && !isExcludedTable(name);
}

/** Every table a dump may contain, in a stable order. */
export function listTables(db: Db = getDb()): string[] {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[];
  return rows.map((row) => row.name).filter(isBackupableTable);
}

/* ------------------------------------------------------------------ */
/* Backup directory (confined to the database directory)              */
/* ------------------------------------------------------------------ */

/** The directory that holds the database file. Dumps live beside the data they
 *  came from — never relative to process.cwd(), which depends on how the server
 *  happened to be launched and can sit anywhere on the disk. */
function dataDir(db: Db): string {
  const name = db.name;
  if (name && name !== ':memory:' && db.memory !== true) {
    return path.resolve(path.dirname(path.resolve(name)));
  }
  return path.resolve(path.dirname(path.resolve(getDefaultDbPath())));
}

function fsExists(target: string): boolean {
  try {
    fs.lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

function isInside(root: string, target: string): boolean {
  if (target === root) return true;
  return target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/** Resolve (and create) the directory a dump is written to. `override` is
 *  interpreted relative to the database directory and may not escape it:
 *  an operator-supplied path is otherwise an arbitrary-write primitive, and
 *  `..`, an absolute path or a symlink out of the tree would all take it
 *  there. Both the lexical path and — once the directory exists — its real
 *  path are checked, so a symlink planted inside the data directory does not
 *  widen the hole. */
export function resolveBackupDir(db: Db, override?: string): string {
  const root = dataDir(db);
  const trimmed = override?.trim() ?? '';
  const dir = trimmed ? path.resolve(root, trimmed) : path.join(root, 'backups');
  if (!isInside(root, dir)) {
    throw httpError(`backupPath must stay inside the database directory (${root})`, 400);
  }

  // Walk the existing prefix of `dir` before creating or chmodding anything:
  // a symlink planted inside the data directory must be rejected while it has
  // had no side effects, rather than after mkdir/chmod already hit its target.
  // Always resolve a real boundary: if the database directory exists, use its
  // real path (a dangling symlink there is refused); if it does not exist yet,
  // use its lexical path so the walk still runs and the root can be created.
  let realRootBefore: string;
  if (fsExists(root)) {
    if (fs.lstatSync(root).isSymbolicLink()) {
      // Never create/chmod through a symlinked data directory itself.
      throw httpError(`backupPath resolves outside the database directory (${root})`, 400);
    }
    try {
      realRootBefore = fs.realpathSync(root);
    } catch {
      throw httpError(`backupPath resolves outside the database directory (${root})`, 400);
    }
  } else {
    realRootBefore = path.resolve(root);
  }
  const rel = path.relative(root, dir);
  let current = root;
  for (const part of rel ? rel.split(path.sep) : []) {
    current = path.join(current, part);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') break;
      throw err;
    }
    let resolved: string;
    if (stat.isSymbolicLink()) {
      try {
        resolved = fs.realpathSync(current);
      } catch {
        // Dangling symlink: refuse rather than create through it.
        throw httpError(`backupPath resolves outside the database directory (${realRootBefore})`, 400);
      }
    } else {
      resolved = fs.realpathSync(current);
    }
    if (!isInside(realRootBefore, resolved)) {
      throw httpError(`backupPath resolves outside the database directory (${realRootBefore})`, 400);
    }
  }

  fs.mkdirSync(dir, { recursive: true });

  // Enforce the resolved-path containment check before chmod: if the root was
  // absent during the pre-check and a symlink was planted in the meantime,
  // realpathSync now resolves it and this rejects before restrictDirToOwner
  // can touch the target. mkdirSync succeeded, so a failure here is an error
  // condition (permissions, loop, dangling root), not something to ignore.
  let realRoot: string;
  let realDir: string;
  try {
    realRoot = fs.realpathSync(root);
    realDir = fs.realpathSync(dir);
  } catch {
    throw httpError(`backupPath could not be resolved inside the database directory (${root})`, 400);
  }
  if (!isInside(realRoot, realDir)) {
    throw httpError(`backupPath resolves outside the database directory (${realRoot})`, 400);
  }

  restrictDirToOwner(dir);

  return dir;
}

/** Validation hook for the schedule route: reject a path the writer would
 *  refuse later, at the moment the operator types it. */
export function assertBackupPathAllowed(db: Db, backupPath: string): void {
  if (!backupPath.trim()) return;
  resolveBackupDir(db, backupPath);
}

/* ------------------------------------------------------------------ */
/* Schedule                                                           */
/* ------------------------------------------------------------------ */

/** One HH:mm pattern for the writer and the reader: the reader has to refuse
 *  every value the route would not accept, or a hand-edited "99:99" fires on
 *  the first tick instead of falling back to DEFAULT_SCHEDULE.time (#508). */
export const SCHEDULE_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

export function readBackupSchedule(): BackupSchedule {
  const raw = getSetting(SCHEDULE_SETTING);
  if (!raw) return { ...DEFAULT_SCHEDULE };
  try {
    const parsed = JSON.parse(raw) as Partial<BackupSchedule>;
    return {
      enabled: parsed.enabled === true,
      time: typeof parsed.time === 'string' && SCHEDULE_TIME_PATTERN.test(parsed.time) ? parsed.time : DEFAULT_SCHEDULE.time,
      intervalDays: typeof parsed.intervalDays === 'number' && parsed.intervalDays >= 1 ? Math.floor(parsed.intervalDays) : DEFAULT_SCHEDULE.intervalDays,
      backupPath: typeof parsed.backupPath === 'string' ? parsed.backupPath : DEFAULT_SCHEDULE.backupPath,
    };
  } catch {
    return { ...DEFAULT_SCHEDULE };
  }
}

export function writeBackupSchedule(schedule: BackupSchedule): BackupSchedule {
  setSetting(SCHEDULE_SETTING, JSON.stringify(schedule));
  return schedule;
}

/* ------------------------------------------------------------------ */
/* Dump header                                                        */
/* ------------------------------------------------------------------ */

/** Identity of the schema a dump was taken against: the number of applied
 *  migrations plus the latest filename. Restoring a dump into a database at a
 *  different schema silently drops columns added since, or fails halfway; the
 *  header lets restore refuse instead. */
export function schemaVersion(db: Db): string {
  const rows = db.prepare('SELECT filename FROM migrations ORDER BY filename').all() as { filename: string }[];
  const latest = rows.length > 0 ? rows[rows.length - 1].filename : '(none)';
  return `${rows.length} migrations, latest ${latest}`;
}

function currentKeyFingerprint(): string {
  return encryptionKeyFingerprint() ?? 'none';
}

interface DumpHeader {
  format: number;
  schema: string;
  keyFingerprint: string;
  tables: string[];
}

function renderHeader(db: Db, tables: string[], createdAt: string): string {
  return [
    '-- librepool database backup',
    `-- format: ${DUMP_FORMAT}`,
    `-- created: ${createdAt}`,
    `-- schema: ${schemaVersion(db)}`,
    `-- key-fingerprint: ${currentKeyFingerprint()}`,
    `-- tables: ${tables.join(', ')}`,
    '-- excluded by policy: ' + [...EXCLUDED_TABLES].join(', '),
    '',
  ].join('\n');
}

function readHeaderField(sql: string, field: string): string | null {
  const match = new RegExp(`^--\\s*${field}:\\s*(.*)$`, 'm').exec(sql);
  return match ? match[1].trim() : null;
}

function parseHeader(sql: string): DumpHeader {
  const format = Number.parseInt(readHeaderField(sql, 'format') ?? '', 10);
  const schema = readHeaderField(sql, 'schema');
  const keyFingerprint = readHeaderField(sql, 'key-fingerprint');
  const tablesLine = readHeaderField(sql, 'tables');
  if (!Number.isInteger(format) || schema === null || keyFingerprint === null) {
    throw httpError('This file is not a librepool backup (its header is missing or damaged).', 400);
  }
  return {
    format,
    schema,
    keyFingerprint,
    tables: (tablesLine ?? '').split(',').map((t) => t.trim()).filter((t) => t.length > 0),
  };
}

/* ------------------------------------------------------------------ */
/* SQLite dump                                                        */
/* ------------------------------------------------------------------ */

function sqliteEscape(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array) return `X'${Buffer.from(value).toString('hex')}'`;
  const s = String(value);
  return `'${s.replace(/'/g, "''")}'`;
}

function sqliteCreateTable(db: Db, table: string): string | null {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string } | undefined;
  if (!row?.sql) return null;
  return `${row.sql.replace(/^CREATE TABLE/i, 'CREATE TABLE IF NOT EXISTS')};`;
}

// #1116: rows are grouped into INSERT statements of this many rows so the
// statement stays far below SQLite's bound-variable/expression limits while
// still keeping the SQL small. Nothing is ever whole-table sized.
const DUMP_INSERT_ROWS_PER_STATEMENT = 200;

/** Write one table's rows to `sink` as it iterates them. Only one statement's
 *  worth of SQL is held in memory at a time; the rows themselves never are. */
function sqliteDumpTableSync(db: Db, table: string, sink: (chunk: string) => void): void {
  const columns = (db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((c) => c.name);
  sink(`DELETE FROM "${table}";\n`);
  if (columns.length === 0) return;

  const columnList = columns.map((c) => `"${c}"`).join(', ');
  const insertPrefix = `INSERT INTO "${table}" (${columnList}) VALUES\n  `;
  const statement = db.prepare(`SELECT * FROM "${table}"`);
  const iterator = statement.iterate?.() as Iterable<Record<string, unknown>> | undefined;
  if (!iterator) {
    // Drivers without a row iterator (test doubles) still work, just with the
    // old whole-table read.
    const rows = db.prepare(`SELECT * FROM "${table}"`).all() as Record<string, unknown>[];
    for (let i = 0; i < rows.length; i += DUMP_INSERT_ROWS_PER_STATEMENT) {
      const chunk = rows.slice(i, i + DUMP_INSERT_ROWS_PER_STATEMENT);
      sink(insertPrefix + chunk.map((row) => `(${columns.map((c) => sqliteEscape(row[c])).join(', ')})`).join(',\n  ') + ';\n');
    }
    return;
  }

  let buffer: string[] = [];
  for (const row of iterator) {
    buffer.push(`(${columns.map((c) => sqliteEscape(row[c])).join(', ')})`);
    if (buffer.length >= DUMP_INSERT_ROWS_PER_STATEMENT) {
      sink(insertPrefix + buffer.join(',\n  ') + ';\n');
      buffer = [];
    }
  }
  if (buffer.length > 0) sink(insertPrefix + buffer.join(',\n  ') + ';\n');
}

// No BEGIN/COMMIT in the body: restore runs the whole file inside one
// db.transaction() so a failure halfway through rolls the database back to
// where it started, and a nested BEGIN would abort that.
//
// Rows are streamed to the sink, so peak memory is bounded by one INSERT
// statement rather than the whole table (#1116, memory half).
function sqliteDumpSync(db: Db, tables: string[], createdAt: string, sink: (chunk: string) => void): void {
  sink(`${renderHeader(db, tables, createdAt)}\n`);
  for (const table of tables) {
    const create = sqliteCreateTable(db, table);
    if (create) sink(`${create}\n`);
    sqliteDumpTableSync(db, table, sink);
  }
}

/** Hand control back to the event loop between chunks (#1116, blocking half).
 *  A large dump otherwise runs for its whole duration inside one synchronous
 *  block, stalling every in-flight inference stream on the same process. */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Async counterpart of sqliteDumpSync: same dump, but awaits between INSERT
 *  statements so other requests keep being served while it runs. */
async function sqliteDump(
  db: Db,
  tables: string[],
  createdAt: string,
  sink: (chunk: string | Promise<void>) => void | Promise<void>,
): Promise<void> {
  await sink(`${renderHeader(db, tables, createdAt)}\n`);
  for (const table of tables) {
    const create = sqliteCreateTable(db, table);
    if (create) await sink(`${create}\n`);
    await sqliteDumpTable(db, table, sink);
  }
}

async function sqliteDumpTable(
  db: Db,
  table: string,
  sink: (chunk: string) => void | Promise<void>,
): Promise<void> {
  const columns = (db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((c) => c.name);
  await sink(`DELETE FROM "${table}";\n`);
  if (columns.length === 0) return;

  const columnList = columns.map((c) => `"${c}"`).join(', ');
  const insertPrefix = `INSERT INTO "${table}" (${columnList}) VALUES\n  `;
  const statement = db.prepare(`SELECT * FROM "${table}"`);
  const iterator = statement.iterate?.() as Iterable<Record<string, unknown>> | undefined;
  if (!iterator) {
    // Drivers without a row iterator (test doubles) still work, just with the
    // old whole-table read.
    const rows = db.prepare(`SELECT * FROM "${table}"`).all() as Record<string, unknown>[];
    for (let i = 0; i < rows.length; i += DUMP_INSERT_ROWS_PER_STATEMENT) {
      const chunk = rows.slice(i, i + DUMP_INSERT_ROWS_PER_STATEMENT);
      await sink(insertPrefix + chunk.map((row) => `(${columns.map((c) => sqliteEscape(row[c])).join(', ')})`).join(',\n  ') + ';\n');
      await yieldToEventLoop();
    }
    return;
  }

  let buffer: string[] = [];
  for (const row of iterator) {
    buffer.push(`(${columns.map((c) => sqliteEscape(row[c])).join(', ')})`);
    if (buffer.length >= DUMP_INSERT_ROWS_PER_STATEMENT) {
      await sink(insertPrefix + buffer.join(',\n  ') + ';\n');
      buffer = [];
      await yieldToEventLoop();
    }
  }
  if (buffer.length > 0) await sink(insertPrefix + buffer.join(',\n  ') + ';\n');
}

/* ------------------------------------------------------------------ */
/* Backup creation                                                    */
/* ------------------------------------------------------------------ */

function dumpTempPath(filepath: string): string {
  return path.join(
    path.dirname(filepath),
    `.${path.basename(filepath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
  );
}

/** writeSync may accept only part of a buffer (e.g. a nearly full disk); loop
 *  until every byte of the chunk is on disk so a short write cannot silently
 *  truncate the dump before it is renamed into place. */
function writeDumpChunk(fd: number, chunk: string): void {
  const buf = Buffer.from(chunk, 'utf8');
  let offset = 0;
  while (offset < buf.length) {
    const written = fs.writeSync(fd, buf, offset);
    if (written <= 0) {
      throw new Error(`backup dump write made no progress at byte ${offset} of ${buf.length}`);
    }
    offset += written;
  }
}

function discardFailedDump(fd: number, tmpPath: string): void {
  if (fd !== -1) {
    try { fs.closeSync(fd); } catch { /* best effort */ }
  }
  try { fs.rmSync(tmpPath, { force: true }); } catch { /* best effort */ }
}

/** Write a dump beside its final path and rename it into place, so a crash or
 *  full disk mid-write never leaves a partial .sql dump at a restorable path.
 *  The dump arrives chunk by chunk through `write` (#1116), so the whole file
 *  is never held in memory. This variant never yields; used where the caller
 *  is already synchronous (a transaction, a process exit).
 */
function writeBackupDumpAtomic(filepath: string, dump: (write: (chunk: string) => void) => void): void {
  const tmpPath = dumpTempPath(filepath);
  let fd = -1;
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    restrictToOwner(tmpPath);
    dump((chunk: string) => writeDumpChunk(fd, chunk));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = -1;
    fs.renameSync(tmpPath, filepath);
    restrictToOwner(filepath);
  } catch (err) {
    discardFailedDump(fd, tmpPath);
    throw err;
  }
}

/** The yielding variant (#1116, blocking half). `dump` awaits between chunks
 *  so the event loop can serve other requests while a large dump is written. */
async function writeBackupDumpAtomicAsync(
  filepath: string,
  dump: (write: (chunk: string) => void | Promise<void>) => void | Promise<void>,
): Promise<void> {
  const tmpPath = dumpTempPath(filepath);
  let fd = -1;
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    restrictToOwner(tmpPath);
    await dump((chunk: string) => writeDumpChunk(fd, chunk));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = -1;
    fs.renameSync(tmpPath, filepath);
    restrictToOwner(filepath);
  } catch (err) {
    discardFailedDump(fd, tmpPath);
    throw err;
  }
}

export function createBackup(
  db: Db,
  opts: { tables?: string[]; source?: BackupSource; backupPath?: string } = {},
): BackupMeta {
  const available = listTables(db);
  const requested = opts.tables ?? [];
  if (requested.length > 0) {
    const invalid = [...new Set(requested.filter((t) => !available.includes(t)))];
    if (invalid.length > 0) {
      throw httpError(`Unknown or excluded table(s): ${invalid.join(', ')}`, 400);
    }
  }
  const isFull = requested.length === 0;
  const tables = isFull ? available : requested;

  if (tables.length === 0) {
    throw httpError('No tables to backup', 400);
  }

  const source: BackupSource = opts.source ?? 'manual';
  const now = new Date();
  const createdAt = now.toISOString();
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
  const prefix = source === 'scheduled' ? 'auto-backup' : source === 'manual' ? 'backup' : source;
  const filename = `${prefix}-${stamp}-${crypto.randomBytes(3).toString('hex')}.sql`;

  const dir = resolveBackupDir(db, opts.backupPath ?? readBackupSchedule().backupPath);
  const filepath = path.join(dir, filename);

  writeBackupDumpAtomic(filepath, (write) => sqliteDump(db, tables, createdAt, write));

  let filesize = 0;
  let backupId = 0;
  try {
    filesize = fs.statSync(filepath).size;
    const result = db.prepare(
      'INSERT INTO backups (filename, filepath, filesize, is_full, source, created_at, tables_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(filename, filepath, filesize, isFull ? 1 : 0, source, createdAt, JSON.stringify(tables));
    backupId = Number(result.lastInsertRowid);
  } catch (err) {
    // Every visible .sql dump is row-backed: if recording the row fails,
    // remove the just-renamed dump instead of leaving an orphan forever.
    try { fs.rmSync(filepath, { force: true }); } catch { /* best effort */ }
    throw err;
  }

  // #1675: writing a dump is the one moment we know the auto-dump pile needs
  // re-checking. Runs after the insert so the fresh row counts toward the
  // bound, and never fails the backup that just succeeded.
  try {
    pruneAutoDumps(db);
  } catch (err) {
    console.error('[backups] auto-dump retention sweep failed:', err);
  }

  return { id: backupId, filename, filesize, isFull, source, createdAt, tables };
}

/**
 * Bound the pile of automatic dumps (#1675).
 *
 * The scheduler and the desktop updater append a full dump each and nothing
 * removed them, so disk usage grew forever (the reporter's `backups/` held
 * 60-70 MB per app update). Keeps the newest `AUTO_BACKUP_DUMP_RETENTION`
 * auto dumps per source-agnostic count; `0` keeps every dump (opt-out).
 * Manual and pre-restore dumps are never touched: one is operator intent,
 * the other is the only undo for a restore.
 *
 * Deleting the row reuses deleteBackup's path re-check (a stale or hand-edited
 * row may point outside the data directory; that dump is left alone rather
 * than unlinking an arbitrary file) — so a dump whose file is already gone
 * still loses its index row, which is the half that mattered for the listing.
 */
export function pruneAutoDumps(db: Db, keep = getAutoDumpRetention()): number {
  if (keep <= 0) return 0;
  const stale = db.prepare(`
    SELECT id FROM backups
    WHERE source IN (${[...AUTO_DUMP_SOURCES].map(() => '?').join(', ')})
      AND id NOT IN (
        SELECT id FROM backups
        WHERE source IN (${[...AUTO_DUMP_SOURCES].map(() => '?').join(', ')})
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      )
    ORDER BY id ASC
  `).all(...AUTO_DUMP_SOURCES, ...AUTO_DUMP_SOURCES, keep) as { id: number }[];

  let deleted = 0;
  for (const row of stale) {
    try {
      deleteBackup(db, row.id);
      deleted += 1;
    } catch {
      // Path outside the data directory (or row vanished mid-sweep): not ours
      // to delete; the next sweep tries again, same as today's behaviour.
    }
  }
  return deleted;
}

/* ------------------------------------------------------------------ */
/* Backup listing / download / delete / restore                       */
/* ------------------------------------------------------------------ */

interface BackupRow {
  id: number;
  filename: string;
  filepath: string | null;
  filesize: number;
  is_full: number;
  source: string;
  created_at: string;
  tables_json: string;
}

const SELECT_COLUMNS = 'id, filename, filepath, filesize, is_full, source, created_at, tables_json';

function toMeta(row: BackupRow): BackupMeta {
  let tables: string[] = [];
  try {
    const parsed = JSON.parse(row.tables_json) as unknown;
    if (Array.isArray(parsed)) tables = parsed.map(String);
  } catch {
    tables = [];
  }
  const source: BackupSource = (BACKUP_SOURCES as readonly string[]).includes(row.source)
    ? row.source as BackupSource
    : 'manual';
  return {
    id: row.id,
    filename: row.filename,
    filesize: row.filesize,
    isFull: row.is_full === 1,
    source,
    createdAt: row.created_at,
    tables,
  };
}

export function listBackups(db: Db, opts: { page?: number; pageSize?: number } = {}): { items: BackupMeta[]; total: number } {
  const page = Math.max(1, opts.page ?? 1);
  const pageSize = Math.min(200, Math.max(1, opts.pageSize ?? 20));
  const total = (db.prepare('SELECT COUNT(*) AS n FROM backups').get() as { n: number }).n;
  const rows = db.prepare(`SELECT ${SELECT_COLUMNS} FROM backups ORDER BY id DESC LIMIT ? OFFSET ?`).all(pageSize, (page - 1) * pageSize) as BackupRow[];
  return { items: rows.map(toMeta), total };
}

function readBackupRecord(db: Db, id: number): BackupRow {
  const row = db.prepare(`SELECT ${SELECT_COLUMNS} FROM backups WHERE id = ?`).get(id) as BackupRow | undefined;
  if (!row) throw httpError('Backup not found', 404);
  return row;
}

/** The recorded path, re-checked against the data directory on every read: a
 *  row written before the directory moved (or edited by hand) must not become
 *  a way to read or delete a file elsewhere on the disk. */
function backupFilePath(db: Db, row: BackupRow): string {
  const root = dataDir(db);
  const candidate = row.filepath
    ? path.resolve(row.filepath)
    : path.join(resolveBackupDir(db, readBackupSchedule().backupPath), row.filename);
  if (!isInside(root, candidate)) {
    throw httpError('Backup file lies outside the database directory', 400);
  }
  // A symlink planted under the data dir passes the lexical check but still
  // makes download/restore follow it elsewhere. Check the real target too.
  if (fs.existsSync(candidate)) {
    let realRoot: string;
    let realCandidate: string;
    try {
      realRoot = fs.realpathSync(root);
      realCandidate = fs.realpathSync(candidate);
    } catch {
      throw httpError('Backup file lies outside the database directory', 400);
    }
    if (!isInside(realRoot, realCandidate)) {
      throw httpError('Backup file lies outside the database directory', 400);
    }
  }
  return candidate;
}

export function getBackupFile(db: Db, id: number): { path: string; filename: string } {
  const row = readBackupRecord(db, id);
  const filePath = backupFilePath(db, row);
  if (!fs.existsSync(filePath)) {
    throw httpError('Backup file is missing', 404);
  }
  return { path: filePath, filename: row.filename };
}

export function deleteBackup(db: Db, id: number): void {
  const row = readBackupRecord(db, id);
  const filePath = backupFilePath(db, row);
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // Metadata removal below still succeeds; a missing file is not fatal.
  }
  db.prepare('DELETE FROM backups WHERE id = ?').run(id);
}

/** A dump this server wrote contains only comments, table DDL, DELETE and
 *  INSERT statements for the tables listed in its header (`sqliteDump`
 *  emits exactly those shapes). Allowlisting that shape — instead of trying
 *  to enumerate every verb or identifier spelling SQLite accepts — rejects
 *  tampered files that touch account tables through `[users]`, backticks,
 *  unquoted/case variants, ALTER/CREATE/DROP/trigger DDL, or any other
 *  statement the dump generator never writes. Literals are blanked first, so
 *  a saved chat that says "update users" is row data, not a statement. */
const SQL_IDENTIFIER_PATTERN = '(?:"(?:[^"]|"")*"|`(?:[^`]|``)*`|\\[[^\\]]*\\]|[A-Za-z_][A-Za-z0-9_$]*)';

function normalizeSqlIdentifier(token: string): string {
  if (token[0] === '"' || token[0] === '`') {
    const quote = token[0];
    return token.slice(1, -1).split(quote + quote).join(quote).toLowerCase();
  }
  if (token[0] === '[') return token.slice(1, -1).toLowerCase();
  return token.toLowerCase();
}

/** Split SQL into statements on semicolons outside quotes, bracket/backtick
 *  identifiers and comments, so a `;` inside a saved row value cannot forge a
 *  statement boundary. */
function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '[') {
      i += 1;
      while (i < sql.length && sql[i] !== ']') i += 1;
      if (i < sql.length) i += 1;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      if (i < sql.length) i += 2;
      continue;
    }
    if (ch === ';') {
      statements.push(sql.slice(start, i));
      start = i + 1;
    }
    i += 1;
  }
  if (start < sql.length) statements.push(sql.slice(start));
  return statements;
}

/** Strip comments and single-quoted literals (including X'..' blobs) while
 *  keeping quoted identifiers intact for target extraction. One left-to-right
 *  scan, like SQLite's tokenizer: a quote inside a comment ("-- the owner's
 *  key") or a "quoted identifier" must not hide the statements after it. */
function stripSqlLiteralsAndComments(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'") {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += "''";
      continue;
    }
    if (ch === '"' || ch === '`') {
      out += ch;
      i += 1;
      while (i < sql.length) {
        out += sql[i];
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) {
            out += sql[i + 1];
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '[') {
      out += ch;
      i += 1;
      while (i < sql.length) {
        out += sql[i];
        if (sql[i] === ']') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      if (i < sql.length) i += 2;
      out += ' ';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function allowedDumpStatement(statement: string, allowedTables: Set<string>): boolean {
  const text = stripSqlLiteralsAndComments(statement).trim();
  if (!text) return true;
  const create = new RegExp(
    `^CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:MAIN\\s*\\.\\s*)?(${SQL_IDENTIFIER_PATTERN})\\s*\\(`,
    'i',
  ).exec(text);
  if (create) return allowedTables.has(normalizeSqlIdentifier(create[1]));
  const del = new RegExp(
    `^DELETE\\s+FROM\\s+(?:MAIN\\s*\\.\\s*)?(${SQL_IDENTIFIER_PATTERN})\\s*$`,
    'i',
  ).exec(text);
  if (del) return allowedTables.has(normalizeSqlIdentifier(del[1]));
  const insert = new RegExp(
    `^INSERT\\s+INTO\\s+(?:MAIN\\s*\\.\\s*)?(${SQL_IDENTIFIER_PATTERN})\\s*\\([^)]*\\)\\s*VALUES\\b`,
    'i',
  ).exec(text);
  if (insert) return allowedTables.has(normalizeSqlIdentifier(insert[1]));
  return false;
}

function dumpStatementsAllowed(sql: string, allowedTables: Set<string>): boolean {
  return splitSqlStatements(sql).every((statement) => allowedDumpStatement(statement, allowedTables));
}

export interface RestoreResult {
  backup: BackupMeta;
  /** Dump of the pre-restore state, written before anything was changed. */
  snapshot: BackupMeta;
}

export function restoreBackup(db: Db, id: number): RestoreResult {
  const row = readBackupRecord(db, id);
  const filePath = backupFilePath(db, row);
  if (!fs.existsSync(filePath)) {
    throw httpError('Backup file is missing', 404);
  }

  const sql = fs.readFileSync(filePath, 'utf8');
  const header = parseHeader(sql);

  if (header.format !== DUMP_FORMAT) {
    throw httpError(`This backup uses dump format ${header.format}; this server reads format ${DUMP_FORMAT}.`, 409);
  }

  // A dump only carries rows, not the schema evolution around them. Restoring
  // one taken at a different migration state would drop columns added since,
  // or insert into columns that no longer exist.
  const current = schemaVersion(db);
  if (header.schema !== current) {
    throw httpError(
      `This backup was taken at a different schema version (backup: ${header.schema}; database: ${current}). ` +
      'Restore it into a server running the matching version.',
      409,
    );
  }

  // api_keys rows hold AES-GCM ciphertext keyed by ENCRYPTION_KEY. Restoring a
  // dump written under a different key would load provider keys nothing on this
  // server can decrypt — every request would then fail at send time, with the
  // real cause several layers away.
  const fingerprint = currentKeyFingerprint();
  if (header.keyFingerprint !== fingerprint) {
    throw httpError(
      `This backup was written under a different ENCRYPTION_KEY (backup: ${header.keyFingerprint}; server: ${fingerprint}). ` +
      'The stored provider keys could not be decrypted. Restore it on the server that holds the original key.',
      409,
    );
  }

  const offending = header.tables.find((name) => isExcludedTable(name) || isInternalTable(name));
  if (offending) {
    throw httpError(
      `This backup writes to ${offending}, which backups never include. Refusing to restore it.`,
      400,
    );
  }
  const allowedTables = new Set(header.tables.map((name) => name.toLowerCase()));
  if (!dumpStatementsAllowed(sql, allowedTables)) {
    throw httpError(
      'This backup contains a statement backups never include (only table DDL, DELETE and INSERT ' +
      'for the tables listed in its header are allowed). Refusing to restore it.',
      400,
    );
  }

  // Written before a single row changes, so a restore that turns out to be the
  // wrong file is one restore away from being undone.
  const snapshot = createBackup(db, { source: 'pre-restore' });

  // SQLite ignores `PRAGMA foreign_keys` inside a transaction, so it has to be
  // flipped out here. The dump deletes and reloads whole tables, which
  // transiently breaks references between them.
  const foreignKeysWereOn = readForeignKeysPragma(db);
  try {
    db.pragma('foreign_keys = OFF');
    // One transaction for the whole file: better-sqlite3 rolls it back if any
    // statement throws, so a bad dump leaves the database exactly as it was.
    db.transaction(() => {
      // Replaying historical rows is not new activity. Every trigger on a
      // restored table (the per-key and per-model monthly usage ledgers on
      // `requests`, and any added later) would count them again: in a full
      // restore the ledgers are restored separately; in a partial log restore
      // the existing ledgers remain authoritative. Keep DDL in this same
      // transaction so a failed restore also restores the triggers.
      const triggers = header.tables.length === 0
        ? []
        : db.prepare(
          `SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN (${header.tables.map(() => '?').join(', ')})`,
        ).all(...header.tables) as { name: string; sql: string }[];
      for (const t of triggers) db.exec(`DROP TRIGGER "${t.name}"`);
      db.exec(sql);
      for (const t of triggers) db.exec(t.sql);
    })();
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw httpError(
      `Restore failed and was rolled back; the database is unchanged (${reason}). ` +
      `A snapshot of the current data was saved as ${snapshot.filename}.`,
      400,
    );
  } finally {
    if (foreignKeysWereOn) {
      try {
        db.pragma('foreign_keys = ON');
      } catch {
        // The restore itself already succeeded or rolled back; the pragma is
        // re-applied on the next connection either way.
      }
    }
  }

  // better-sqlite3 commits the transaction synchronously when the wrapper
  // returns, and a failed commit throws into the catch above. So this line is
  // only reached after a successful commit; a rolled-back restore never
  // re-applies in-memory state.
  reapplyRestoredServerState();

  return { backup: toMeta(row), snapshot };
}

/**
 * Re-apply the in-memory state the restored dump replaced (#628). Boot
 * hydrates the proxy config, the response-cache LRU and the per-model egress
 * map once, and health/cooldown books are keyed by api_keys.id — a restore
 * rewrites all of those tables without touching the process state, so the
 * running server kept serving its pre-restore values until a restart.
 */
function reapplyRestoredServerState(): void {
  // Proxy settings: the dump's settings.proxy_* rows win over whatever the
  // process had hydrated at boot; flushProxyCache swaps the dispatcher pool.
  restoreProxySettings();
  flushProxyCache();
  // Response cache: the restored table is authoritative. Drop the LRU the
  // process accumulated since the backup, then hydrate from the restored rows.
  clearCache();
  loadCacheFromDb();
  // Per-model egress routes come from model_egress, memoized per DB handle.
  invalidateModelEgressCache(getDb());
  // Health/cooldown books are keyed by api_keys.id; a restore can keep the ids
  // while replacing the rows, so stale streaks would auto-disable a fresh key
  // after fewer than 3 post-restore failures. Cooldown memory must go too: a
  // persisted read wins only while the DB row exists, and a row the restore
  // deleted left an in-memory expiry blocking the route.
  clearAllKeyHealthState();
  resetCooldownMemory();
}

function readForeignKeysPragma(db: Db): boolean {
  try {
    const result = db.pragma('foreign_keys') as unknown;
    if (Array.isArray(result) && result[0] && typeof result[0] === 'object') {
      return (result[0] as Record<string, unknown>).foreign_keys === 1;
    }
    if (typeof result === 'object' && result !== null) {
      return (result as Record<string, unknown>).foreign_keys === 1;
    }
  } catch {
    // Drivers without pragma introspection: assume it was on, which is the
    // stricter of the two states to put back.
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* Auto-backup scheduler                                              */
/* ------------------------------------------------------------------ */

/** `YYYY-MM-DD` on the server's local calendar. The schedule HH:MM is local
 *  wall time, so the day key and the intervalDays span have to use that same
 *  clock. A UTC date rolls over at a different hour, and the backup then runs
 *  at that hour — twice on the first local day (#1888). Stored values are
 *  already `YYYY-MM-DD`, so an existing backup_last_run_day still compares. */
function localDayKey(now: Date): string {
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

export function startBackupScheduler(scheduler: Scheduler): () => void {
  let lastRunDay: string | null = null;
  try {
    lastRunDay = getSetting(LAST_RUN_SETTING) ?? null;
  } catch (err) {
    console.error('[backups] scheduled backup tick failed:', err);
  }

  const tick = (): void => {
    try {
      const schedule = readBackupSchedule();
      if (!schedule.enabled) return;

      const now = new Date();
      const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
      if (hhmm < schedule.time) return;

      const today = localDayKey(now);
      if (lastRunDay === today) return;

      const intervalDays = Math.max(1, schedule.intervalDays);
      if (lastRunDay) {
        const daysSince = Math.floor((Date.parse(today) - Date.parse(lastRunDay)) / 86_400_000);
        if (daysSince < intervalDays) return;
      }

      createBackup(getDb(), { tables: [], source: 'scheduled', backupPath: schedule.backupPath });
      // Only record the day after the backup has actually been written, so a
      // transient failure retries on the next tick instead of costing a full
      // intervalDays cycle.
      lastRunDay = today;
      setSetting(LAST_RUN_SETTING, today);
    } catch (err) {
      console.error('[backups] scheduled backup tick failed:', err);
    }
  };

  const stop = scheduler.every(60_000, tick);
  tick();
  return stop;
}
