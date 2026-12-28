/**
 * License store — SQLite-backed (Node's built-in `node:sqlite`).
 *
 * Durable store for a small feed service: a single SQLite file (WAL mode),
 * keyed lookups, and an append-only audit trail. Zero new dependencies —
 * `node:sqlite` ships with Node (unflagged since 22.13.0 / 23.4.0) and
 * `@types/node` already covers it, so the `engines` floor moves from
 * `>=20.18.0` to `>=22.13.0` (see catalog/docs/license-store.md).
 *
 * Keys are stored ONLY as SHA-256 hashes, never in plaintext, so a leaked
 * store file does not leak usable keys. License keys are issued by the
 * Stripe checkout flow (see stripe.ts); this store only records and
 * validates them.
 *
 * Key format: `lp_` + 32 random bytes, base64url (43 chars).
 *
 * The store file lives at CATALOG_LICENSE_DB_PATH (default
 * `./data/licenses.db` — set in src/index.ts). The file is created on
 * first use; its `-wal` / `-shm` sidecars live next to it. If the path
 * still holds the legacy JSON store, the constructor refuses to open it
 * and points at the migration script instead of silently corrupting it.
 *
 * Audit trail (`license_events`): every state transition is appended —
 * `issue` on issue(), `activate` / `cancel` / `expire` / `refund` on
 * setStatus() / updateBySubscription() when the status moves to that
 * value, `update` on a subscription patch with no status change, `import`
 * on rows brought in by scripts/migrate-licenses.ts. `activate()` /
 * `check()` are read-only validations and are NOT audited — they run on
 * every catalog fetch, so logging them would flood the table. The audited
 * `activate` event is the status transition back to `active`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  LicenseActivation,
  LicensePlan,
  LicenseStatus,
  LicenseStatusValue,
} from './types.ts';

export interface LicenseRecord {
  keyHash: string;
  plan: LicensePlan;
  status: LicenseStatusValue;
  expiresAt: string;
  createdAt: string;
  cancelAtPeriodEnd?: boolean;
  /** Stripe customer/subscription ids, when issued through checkout. */
  stripeCustomerId?: string;
  stripeSubscriptionId?: string;
  /** Unix seconds of the newest Stripe webhook event applied to this license. */
  lastStripeEventCreated?: number;
}

/** Event names recorded in the append-only `license_events` audit table. */
export type LicenseEventName =
  'issue' | 'activate' | 'cancel' | 'expire' | 'refund' | 'update' | 'import';

/**
 * The store schema, shared with scripts/migrate-licenses.ts so the
 * migration creates exactly the tables this store expects.
 */
export const LICENSE_STORE_SCHEMA = `
CREATE TABLE IF NOT EXISTS licenses (
  key_hash TEXT PRIMARY KEY,
  plan TEXT NOT NULL,
  status TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  last_stripe_event_created INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_licenses_stripe_subscription_id
  ON licenses (stripe_subscription_id)
  WHERE stripe_subscription_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_licenses_stripe_customer_id
  ON licenses (stripe_customer_id);
CREATE TABLE IF NOT EXISTS pending_subscription_patches (
  stripe_subscription_id TEXT PRIMARY KEY,
  status TEXT,
  cancel_at_period_end INTEGER,
  expires_at TEXT,
  last_stripe_event_created INTEGER
);
CREATE TABLE IF NOT EXISTS license_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key_hash TEXT NOT NULL,
  event TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_license_events_key_hash
  ON license_events (key_hash);
`;

interface LicenseRow {
  key_hash: string;
  plan: string;
  status: string;
  expires_at: string;
  created_at: string;
  cancel_at_period_end: number;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  last_stripe_event_created: number | null;
}

interface SubscriptionPatch {
  status?: LicenseStatusValue;
  cancelAtPeriodEnd?: boolean;
  expiresAt?: string;
  eventCreated?: number;
}

