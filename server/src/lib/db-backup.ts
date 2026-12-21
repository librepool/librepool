import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createGzip, gunzipSync } from 'zlib';
import { pipeline } from 'stream/promises';
import type { Db } from '../db/types.js';
import type { Scheduler } from './scheduler.js';
import { getDefaultDbPath } from '../db/index.js';
import { restrictToOwner } from './file-permissions.js';
import { normalizeHostname } from './url-guard.js';
import { safeDecodeURIComponent } from './safe-decode.js';
import { proxyFetch } from './proxy.js';

const MAGIC = Buffer.from('FAPIBK1\0');
// Node timers clamp delays above 2^31-1 ms to 1 ms (TimeoutOverflowWarning).
const MAX_TIMER_MS = 2_147_483_647;
const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 30 * 1000;
const PLACEHOLDER_KEY = 'replace-with-64-char-hex';

export interface DbBackupResult {
  ok: boolean;
  target?: string;
  bytes?: number;
  restored?: boolean;
  skipped?: string;
}

function backupTarget(): string | null {
  const raw = process.env.LIBREPOOL_DB_BACKUP_TARGET
    ?? process.env.LIBREPOOL_DB_BACKUP_URL
    ?? process.env.LIBREPOOL_DB_BACKUP_PATH
    ?? '';
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function backupIntervalMs(): number {
  const raw = process.env.LIBREPOOL_DB_BACKUP_INTERVAL_MS;
  if (!raw) return DEFAULT_INTERVAL_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 && n <= MAX_TIMER_MS ? Math.floor(n) : DEFAULT_INTERVAL_MS;
}

function isHttpTarget(target: string): boolean {
  return target.startsWith('https://') || target.startsWith('http://');
}

function parseBackupKey(): Buffer {
  const raw = (process.env.LIBREPOOL_DB_BACKUP_KEY || process.env.ENCRYPTION_KEY || '').trim();
  if (!raw || raw === PLACEHOLDER_KEY || !/^[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error('LIBREPOOL_DB_BACKUP_KEY or ENCRYPTION_KEY must be a 64-character hex key when DB backup is enabled');
  }
  return Buffer.from(raw, 'hex');
}

/** Stream AES-256-GCM encrypt `sourcePath` into `outPath` in the same wire
 *  format as decryptBackup reads: MAGIC | iv | tag | ciphertext. The tag is only
 *  known at the end, so it is written back over a placeholder in the header. */
async function encryptBackupFile(sourcePath: string, outPath: string): Promise<void> {
  const key = parseBackupKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  fs.writeFileSync(outPath, Buffer.concat([MAGIC, iv, Buffer.alloc(16)]), { mode: 0o600 });
  await pipeline(
    fs.createReadStream(sourcePath),
    cipher,
    fs.createWriteStream(outPath, { flags: 'a', mode: 0o600 }),
  );
  const tag = cipher.getAuthTag();
  const fd = fs.openSync(outPath, 'r+');
  try {
    const written = fs.writeSync(fd, tag, 0, tag.length, MAGIC.length + iv.length);
    if (written !== tag.length) throw new Error('could not write backup authentication tag');
  } finally {
    fs.closeSync(fd);
  }
}

function decryptBackup(payload: Buffer): Buffer {
  if (payload.length < MAGIC.length + 12 + 16 || !payload.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('backup payload has an unsupported format');
  }
  const key = parseBackupKey();
  const ivStart = MAGIC.length;
  const tagStart = ivStart + 12;
  const bodyStart = tagStart + 16;
  const iv = payload.subarray(ivStart, tagStart);
  const tag = payload.subarray(tagStart, bodyStart);
  const ciphertext = payload.subarray(bodyStart);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/**
 * Split a Hugging Face `/resolve/` download URL into the pieces the commit API
 * needs, or null for anything else.
 *
 * A HF repo serves downloads at `/{type}/{ns}/{repo}/resolve/{rev}/{path}`, but
 * that route is read-only: a PUT to it is answered 404/405 and the blob never
 * lands. Writes go through the commit API instead. Both halves are derived from
 * the one URL the operator configures, so LIBREPOOL_DB_BACKUP_TARGET stays the
 * plain download URL they can paste into a browser.
 *
 * Models are the type with no prefix segment (`/{ns}/{repo}/resolve/...`);
 * datasets and spaces name themselves. The API path pluralizes the type.
 */
export function parseHuggingFaceTarget(target: string): { commitUrl: string; filePath: string } | null {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return null;
  }
  if (normalizeHostname(url.hostname) !== 'huggingface.co') return null;

  const segments = url.pathname.split('/').filter(Boolean);
  const prefixed = segments[0] === 'datasets' || segments[0] === 'spaces';
  const type = prefixed ? segments[0] : 'models';
  const rest = prefixed ? segments.slice(1) : segments;
  // ns / repo / 'resolve' / rev / path…
  if (rest.length < 5 || rest[2] !== 'resolve') return null;
  const [namespace, repo, , revision] = rest;
  const filePath = rest.slice(4).map(safeDecodeURIComponent).join('/');
  if (!namespace || !repo || !revision || !filePath) return null;

  return {
    commitUrl: `https://huggingface.co/api/${type}/${namespace}/${repo}/commit/${revision}`,
    filePath,
  };
}

/**
 * Upload one file through the HF commit API: newline-delimited JSON, a header
 * line naming the commit followed by a line per file.
 *
 * The blob is sent as base64 TEXT rather than as bytes — `encoding: 'utf-8'`,
 * NOT 'base64', because that flag would tell HF to decode the content back to
 * binary before writing it, which is exactly what we are avoiding: repos on Xet
 * storage reject binary blobs pushed through this route. Base64 costs a third
 * more bytes and buys a file the route will actually accept. readTarget()
 * reverses it.
 */
async function uploadToHuggingFace(
  commitUrl: string,
  filePath: string,
  payload: Buffer,
  token: string,
): Promise<void> {
  const lines = [
    { key: 'header', value: { summary: `chore: update ${filePath}` } },
    { key: 'file', value: { path: filePath, content: payload.toString('base64'), encoding: 'utf-8' } },
  ];
  const res = await proxyFetch(commitUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-ndjson',
      Authorization: `Bearer ${token}`,
    },
    body: lines.map(line => JSON.stringify(line)).join('\n'),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  }, 'backup', 'unknown', FETCH_TIMEOUT_MS);
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`backup upload failed: HF commit HTTP ${res.status}${detail ? ` — ${detail.slice(0, 200)}` : ''}`);
  }
}