interface PendingSubscriptionPatchRow {
  stripe_subscription_id: string;
  status: string | null;
  cancel_at_period_end: number | null;
  expires_at: string | null;
  last_stripe_event_created: number | null;
}

function statusToEvent(status: LicenseStatusValue): LicenseEventName {
  switch (status) {
    case 'active':
      return 'activate';
    case 'canceled':
      return 'cancel';
    case 'expired':
      return 'expire';
    case 'refunded':
      return 'refund';
  }
}

/**
 * Apply the store schema, upgrading older databases in place.
 *
 * Two pre-#146 states need handling before LICENSE_STORE_SCHEMA can run:
 * - duplicate stripe_subscription_id rows would make the unique partial index
 *   fail to create, so collapse each subscription to its earliest row (which
 *   keeps the same row findByStripeSubscriptionId() already resolved). The
 *   removed duplicates become unknown_key, so a leaked second key is revoked.
 * - the old non-unique index reused the same name, so CREATE UNIQUE INDEX IF
 *   NOT EXISTS would silently leave it non-unique; drop that index first.
 *
 * Shared with scripts/migrate-licenses.ts so the migration creates the exact
 * schema this store expects (including the #676 watermark backfill).
 */
export function ensureLicenseStoreSchema(db: DatabaseSync): void {
  const hasLicenses = !!db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name = 'licenses'",
    )
    .get();
  if (hasLicenses) {
    const before = db
      .prepare('PRAGMA table_info(licenses)')
      .all() as unknown as Array<{ name: string }>;
    if (before.some((column) => column.name === 'stripe_subscription_id')) {
      const removed = db
        .prepare(
          `
        DELETE FROM licenses
        WHERE stripe_subscription_id IS NOT NULL
          AND rowid NOT IN (
            SELECT MIN(rowid)
            FROM licenses
            WHERE stripe_subscription_id IS NOT NULL
            GROUP BY stripe_subscription_id
          )
      `,
        )
        .run();
      if (Number(removed.changes) > 0) {
        console.warn(
          `[catalog] license store: removed ${removed.changes} duplicate license row(s) sharing a Stripe subscription id before creating the unique index.`,
        );
      }
    }
    const existingIndex = db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_licenses_stripe_subscription_id'",
      )
      .get() as { sql: string | null } | undefined;
    if (
      existingIndex &&
      !/^\s*CREATE\s+UNIQUE\s+INDEX\b/i.test(existingIndex.sql ?? '')
    ) {
      db.exec('DROP INDEX idx_licenses_stripe_subscription_id');
    }
  }

  db.exec(LICENSE_STORE_SCHEMA);

  // CREATE TABLE IF NOT EXISTS does not add columns to an existing store,
  // so backfill the webhook watermark column from older files (#676).
  const columns = db
    .prepare('PRAGMA table_info(licenses)')
    .all() as unknown as Array<{ name: string }>;
  if (!columns.some((column) => column.name === 'last_stripe_event_created')) {
    db.exec(
      'ALTER TABLE licenses ADD COLUMN last_stripe_event_created INTEGER',
    );
  }
}

export function hashKey(key: string): string {
  return crypto.createHash('sha256').update(key.trim()).digest('hex');
}

export function generateLicenseKey(): string {
  return `lp_${crypto.randomBytes(32).toString('base64url')}`;
}