/** Undo the base64 wrapper uploadToHuggingFace applies. Sniffed rather than
 *  assumed: a blob left behind by an older build is raw and starts with MAGIC,
 *  and a restore that silently base64-decoded it would turn a recoverable
 *  database into a corrupt one. */
function decodeHuggingFacePayload(raw: Buffer): Buffer {
  if (raw.subarray(0, MAGIC.length).equals(MAGIC)) return raw;
  return Buffer.from(raw.toString('utf8'), 'base64');
}

async function readTarget(target: string): Promise<Buffer | null> {
  if (isHttpTarget(target)) {
    const headers: Record<string, string> = {};
    const token = process.env.LIBREPOOL_DB_BACKUP_TOKEN?.trim();
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await proxyFetch(target, { method: 'GET', headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }, 'backup', 'unknown', FETCH_TIMEOUT_MS);
    if (res.status === 404 || res.status === 204) return null;
    if (!res.ok) throw new Error(`backup restore failed: HTTP ${res.status}`);
    const raw = Buffer.from(await res.arrayBuffer());
    return parseHuggingFaceTarget(target) ? decodeHuggingFacePayload(raw) : raw;
  }

  if (!fs.existsSync(target)) return null;
  return fs.readFileSync(target);
}

async function writeTarget(target: string, payload: Buffer): Promise<void> {
  if (isHttpTarget(target)) {
    const token = process.env.LIBREPOOL_DB_BACKUP_TOKEN?.trim();
    const huggingFace = parseHuggingFaceTarget(target);
    if (huggingFace) {
      // Anonymous writes do not exist on HF; without a token every upload would
      // 401 on a schedule and only ever be noticed as an empty restore.
      if (!token) throw new Error('LIBREPOOL_DB_BACKUP_TOKEN is required to upload a backup to Hugging Face');
      await uploadToHuggingFace(huggingFace.commitUrl, huggingFace.filePath, payload, token);
      return;
    }

    const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await proxyFetch(target, {
      method: 'PUT',
      headers,
      body: payload,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    }, 'backup', 'unknown', FETCH_TIMEOUT_MS);
    if (!res.ok) throw new Error(`backup upload failed: HTTP ${res.status}`);
    return;
  }

  await writeFileAtomic(target, payload);
  if (!restrictToOwner(target)) {
    console.warn(`[db-backup] could not restrict permissions on ${target} — it may be readable by other local accounts`);
  }
}