export class LicenseStore {
  private db: DatabaseSync;
  private filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    // Refuse to open the legacy JSON store as a database: a JSON file at
    // this path means the operator has not migrated yet. Point at the
    // migration script instead of letting SQLite throw a bare error (or
    // worse, overwriting the backup).
    if (fs.existsSync(filePath) && fs.statSync(filePath).size > 0) {
      const fd = fs.openSync(filePath, 'r');
      try {
        const buf = Buffer.alloc(1024);
        const n = fs.readSync(fd, buf, 0, 1024, 0);
        const head = buf.subarray(0, n).toString('utf8').trimStart();
        if (head.startsWith('[') || head.startsWith('{')) {
          throw new Error(
            `License store at ${filePath} looks like the legacy JSON store, not a SQLite database. ` +
              `Migrate it first (the JSON file is left untouched as a backup): ` +
              `node scripts/migrate-licenses.ts --from ${filePath} --to ./data/licenses.db, ` +
              `then point CATALOG_LICENSE_DB_PATH at the .db file.`,
          );
        }
      } finally {
        fs.closeSync(fd);
      }
    }
    this.db = new DatabaseSync(filePath);
    try {
      // WAL: readers never block the writer (the HTTP handler and a
      // webhook/ops process may hold separate connections), and a crash
      // cannot tear a half-written row. FULL synchronous keeps the
      // durability the old atomic-rename JSON store had.
      this.db.exec(
        'PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;',
      );
      ensureLicenseStoreSchema(this.db);
    } catch (err) {
      if (err instanceof Error && /file is not a database/i.test(err.message)) {
        throw new Error(
          `License store at ${filePath} is not a SQLite database — it may be the legacy JSON store. ` +
            `Migrate it first: node scripts/migrate-licenses.ts --from ${filePath} --to ./data/licenses.db.`,
        );
      }
      throw err;
    }
  }

  private inTransaction(fn: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      fn();
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Rollback failing means the connection is already unusable;
        // surface the original error.
      }
      throw err;
    }
  }

  private rowToRecord(row: LicenseRow): LicenseRecord {
    return {
      keyHash: row.key_hash,
      plan: row.plan as LicensePlan,
      status: row.status as LicenseStatusValue,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      ...(row.cancel_at_period_end === 1 ? { cancelAtPeriodEnd: true } : {}),
      ...(row.stripe_customer_id !== null
        ? { stripeCustomerId: row.stripe_customer_id }
        : {}),
      ...(row.stripe_subscription_id !== null
        ? { stripeSubscriptionId: row.stripe_subscription_id }
        : {}),
      ...(row.last_stripe_event_created !== null
        ? { lastStripeEventCreated: row.last_stripe_event_created }
        : {}),
    };
  }

  private findByHash(keyHash: string): LicenseRecord | null {
    const row = this.db
      .prepare('SELECT * FROM licenses WHERE key_hash = ?')
      .get(keyHash) as unknown as LicenseRow | undefined;
    return row ? this.rowToRecord(row) : null;
  }

  private audit(
    keyHash: string,
    event: LicenseEventName,
    detail?: string,
  ): void {
    this.db
      .prepare(
        'INSERT INTO license_events (key_hash, event, detail, created_at) VALUES (?, ?, ?, ?)',
      )
      .run(keyHash, event, detail ?? null, new Date().toISOString());
  }

  /**
   * Insert one license atomically. The partial unique index on
   * stripe_subscription_id decides a subscription race: the winning insert
   * gets changes=1, a duplicate delivery gets changes=0 and must not audit,
   * consume a pending subscription patch or send a key.
   */
  private insertLicense(opts: {
    stripeCustomerId?: string;
    stripeSubscriptionId?: string;
    expiresAt?: string;
  }): {
    key: string;
    record: LicenseRecord;
    inserted: boolean;
  } {
    const key = generateLicenseKey();
    const now = new Date();
    const expires =
      opts.expiresAt ??
      new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000).toISOString();
    const record: LicenseRecord = {
      keyHash: hashKey(key),
      plan: 'annual',
      status: 'active',
      expiresAt: expires,
      createdAt: now.toISOString(),
      ...(opts.stripeCustomerId
        ? { stripeCustomerId: opts.stripeCustomerId }
        : {}),
      ...(opts.stripeSubscriptionId
        ? { stripeSubscriptionId: opts.stripeSubscriptionId }
        : {}),
    };
    let inserted = false;
    this.inTransaction(() => {
      const result = this.db
        .prepare(
          'INSERT INTO licenses (key_hash, plan, status, expires_at, created_at, cancel_at_period_end, stripe_customer_id, stripe_subscription_id) ' +
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?) ' +
            'ON CONFLICT (stripe_subscription_id) WHERE stripe_subscription_id IS NOT NULL DO NOTHING',
        )
        .run(
          record.keyHash,
          record.plan,
          record.status,
          record.expiresAt,
          record.createdAt,
          0,
          record.stripeCustomerId ?? null,
          record.stripeSubscriptionId ?? null,
        );
      if (Number(result.changes) !== 1) return;
      inserted = true;
      this.audit(record.keyHash, 'issue');
      // #371: a subscription.updated/deleted event may have raced the
      // checkout handler's subscription retrieve. Apply the saved patch in
      // the same transaction that inserts the row, so issuance cannot
      // overwrite a cancellation that arrived first.
      if (opts.stripeSubscriptionId) {
        const pending = this.getPendingSubscriptionPatch(
          opts.stripeSubscriptionId,
        );
        if (pending) {
          const beforeStatus = record.status;
          const beforeExpires = record.expiresAt;
          const beforeCancel = record.cancelAtPeriodEnd === true;
          const beforeWatermark = record.lastStripeEventCreated;
          this.applyPendingSubscriptionPatch(record, pending);
          this.db
            .prepare(
              'UPDATE licenses SET status = ?, expires_at = ?, cancel_at_period_end = ?, last_stripe_event_created = ? WHERE key_hash = ?',
            )
            .run(
              record.status,
              record.expiresAt,
              record.cancelAtPeriodEnd ? 1 : 0,
              record.lastStripeEventCreated ?? null,
              record.keyHash,
            );
          this.db
            .prepare(
              'DELETE FROM pending_subscription_patches WHERE stripe_subscription_id = ?',
            )
            .run(opts.stripeSubscriptionId);
          if (record.status !== beforeStatus) {
            this.audit(
              record.keyHash,
              statusToEvent(record.status),
              JSON.stringify({ pendingSubscriptionPatch: true }),
            );
          } else if (
            record.expiresAt !== beforeExpires ||
            (record.cancelAtPeriodEnd === true) !== beforeCancel ||
            record.lastStripeEventCreated !== beforeWatermark
          ) {
            this.audit(
              record.keyHash,
              'update',
              JSON.stringify({ pendingSubscriptionPatch: true }),
            );
          }
        }
      }
    });
    return { key, record, inserted };
  }

  /** Issue a new annual license (1 year from now). Returns the plaintext key
   *  ONCE — the caller must deliver it to the buyer (purchase email) and
   *  never store it again. Throws when the subscription already has a
   *  license; the Stripe handler uses issueForSubscription() to treat that
   *  as a duplicate delivery. */
  issue(
    opts: {
      stripeCustomerId?: string;
      stripeSubscriptionId?: string;
      expiresAt?: string;
    } = {},
  ): { key: string; record: LicenseRecord } {
    const result = this.insertLicense(opts);
    if (!result.inserted) {
      throw new Error(
        `license already exists for stripe subscription ${opts.stripeSubscriptionId}`,
      );
    }
    return { key: result.key, record: result.record };
  }

  /** Atomic checkout issuance: returns null when another delivery already
   *  issued a license for the subscription (#146) — no key, no audit, no
   *  pending-patch consumption. */
  issueForSubscription(opts: {
    stripeCustomerId?: string;
    stripeSubscriptionId: string;
    expiresAt?: string;
  }): { key: string; record: LicenseRecord } | null {
    const result = this.insertLicense(opts);
    return result.inserted ? { key: result.key, record: result.record } : null;
  }

  find(key: string): LicenseRecord | null {
    // SQLite is the shared store: every query reads committed data, so a
    // key issued by another process (e.g. the Stripe webhook handler) is
    // visible immediately with no re-read dance.
    return this.findByHash(hashKey(key));
  }

  /** Test/ops helper: insert a record with a known key. Upserts; writes no
   *  audit event (it is a test fixture, not a real transition). */
  insertForTest(key: string, record: Omit<LicenseRecord, 'keyHash'>): void {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO licenses (key_hash, plan, status, expires_at, created_at, cancel_at_period_end, stripe_customer_id, stripe_subscription_id) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        hashKey(key),
        record.plan,
        record.status,
        record.expiresAt,
        record.createdAt,
        record.cancelAtPeriodEnd ? 1 : 0,
        record.stripeCustomerId ?? null,
        record.stripeSubscriptionId ?? null,
      );
  }

  setStatus(key: string, status: LicenseStatusValue): boolean {
    const rec = this.find(key);
    if (!rec) return false;
    this.inTransaction(() => {
      this.db
        .prepare('UPDATE licenses SET status = ? WHERE key_hash = ?')
        .run(status, rec.keyHash);
      this.audit(rec.keyHash, statusToEvent(status));
    });
    return true;
  }

  activate(key: string): LicenseActivation {
    const rec = this.find(key);
    if (!rec)
      return {
        valid: false,
        plan: null,
        status: null,
        expiresAt: null,
        reason: 'unknown_key',
      };
    if (rec.status === 'canceled')
      return {
        valid: false,
        plan: rec.plan,
        status: 'canceled',
        expiresAt: rec.expiresAt,
        reason: 'canceled',
      };
    if (rec.status === 'refunded')
      return {
        valid: false,
        plan: rec.plan,
        status: 'refunded',
        expiresAt: rec.expiresAt,
        reason: 'refunded',
      };
    const expiresMs = Date.parse(rec.expiresAt);
    if (
      rec.status === 'expired' ||
      !Number.isFinite(expiresMs) ||
      expiresMs <= Date.now()
    ) {
      return {
        valid: false,
        plan: rec.plan,
        status: 'expired',
        expiresAt: rec.expiresAt,
        reason: 'expired',
      };
    }
    return {
      valid: true,
      plan: rec.plan,
      status: 'active',
      expiresAt: rec.expiresAt,
    };
  }

  check(key: string): LicenseStatus {
    const base: LicenseStatus = {
      valid: false,
      plan: null,
      status: null,
      expiresAt: null,
      checkedAtMs: Date.now(),
    };
    const rec = this.find(key);
    if (!rec) return { ...base, reason: 'unknown_key' };
    const activation = this.activate(key);
    return {
      valid: activation.valid,
      plan: activation.plan,
      status: activation.status,
      expiresAt: activation.expiresAt,
      ...(rec.cancelAtPeriodEnd ? { cancelAtPeriodEnd: true } : {}),
      ...(activation.reason ? { reason: activation.reason } : {}),
      checkedAtMs: Date.now(),
    };
  }

  /** Stripe webhook lookup: the license issued for a subscription. */
  findByStripeSubscriptionId(subscriptionId: string): LicenseRecord | null {
    const row = this.db
      .prepare(
        'SELECT * FROM licenses WHERE stripe_subscription_id = ? LIMIT 1',
      )
      .get(subscriptionId) as unknown as LicenseRow | undefined;
    return row ? this.rowToRecord(row) : null;
  }

  /** Stripe webhook lookup: the most recently issued license for a
   *  customer (a customer re-subscribing gets a fresh key; insertion
   *  order — `rowid` — is the recency signal, since `created_at` only
   *  has millisecond resolution and two issues can share a timestamp). */
  findByStripeCustomerId(customerId: string): LicenseRecord | null {
    const row = this.db
      .prepare(
        'SELECT * FROM licenses WHERE stripe_customer_id = ? ORDER BY rowid DESC LIMIT 1',
      )
      .get(customerId) as unknown as LicenseRow | undefined;
    return row ? this.rowToRecord(row) : null;
  }

  private getPendingSubscriptionPatch(
    subscriptionId: string,
  ): PendingSubscriptionPatchRow | null {
    const row = this.db
      .prepare(
        'SELECT * FROM pending_subscription_patches WHERE stripe_subscription_id = ?',
      )
      .get(subscriptionId) as unknown as
      PendingSubscriptionPatchRow | undefined;
    return row ?? null;
  }

  /** Persist a subscription patch for a license that has not been issued yet
   *  (#371). Newer event timestamps win; terminal states cannot be revived by
   *  an older/late active update, mirroring updateBySubscription(). A
   *  same-second tie applies only for a transition to a terminal status,
   *  since Stripe's `created` has 1-second resolution (#1188). */
  private mergePendingSubscriptionPatch(
    subscriptionId: string,
    patch: SubscriptionPatch,
  ): void {
    const existing = this.getPendingSubscriptionPatch(subscriptionId);
    if (existing) {
      const existingCreated = existing.last_stripe_event_created;
      const existingStatus = existing.status as LicenseStatusValue | null;
      const terminal =
        existingStatus === 'canceled' ||
        existingStatus === 'refunded' ||
        existingStatus === 'expired';
      if (terminal && patch.status === 'active') return;
      const incomingTerminal =
        patch.status === 'canceled' ||
        patch.status === 'refunded' ||
        patch.status === 'expired';
      if (
        patch.eventCreated !== undefined &&
        existingCreated !== null &&
        (patch.eventCreated < existingCreated ||
          (patch.eventCreated === existingCreated &&
            (terminal || !incomingTerminal)))
      ) {
        return;
      }
      const status = patch.status ?? existingStatus;
      const cancelAtPeriodEnd =
        patch.cancelAtPeriodEnd !== undefined
          ? patch.cancelAtPeriodEnd
            ? 1
            : 0
          : existing.cancel_at_period_end;
      const expiresAt = patch.expiresAt ?? existing.expires_at;
      const eventCreated = patch.eventCreated ?? existingCreated;
      this.db
        .prepare(
          'UPDATE pending_subscription_patches SET status = ?, cancel_at_period_end = ?, expires_at = ?, last_stripe_event_created = ? WHERE stripe_subscription_id = ?',
        )
        .run(
          status,
          cancelAtPeriodEnd,
          expiresAt,
          eventCreated,
          subscriptionId,
        );
      return;
    }
    this.db
      .prepare(
        'INSERT INTO pending_subscription_patches (stripe_subscription_id, status, cancel_at_period_end, expires_at, last_stripe_event_created) VALUES (?, ?, ?, ?, ?)',
      )
      .run(
        subscriptionId,
        patch.status ?? null,
        patch.cancelAtPeriodEnd === undefined
          ? null
          : patch.cancelAtPeriodEnd
            ? 1
            : 0,
        patch.expiresAt ?? null,
        patch.eventCreated ?? null,
      );
  }

  private applyPendingSubscriptionPatch(
    record: LicenseRecord,
    pending: PendingSubscriptionPatchRow,
  ): void {
    if (pending.status !== null)
      record.status = pending.status as LicenseStatusValue;
    if (pending.cancel_at_period_end !== null) {
      if (pending.cancel_at_period_end === 1) record.cancelAtPeriodEnd = true;
      else delete record.cancelAtPeriodEnd;
    }
    if (pending.expires_at !== null) record.expiresAt = pending.expires_at;
    if (pending.last_stripe_event_created !== null)
      record.lastStripeEventCreated = pending.last_stripe_event_created;
  }

  /**
   * Stripe webhook update: apply a subscription change to the license
   * issued for it and append an audit event. Only the fields present in
   * `patch` change; an empty patch is a no-op. Returns false when no
   * license matches the subscription id yet.
   *
   * When no license exists yet, the patch is persisted in
   * pending_subscription_patches and consumed by issue() if the checkout
   * flow issues that subscription later (#371). This closes the race where
   * customer.subscription.updated/deleted arrives while the checkout
   * handler is awaiting the subscription retrieve.
   *
   * Terminal licenses (canceled/refunded/expired) cannot be moved back to
   * active by a late subscription.updated (#676), and when `eventCreated`
   * is supplied (the Stripe event's Unix-seconds `created`) events older
   * than the stored watermark are ignored so an out-of-order delivery
   * cannot regress expiry/flags. An event from the *same second* as the
   * watermark applies only when it moves the license to a terminal state:
   * `created` has 1-second resolution, so a cancel-at-period-end
   * `updated` and the `deleted` that follows it in the same second share
   * a timestamp, and the cancellation must not be dropped (#1188).
   */
  updateBySubscription(
    subscriptionId: string,
    patch: SubscriptionPatch,
  ): boolean {
    let matched = false;
    this.inTransaction(() => {
      const rec = this.findByStripeSubscriptionId(subscriptionId);
      if (!rec) {
        this.mergePendingSubscriptionPatch(subscriptionId, patch);
        return;
      }
      matched = true;

      // A canceled/refunded/expired license is terminal for this subscription:
      // a genuine re-subscription arrives with a new subscription id.
      const terminal =
        rec.status === 'canceled' ||
        rec.status === 'refunded' ||
        rec.status === 'expired';
      if (terminal && patch.status === 'active') return;
      // Stripe's event.created has 1-second resolution: a
      // customer.subscription.updated (active, cancel_at_period_end) and the
      // customer.subscription.deleted that follows it in the same second can
      // share a timestamp. A terminal transition must still apply on that
      // tie (#1188); any other same-second event is dropped like an older
      // one, so a stale delivery cannot regress expiry or flags.
      const incomingTerminal =
        patch.status === 'canceled' ||
        patch.status === 'refunded' ||
        patch.status === 'expired';
      if (
        patch.eventCreated !== undefined &&
        rec.lastStripeEventCreated !== undefined &&
        (patch.eventCreated < rec.lastStripeEventCreated ||
          (patch.eventCreated === rec.lastStripeEventCreated &&
            (terminal || !incomingTerminal)))
      ) {
        return;
      }

      const sets: string[] = [];
      const values: (string | number)[] = [];
      if (patch.status !== undefined) {
        sets.push('status = ?');
        values.push(patch.status);
      }
      if (patch.cancelAtPeriodEnd !== undefined) {
        sets.push('cancel_at_period_end = ?');
        values.push(patch.cancelAtPeriodEnd ? 1 : 0);
      }
      if (patch.expiresAt !== undefined) {
        sets.push('expires_at = ?');
        values.push(patch.expiresAt);
      }
      if (patch.eventCreated !== undefined) {
        sets.push('last_stripe_event_created = ?');
        values.push(patch.eventCreated);
      }
      if (sets.length === 0) return;
      const changed =
        patch.status !== undefined ||
        patch.cancelAtPeriodEnd !== undefined ||
        patch.expiresAt !== undefined;
      const event: LicenseEventName =
        patch.status !== undefined && patch.status !== rec.status
          ? statusToEvent(patch.status)
          : 'update';
      this.db
        .prepare(`UPDATE licenses SET ${sets.join(', ')} WHERE key_hash = ?`)
        .run(...values, rec.keyHash);
      if (changed) this.audit(rec.keyHash, event, JSON.stringify(patch));
    });
    return matched;
  }

  get size(): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM licenses')
      .get() as unknown as { n: number };
    return row.n;
  }

  /** Release the SQLite connection (short-lived callers like
   *  scripts/dev-full.mjs issue a dev license, then hand the DB to the
   *  feed process). Safe to call more than once. */
  close(): void {
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }
}