// Windows refuses a rename over a file that another process holds open for a
// moment (antivirus, the search indexer, a sync client): EPERM, EBUSY or
// EACCES. The lock is short, so the rename is tried again a few times.
const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_ATTEMPTS = 5;
const RENAME_RETRY_DELAY_MS = 100;

/** Test seam: the wait between rename attempts. */
export const _renameRetry = { delay: (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)) };

/**
 * Replace `target` with `payload` so that a crash or a full disk mid-write
 * never leaves a partial file there (#2239). The backup is usually the only
 * copy: written in place, a truncated blob replaced the last good one and
 * failed to decrypt at the next restore.
 *
 * The temp file is created beside the target, not in os.tmpdir(): a rename is
 * only atomic within one volume, and a backup path is often a NAS or another
 * disk. It is fsynced before the rename so the rename cannot land ahead of the
 * data. On any failure the temp file is removed and the old backup stays.
 */
async function writeFileAtomic(target: string, payload: Buffer): Promise<void> {
  const dir = path.dirname(path.resolve(target));
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `${path.basename(target)}.tmp-${crypto.randomBytes(6).toString('hex')}`);
  try {
    // Encrypted, but not therefore safe to leave world-readable: the key is
    // LIBREPOOL_DB_BACKUP_KEY or ENCRYPTION_KEY, which on a normal install sits
    // in a .env file on the same host. The mode covers POSIX; restrictToOwner
    // covers Windows, where the mode argument is a no-op. The temp file is
    // hardened before it takes the target's place, so the blob is never
    // readable by others, and the rename keeps its permissions.
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      let written = 0;
      while (written < payload.length) {
        written += fs.writeSync(fd, payload, written, payload.length - written);
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    restrictToOwner(tmp);
    for (let attempt = 1; ; attempt++) {
      try {
        fs.renameSync(tmp, target);
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (attempt >= RENAME_ATTEMPTS || !code || !RENAME_RETRY_CODES.has(code)) throw err;
        await _renameRetry.delay(RENAME_RETRY_DELAY_MS * attempt);
      }
    }
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw err;
  }
  // Persist the rename itself. POSIX only: Windows cannot open a directory
  // this way, and NTFS journals the rename.
  if (process.platform !== 'win32') {
    try {
      const dirFd = fs.openSync(dir, 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch { /* some filesystems refuse a directory fsync; the data is already safe */ }
  }
}

// Set when this process found no backup at boot and so started on an empty
// database. "No backup" can be temporary — a NAS mounted after the server, an
// HTTP target answering 404 for a moment — so until the process restarts it
// overwrites only what it uploaded itself (hash below), never a backup that
// appears at the target later.
let bootedWithoutBackup = false;
let lastUploadedSha256: string | null = null;
// Hash of the plaintext snapshot that produced the last successful upload,
// plus its target. Encryption uses a fresh IV every time so the ciphertext
// hash cannot recognise an unchanged database; this one lets the pump skip
// re-reading, re-compressing and re-uploading it.
let lastUploadedPlainSha256: string | null = null;
let lastUploadedTarget: string | null = null;

const sha256 = (buf: Buffer) => crypto.createHash('sha256').update(buf).digest('hex');

async function sha256File(filePath: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

/** Test hook: forget the boot state between cases. */
export function _resetDbBackupStateForTesting(): void {
  bootedWithoutBackup = false;
  lastUploadedSha256 = null;
  lastUploadedPlainSha256 = null;
  lastUploadedTarget = null;
}

export async function restoreDbBackupIfNeeded(dbPath = getDefaultDbPath()): Promise<DbBackupResult> {
  const target = backupTarget();
  if (!target) return { ok: true, skipped: 'not configured' };
  if (dbPath === ':memory:') return { ok: true, target, skipped: 'memory database' };
  if (fs.existsSync(dbPath) && fs.statSync(dbPath).size > 0) return { ok: true, target, skipped: 'database already exists' };

  const payload = await readTarget(target);
  if (!payload || payload.length === 0) {
    bootedWithoutBackup = true;
    return { ok: true, target, skipped: 'no backup found' };
  }

  let restored: Buffer;
  try {
    restored = gunzipSync(decryptBackup(payload));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`could not restore SQLite backup from ${target}: ${detail}`);
  }

  // This is the decrypted database — provider keys and the dashboard password
  // hash in the clear. connectDb hardens it too, but that is a later call and
  // sometimes a later process; the file must not be readable in between.
  // Written through a unique owner-only temp file beside it, fsynced, and
  // renamed into place: a crash mid-write must not leave a partial file, which
  // the size check above would then take for a real database and never restore
  // over again (#587).
  await writeFileAtomic(dbPath, restored);
  if (!restrictToOwner(dbPath)) {
    console.warn(`[db-backup] could not restrict permissions on the restored database at ${dbPath}`);
  }
  console.log(`[db-backup] restored ${restored.length} bytes from ${target}`);
  return { ok: true, target, bytes: restored.length, restored: true };
}

export async function backupDbNow(db: Db, dbPath = getDefaultDbPath()): Promise<DbBackupResult> {
  const target = backupTarget();
  if (!target) return { ok: true, skipped: 'not configured' };
  if (dbPath === ':memory:') return { ok: true, target, skipped: 'memory database' };
  if (!fs.existsSync(dbPath)) return { ok: false, target, skipped: 'database file missing' };

  if (bootedWithoutBackup) {
    const existing = await readTarget(target);
    if (existing && existing.length > 0 && sha256(existing) !== lastUploadedSha256) {
      console.warn(`[db-backup] a backup this server did not write is now at ${target} (it started empty because none was found at boot). Not overwriting it: restart the server to restore from it.`);
      return { ok: false, target, skipped: 'foreign backup at target' };
    }
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-backup-'));
  try {
    // Snapshot through SQLite's online backup API when the driver exposes it:
    // copying the main file after a best-effort checkpoint loses commits still
    // in the WAL when a reader keeps the checkpoint busy (#310). Adapters
    // without backup() keep the checkpoint path but fail loudly on a busy result
    // instead of silently uploading a stale main file.
    const snapshotPath = path.join(tmpDir, 'snapshot.db');
    if (typeof db.backup === 'function') {
      await Promise.resolve(db.backup(snapshotPath));
      restrictToOwner(snapshotPath);
    } else {
      let checkpoint: unknown;
      try {
        checkpoint = db.pragma('wal_checkpoint(TRUNCATE)');
      } catch (err) {
        throw new Error(`could not checkpoint WAL for backup: ${err instanceof Error ? err.message : String(err)}`);
      }
      const row = Array.isArray(checkpoint) ? checkpoint[0] : checkpoint;
      if (row && typeof row === 'object' && 'busy' in row && Number((row as { busy?: unknown }).busy) !== 0) {
        throw new Error('could not checkpoint WAL for backup: database is busy');
      }
      await fs.promises.copyFile(dbPath, snapshotPath);
      restrictToOwner(snapshotPath);
    }

    const plainBytes = fs.statSync(snapshotPath).size;
    const plainSha256 = await sha256File(snapshotPath);
    if (plainSha256 === lastUploadedPlainSha256 && target === lastUploadedTarget) {
      return { ok: true, target, skipped: 'unchanged' };
    }

    // Compress and encrypt off the main thread's synchronous path, one stream
    // at a time, rather than holding plain + gzip + ciphertext in memory.
    const gzPath = path.join(tmpDir, 'snapshot.gz');
    await pipeline(
      fs.createReadStream(snapshotPath),
      createGzip(),
      fs.createWriteStream(gzPath, { mode: 0o600 }),
    );
    const encPath = path.join(tmpDir, 'snapshot.enc');
    await encryptBackupFile(gzPath, encPath);
    const payload = await fs.promises.readFile(encPath);

    await writeTarget(target, payload);
    lastUploadedSha256 = sha256(payload);
    lastUploadedPlainSha256 = plainSha256;
    lastUploadedTarget = target;
    console.log(`[db-backup] uploaded ${plainBytes} bytes to ${target}`);
    return { ok: true, target, bytes: plainBytes };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

export function startDbBackupPump(db: Db, scheduler: Scheduler, dbPath = getDefaultDbPath()): (() => void) | null {
  if (!backupTarget()) return null;
  const run = () => {
    void backupDbNow(db, dbPath).catch(err => {
      console.warn(`[db-backup] ${err instanceof Error ? err.message : err}`);
    });
  };
  run();
  return scheduler.every(backupIntervalMs(), run);
}
