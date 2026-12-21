import { getDb } from '../db/index.js';
import type { Scheduler } from '../lib/scheduler.js';
import { deleteOrphanAttachments } from './playground-attachments.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RETENTION_DAYS = 90;
const DEFAULT_MAX_ROWS = 100_000;
const PRUNE_INTERVAL_MS = 60_000;
// Hourly aggregate table. Pruned once a day on the same 60s tick, using the
// SAME age bound as the raw `requests` table (REQUEST_ANALYTICS_RETENTION_DAYS):
// the aggregate is the source of truth for the windowed totals, so pruning it
// sooner than the rows it summarizes silently shrinks the widest UI range. A
// hardcoded 30d did exactly that once the dashboard grew a 90d tab (and now an
// "all" range). The table is tiny either way (~2.2k rows for 90d).
const HOURLY_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
// Persisted server_logs (warn/error only — see the migration). Much shorter
// than the 90d analytics window: a week is well past the point where anyone is
// still debugging last Tuesday's provider outage, and unlike `requests` these
// rows carry no aggregate that would silently change if they were pruned.
const DEFAULT_SERVER_LOGS_RETENTION_DAYS = 7;
const DEFAULT_SERVER_LOGS_MAX_ROWS = 50_000;
// provider_quota_observations is the append-only audit trail behind
// provider_quota_state (which always holds the current reading). Nothing reads
// further back than the newest row per pool, so the history is diagnostics
// only — yet a busy install wrote ~15k rows a day and reached 470k rows in a
// month. Pruned on the daily gate: the delete is a range over created_at.
// A week / 50k rows (#1675): 200k rows with raw_json was ~130 MB of history
// nobody reads, and the cap is still far above the live pool count.
const DEFAULT_QUOTA_OBSERVATIONS_RETENTION_DAYS = 7;
const DEFAULT_QUOTA_OBSERVATIONS_MAX_ROWS = 50_000;
// search_requests (#1174) is the per-attempt web-search log behind the Search
// dashboard. Before this it was the one log with no bound at all: every agent
// web_search (up to 20 per request) appended a row forever. The widest UI
// window is 90d, so the default age bound matches the `requests` table.
const DEFAULT_SEARCH_RETENTION_DAYS = 90;
const DEFAULT_SEARCH_MAX_ROWS = 100_000;
// decision_requests (#1537) is the per-attempt decision-model log behind the
// Models → Decision page. Same shape as search_requests: an append-only
// attempt log whose only reader is a month-scoped count, so older rows are
// pure disk growth. Bounded like the search log.
const DEFAULT_DECISION_RETENTION_DAYS = 90;
const DEFAULT_DECISION_MAX_ROWS = 100_000;

type RetentionDb = ReturnType<typeof getDb>;

export interface RequestAnalyticsRetentionConfig {
  retentionDays: number;
  maxRows: number;
}

let nextPruneAtMs = 0;
let nextHourlyPruneAtMs = 0;
let nextQuotaObservationsPruneAtMs = 0;

// Ceilings for the retention knobs (#340): these exist to cap disk growth, so
// an absurd value (typo'd extra zeros) falls back to the default rather than
// effectively disabling the prune. 0 still means "that half off".
const MAX_RETENTION_DAYS = 3650;
const MAX_RETENTION_ROWS = 100_000_000;

function readNonNegativeInt(name: string, defaultValue: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return defaultValue;

  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > max) return defaultValue;
  return parsed;
}

function toSqliteTimestamp(date: Date): string {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

export function getRequestAnalyticsRetentionConfig(): RequestAnalyticsRetentionConfig {
  return {
    retentionDays: readNonNegativeInt('REQUEST_ANALYTICS_RETENTION_DAYS', DEFAULT_RETENTION_DAYS, MAX_RETENTION_DAYS),
    maxRows: readNonNegativeInt('REQUEST_ANALYTICS_MAX_ROWS', DEFAULT_MAX_ROWS, MAX_RETENTION_ROWS),
  };
}

export interface ServerLogRetentionConfig {
  retentionDays: number;
  maxRows: number;
}

/** Both knobs env-tunable, 0 on either disables that half. Same convention and
 *  same parser as the analytics pair above. */
export function getServerLogRetentionConfig(): ServerLogRetentionConfig {
  return {
    retentionDays: readNonNegativeInt('SERVER_LOGS_RETENTION_DAYS', DEFAULT_SERVER_LOGS_RETENTION_DAYS, MAX_RETENTION_DAYS),
    maxRows: readNonNegativeInt('SERVER_LOGS_MAX_ROWS', DEFAULT_SERVER_LOGS_MAX_ROWS, MAX_RETENTION_ROWS),
  };
}

export interface QuotaObservationRetentionConfig {
  retentionDays: number;
  maxRows: number;
}

/** Same env convention as the pairs above; 0 on either knob disables that half. */
export function getQuotaObservationRetentionConfig(): QuotaObservationRetentionConfig {
  return {
    retentionDays: readNonNegativeInt('QUOTA_OBSERVATIONS_RETENTION_DAYS', DEFAULT_QUOTA_OBSERVATIONS_RETENTION_DAYS, MAX_RETENTION_DAYS),
    maxRows: readNonNegativeInt('QUOTA_OBSERVATIONS_MAX_ROWS', DEFAULT_QUOTA_OBSERVATIONS_MAX_ROWS, MAX_RETENTION_ROWS),
  };
}

export interface SearchLogRetentionConfig {
  retentionDays: number;
  maxRows: number;
}

/** Same env convention as the pairs above; 0 on either knob disables that half. */
export function getSearchLogRetentionConfig(): SearchLogRetentionConfig {
  return {
    retentionDays: readNonNegativeInt('SEARCH_LOGS_RETENTION_DAYS', DEFAULT_SEARCH_RETENTION_DAYS, MAX_RETENTION_DAYS),
    maxRows: readNonNegativeInt('SEARCH_LOGS_MAX_ROWS', DEFAULT_SEARCH_MAX_ROWS, MAX_RETENTION_ROWS),
  };
}

export interface DecisionLogRetentionConfig {
  retentionDays: number;
  maxRows: number;
}

/** Same env convention as the pairs above; 0 on either knob disables that half. */
export function getDecisionLogRetentionConfig(): DecisionLogRetentionConfig {
  return {
    retentionDays: readNonNegativeInt('DECISION_LOGS_RETENTION_DAYS', DEFAULT_DECISION_RETENTION_DAYS, MAX_RETENTION_DAYS),
    maxRows: readNonNegativeInt('DECISION_LOGS_MAX_ROWS', DEFAULT_DECISION_MAX_ROWS, MAX_RETENTION_ROWS),
  };
}

// The first sweep on an install that predates the prune may face hundreds of
// thousands of rows; deleting them in one statement held the loop for ~4.5s on
// a 470k-row log. Work is chunked under a wall-clock budget instead, and a
// sweep that runs out of budget is resumed on the next 60s tick rather than
// tomorrow. The chunk is the smallest unit of stall: 20k rows took ~870ms on a
// 2-vCPU box under load, 5k keeps each tick near the budget.
const RETENTION_PRUNE_CHUNK = 5_000;
const RETENTION_PRUNE_BUDGET_MS = 250;
// Orphaned playground attachments are a safety net for rows left by older
// code (deletes/updates now clean their own references). A full scan can be
// expensive with large transcripts, so it runs once a day, chunked under the
// same wall-clock budget as the other retention sweeps, never on a request.
const ORPHAN_ATTACHMENTS_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

interface PruneBudget {
  deadline: number;
  exhausted: boolean;
}

function createPruneBudget(budgetMs: number): PruneBudget {
  return { deadline: Date.now() + budgetMs, exhausted: false };
}

/**
 * Run a `DELETE ... WHERE rowid IN (SELECT rowid ... LIMIT ?)` statement in
 * chunks until it finishes or the wall-clock budget runs out. Returns whether
 * the sweep finished; `done: false` means the caller should come back soon.
 */
function chunkedDelete(
  db: RetentionDb,
  sql: string,
  params: (chunk: number) => unknown[],
  budget: PruneBudget,
): { deleted: number; done: boolean } {
  if (budget.exhausted) return { deleted: 0, done: false };
  const statement = db.prepare(sql);
  let deleted = 0;
  for (;;) {
    const changes = statement.run(...params(RETENTION_PRUNE_CHUNK)).changes;
    deleted += changes;
    if (changes < RETENTION_PRUNE_CHUNK) return { deleted, done: true };
    if (Date.now() >= budget.deadline) {
      budget.exhausted = true;
      return { deleted, done: false };
    }
  }
}

function pruneQuotaObservationsSweep(
  db: RetentionDb,
  nowMs: number,
  budget: PruneBudget,
): { deleted: number; done: boolean } {
  const hasTable = !!db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='provider_quota_observations'")
    .get();
  if (!hasTable) return { deleted: 0, done: true };

  const { retentionDays, maxRows } = getQuotaObservationRetentionConfig();
  let deleted = 0;
  let done = true;

  if (retentionDays > 0) {
    const cutoff = toSqliteTimestamp(new Date(nowMs - retentionDays * DAY_MS));
    const sweep = chunkedDelete(db, `
      DELETE FROM provider_quota_observations
      WHERE rowid IN (
        SELECT rowid FROM provider_quota_observations
        WHERE created_at < ?
        ORDER BY created_at ASC
        LIMIT ?
      )
    `, chunk => [cutoff, chunk], budget);
    deleted += sweep.deleted;
    done = done && sweep.done;
  }

  if (maxRows > 0) {
    const sweep = chunkedDelete(db, `
      DELETE FROM provider_quota_observations
      WHERE rowid IN (
        SELECT rowid
        FROM provider_quota_observations
        ORDER BY created_at DESC, rowid DESC
        LIMIT ? OFFSET ?
      )
    `, chunk => [chunk, maxRows], budget);
    deleted += sweep.deleted;
    done = done && sweep.done;
  }

  return { deleted, done };
}

/**
 * Age- and count-bound the provider quota observation log.
 *
 * provider_quota_state is the source of truth for "how much is left"; this
 * table only explains how it got there. Keeping the newest row per pool is
 * guaranteed by the count bound being far above the number of live pools.
 * created_at is SQLite datetime text, indexed since the 20260901_000002
 * migration, so both deletes are range/ordered walks, not scans. Guarded
 * against the table being absent for the same reason as the hourly prune.
 *
 * Returns how many rows went and whether the sweep finished; `done: false`
 * means the budget ran out and the caller should come back soon.
 */
export function pruneQuotaObservations(
  db: RetentionDb,
  nowMs: number,
  budgetMs = RETENTION_PRUNE_BUDGET_MS,
): { deleted: number; done: boolean } {
  return pruneQuotaObservationsSweep(db, nowMs, createPruneBudget(budgetMs));
}

function pruneServerLogsSweep(
  db: RetentionDb,
  nowMs: number,
  budget: PruneBudget,
): { deleted: number; done: boolean } {
  const hasTable = !!db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='server_logs'")
    .get();
  if (!hasTable) return { deleted: 0, done: true };

  const { retentionDays, maxRows } = getServerLogRetentionConfig();
  let deleted = 0;
  let done = true;

  if (retentionDays > 0) {
    const cutoff = nowMs - retentionDays * DAY_MS;
    const sweep = chunkedDelete(db, `
      DELETE FROM server_logs
      WHERE rowid IN (
        SELECT rowid FROM server_logs
        WHERE created_at_ms < ?
        ORDER BY created_at_ms ASC
        LIMIT ?
      )
    `, chunk => [cutoff, chunk], budget);
    deleted += sweep.deleted;
    done = done && sweep.done;
  }

  if (maxRows > 0) {
    const sweep = chunkedDelete(db, `
      DELETE FROM server_logs
      WHERE rowid IN (
        SELECT rowid
        FROM server_logs
        ORDER BY created_at_ms DESC, rowid DESC
        LIMIT ? OFFSET ?
      )
    `, chunk => [chunk, maxRows], budget);
    deleted += sweep.deleted;
    done = done && sweep.done;
  }

  return { deleted, done };
}

/**
 * Age- and count-bound the persisted warn/error log rows.
 *
 * Folded into the existing prune pass rather than given a timer of its own: a
 * second interval would be a second thing to start, stop, test and leak in
 * embedders, for a table that grows far slower than `requests` does.
 *
 * Guarded against the table being absent, exactly like the hourly aggregate
 * below — tests that open a DB before migrations run must not crash the prune
 * loop. Rows are deleted by created_at_ms, never by id: the id space is shared
 * with the in-memory ring and is not a timestamp.
 */
export function pruneServerLogs(
  db: RetentionDb,
  nowMs: number,
  budgetMs = RETENTION_PRUNE_BUDGET_MS,
): number {
  return pruneServerLogsSweep(db, nowMs, createPruneBudget(budgetMs)).deleted;
}

function pruneExpiredClaimsSweep(
  db: RetentionDb,
  nowMs: number,
  budget: PruneBudget,
): { deleted: number; done: boolean } {
  let deleted = 0;
  let done = true;
  for (const table of ['idempotency_claims', 'response_cache', 'sessions'] as const) {
    const present = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?")
      .get(table);
    if (!present) continue;
    const sweep = chunkedDelete(db, `
      DELETE FROM ${table}
      WHERE rowid IN (
        SELECT rowid FROM ${table}
        WHERE expires_at_ms <= ?
        LIMIT ?
      )
    `, chunk => [nowMs, chunk], budget);
    deleted += sweep.deleted;
    done = done && sweep.done;
  }
  return { deleted, done };
}

/**
 * Sweep expired rows from the short-lived replay stores and the session table.
 *
 * idempotency_claims and response_cache are write-once with a TTL that readers
 * already filter on (`expires_at_ms > now`), and both are indexed on
 * `expires_at_ms`. Neither had a sweeper: `storeIdempotencyResult` only deletes
 * expired rows for the SAME key hash it is about to overwrite, so a claim
 * whose hash never repeats — the common case, since clients send a fresh UUID
 * per request — sat in the DB forever with its full response JSON. A busy
 * install replaying Idempotency-Key traffic grew this table monotonically.
 * `response_cache` swept expired rows only at startup, so a long-running
 * server accumulated them between restarts too.
 *
 * `sessions` joins the sweep for the same reason (#1510-era retention series):
 * validateSession only deletes a row when its OWN token is checked again — and
 * an expired token is by definition never re-sent — while login mints a new
 * row per sign-in (30-day TTL). Desktop installs that mint a session on every
 * dashboard load leak one row per load. Expired rows are dead weight for every
 * reader (validateSession filters on expires_at_ms), so deleting them is safe.
 * sessions has no index on expires_at_ms; the delete is a scan of a table that
 * is at most a few hundred rows on any install, once per prune gate.
 *
 * The claims/cache deletes are plain index-range walks over `expires_at_ms`,
 * so cost scales with what is actually expired. Guarded against the tables
 * being absent the same way every other prune here is.
 */
export function pruneExpiredClaims(
  db: RetentionDb,
  nowMs: number,
  budgetMs = RETENTION_PRUNE_BUDGET_MS,
): number {
  return pruneExpiredClaimsSweep(db, nowMs, createPruneBudget(budgetMs)).deleted;
}

/**
 * Delete `budget_alerts_fired:<keyId>:<YYYY-MM>` settings rows once their month
 * has rolled over. Budget alerts re-arm by month and write one row per capped
 * key per month, but nothing ever removed old months — including rows for keys
 * that have since been deleted. Small, but unbounded across the life of an
 * install. The month suffix is the only timestamp these rows carry, so compare
 * it against the current UTC month (the same month budget-alerts.ts uses).
 * Malformed keys are left alone.
 */
function pruneBudgetAlertSettings(db: RetentionDb, nowMs: number): number {
  const hasSettings = !!db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='settings'")
    .get();
  if (!hasSettings) return 0;
  const currentMonth = new Date(nowMs).toISOString().slice(0, 7);
  const rows = db
    .prepare("SELECT key FROM settings WHERE key LIKE 'budget_alerts_fired:%'")
    .all() as { key: string }[];
  const del = db.prepare('DELETE FROM settings WHERE key = ?');
  let deleted = 0;
  for (const { key } of rows) {
    const match = /^budget_alerts_fired:\d+:(\d{4}-\d{2})$/.exec(key);
    if (match && match[1] < currentMonth) deleted += del.run(key).changes;
  }
  return deleted;
}

function pruneSearchLogsSweep(
  db: RetentionDb,
  nowMs: number,
  budget: PruneBudget,
): { deleted: number; done: boolean } {
  const hasTable = !!db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='search_requests'")
    .get();
  if (!hasTable) return { deleted: 0, done: true };

  const { retentionDays, maxRows } = getSearchLogRetentionConfig();
  let deleted = 0;
  let done = true;

  if (retentionDays > 0) {
    const cutoff = toSqliteTimestamp(new Date(nowMs - retentionDays * DAY_MS));
    const sweep = chunkedDelete(db, `
      DELETE FROM search_requests
      WHERE rowid IN (
        SELECT rowid FROM search_requests
        WHERE created_at < ?
        ORDER BY created_at ASC
        LIMIT ?
      )
    `, chunk => [cutoff, chunk], budget);
    deleted += sweep.deleted;
    done = done && sweep.done;
  }

  if (maxRows > 0) {
    const sweep = chunkedDelete(db, `
      DELETE FROM search_requests
      WHERE rowid IN (
        SELECT rowid
        FROM search_requests
        ORDER BY created_at DESC, id DESC
        LIMIT ? OFFSET ?
      )
    `, chunk => [chunk, maxRows], budget);
    deleted += sweep.deleted;
    done = done && sweep.done;
  }

  return { deleted, done };
}

/**
 * Age- and count-bound the web-search attempt log (#1174).
 *
 * Folded into the same 60s pass as the server logs. search_requests grew on
 * every agent web_search attempt with no prune of any kind; its analytics only
 * answer windows up to 90d ('all' included), so older rows are pure disk
 * growth. Guarded against the table being absent like every other prune here.
 */
export function pruneSearchLogs(
  db: RetentionDb,
  nowMs: number,
  budgetMs = RETENTION_PRUNE_BUDGET_MS,
): number {
  return pruneSearchLogsSweep(db, nowMs, createPruneBudget(budgetMs)).deleted;
}

function pruneDecisionLogsSweep(
  db: RetentionDb,
  nowMs: number,
  budget: PruneBudget,
): { deleted: number; done: boolean } {
  const hasTable = !!db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='decision_requests'")
    .get();
  if (!hasTable) return { deleted: 0, done: true };

  const { retentionDays, maxRows } = getDecisionLogRetentionConfig();
  let deleted = 0;
  let done = true;

  if (retentionDays > 0) {
    const cutoff = toSqliteTimestamp(new Date(nowMs - retentionDays * DAY_MS));
    const sweep = chunkedDelete(db, `
      DELETE FROM decision_requests
      WHERE rowid IN (
        SELECT rowid FROM decision_requests
        WHERE created_at < ?
        ORDER BY created_at ASC
        LIMIT ?
      )
    `, chunk => [cutoff, chunk], budget);
    deleted += sweep.deleted;
    done = done && sweep.done;
  }

  if (maxRows > 0) {
    const sweep = chunkedDelete(db, `
      DELETE FROM decision_requests
      WHERE rowid IN (
        SELECT rowid
        FROM decision_requests
        ORDER BY created_at DESC, id DESC
        LIMIT ? OFFSET ?
      )
    `, chunk => [chunk, maxRows], budget);
    deleted += sweep.deleted;
    done = done && sweep.done;
  }

  return { deleted, done };
}

/**
 * Age- and count-bound the decision-model attempt log (#1537).
 *
 * decision_requests grew on every POST /v1/decisions attempt (and every failed
 * one — a cooling-down key still logs) with no prune of any kind. Its only
 * reader is the month-scoped count on the Decision page, so the 90d default
 * matches the other attempt logs. Guarded against the table being absent like
 * every other prune here.
 */
export function pruneDecisionLogs(
  db: RetentionDb,
  nowMs: number,
  budgetMs = RETENTION_PRUNE_BUDGET_MS,
): number {
  return pruneDecisionLogsSweep(db, nowMs, createPruneBudget(budgetMs)).deleted;
}

function pruneOrphanAttachmentsSweep(
  db: RetentionDb,
  budget: PruneBudget,
): { deleted: number; done: boolean } {
  const hasAttachments = !!db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='playground_attachments'")
    .get();
  const hasConversations = !!db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='playground_conversations'")
    .get();
  if (!hasAttachments || !hasConversations) return { deleted: 0, done: true };
  if (budget.exhausted) return { deleted: 0, done: false };
  let deleted = 0;
  for (;;) {
    const changes = deleteOrphanAttachments(db, RETENTION_PRUNE_CHUNK);
    deleted += changes;
    if (changes < RETENTION_PRUNE_CHUNK) return { deleted, done: true };
    if (Date.now() >= budget.deadline) {
      budget.exhausted = true;
      return { deleted, done: false };
    }
  }
}

// Which 60s retention task to start with on the next tick when the previous
// tick ran out of budget. Keeps a large backlog in one table from starving the
// others; keyed by the DB handle so tests with fresh in-memory DBs start at 0.
const nextTaskByDb = new WeakMap<RetentionDb, number>();
// Per-DB so tests with fresh in-memory handles get their own schedule and the
// daily orphan sweep is not skipped by a prior test's clock.
const nextOrphanAttachmentsPruneByDb = new WeakMap<RetentionDb, number>();

export function pruneRequestAnalytics(options: {
  db?: RetentionDb;
  force?: boolean;
  now?: Date;
  budgetMs?: number;
} = {}): { deleted: number; skipped: boolean; done: boolean } {
  const now = options.now ?? new Date();
  const nowMs = now.getTime();

  if (!options.force && nowMs < nextPruneAtMs) {
    return { deleted: 0, skipped: true, done: true };
  }
  nextPruneAtMs = nowMs + PRUNE_INTERVAL_MS;

  const db = options.db ?? getDb();
  const { retentionDays } = getRequestAnalyticsRetentionConfig();
  const budget = createPruneBudget(options.budgetMs ?? RETENTION_PRUNE_BUDGET_MS);
  let deleted = 0;

  const pruneRequests = () => {
    const { retentionDays: days, maxRows } = getRequestAnalyticsRetentionConfig();
    let taskDeleted = 0;
    let taskDone = true;
    if (days > 0) {
      const cutoff = toSqliteTimestamp(new Date(nowMs - days * DAY_MS));
      const sweep = chunkedDelete(db, `
        DELETE FROM requests
        WHERE rowid IN (
          SELECT rowid FROM requests
          WHERE created_at < ?
          ORDER BY created_at ASC
          LIMIT ?
        )
      `, chunk => [cutoff, chunk], budget);
      taskDeleted += sweep.deleted;
      taskDone = taskDone && sweep.done;
    }
    if (maxRows > 0) {
      const sweep = chunkedDelete(db, `
        DELETE FROM requests
        WHERE rowid IN (
          SELECT rowid
          FROM requests
          ORDER BY created_at DESC, id DESC
          LIMIT ? OFFSET ?
        )
      `, chunk => [chunk, maxRows], budget);
      taskDeleted += sweep.deleted;
      taskDone = taskDone && sweep.done;
    }
    return { deleted: taskDeleted, done: taskDone };
  };

  // Ordered 60s tasks. Each one is resumable: if the wall-clock budget runs
  // out mid-sweep, the next tick starts with the following task so no table's
  // backlog can starve the others.
  const tasks: Array<() => { deleted: number; done: boolean }> = [
    pruneRequests,
    () => pruneServerLogsSweep(db, nowMs, budget),
    () => pruneExpiredClaimsSweep(db, nowMs, budget),
    () => ({ deleted: pruneBudgetAlertSettings(db, nowMs), done: true }),
    () => pruneSearchLogsSweep(db, nowMs, budget),
    () => pruneDecisionLogsSweep(db, nowMs, budget),
  ];

  const start = nextTaskByDb.get(db) ?? 0;
  let done = true;
  let visitedAll = true;
  for (let offset = 0; offset < tasks.length; offset++) {
    const index = (start + offset) % tasks.length;
    const sweep = tasks[index]();
    deleted += sweep.deleted;
    done = done && sweep.done;
    if (!sweep.done) {
      nextTaskByDb.set(db, (index + 1) % tasks.length);
      visitedAll = false;
      break;
    }
  }
  if (visitedAll) nextTaskByDb.delete(db);

  // Hourly aggregate prune (gated once per day). It shares the raw table's age
  // bound so the windowed totals never lose days the raw rows still cover — the
  // aggregate is the source of truth for /summary and /timeline, and pruning it
  // more aggressively than the UI range silently drops that range's history.
  // Guarded against the table being absent (tests that init a DB before the
  // migration runs would otherwise crash the prune loop).
  // Quota observation log, once a day — or again next tick while a large
  // backlog is still being worked off in budgeted chunks.
  if (nowMs >= nextQuotaObservationsPruneAtMs) {
    const sweep = pruneQuotaObservations(db, nowMs);
    deleted += sweep.deleted;
    done = done && sweep.done;
    nextQuotaObservationsPruneAtMs = nowMs + (sweep.done ? HOURLY_PRUNE_INTERVAL_MS : PRUNE_INTERVAL_MS);
  }

  // Daily safety-net sweep for attachments orphaned by older code. Resumes on
  // the next tick while a large backlog is being worked off in budgeted chunks.
  const nextOrphanAttachmentsAt = nextOrphanAttachmentsPruneByDb.get(db) ?? 0;
  if (nowMs >= nextOrphanAttachmentsAt) {
    const sweep = pruneOrphanAttachmentsSweep(db, budget);
    deleted += sweep.deleted;
    done = done && sweep.done;
    nextOrphanAttachmentsPruneByDb.set(
      db,
      nowMs + (sweep.done ? ORPHAN_ATTACHMENTS_PRUNE_INTERVAL_MS : PRUNE_INTERVAL_MS),
    );
  }

  if (nowMs >= nextHourlyPruneAtMs) {
    nextHourlyPruneAtMs = nowMs + HOURLY_PRUNE_INTERVAL_MS;
    const hasHourly = !!db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='request_hourly'")
      .get();
    // retentionDays === 0 disables the age bound for the raw table too, so the
    // aggregate keeps everything and only the (missing) count bound would apply.
    if (hasHourly && retentionDays > 0) {
      // Hour keys are created_at truncated to the hour, in SQLite's canonical
      // 'YYYY-MM-DD HH:00:00' text (space separator) — same as logRequest.hourKey()
      // and the summary/timeline readers. Floor the cutoff to the hour and
      // compare on the space form so the prune boundary matches the read window.
      const sqliteCutoff = toSqliteTimestamp(new Date(nowMs - retentionDays * DAY_MS));
      const hourlyCutoff = sqliteCutoff.slice(0, 13) + ':00:00';
      const hourlyDeleted = db.prepare('DELETE FROM request_hourly WHERE hour < ?').run(hourlyCutoff).changes;
      if (hourlyDeleted > 0) {
        deleted += hourlyDeleted;
      }
    }
  }

  return { deleted, skipped: false, done };
}

// Every prune above is driven from logRequest, so a server that proxies
// nothing (dashboard-only use, a quiet install) would never run one. Health
// passes and the console capture keep writing on such a server: quota
// observations from key validation, warn/error rows in server_logs for every
// failing key on every pass. This tick runs the same pruneRequestAnalytics on
// a timer. It goes through the same 60s gate, so on a busy server it is
// almost always a no-op, and the daily sub-passes keep their own cadence.
// Five minutes is well above that gate and still resumes a large quota
// backlog (5k rows per tick) many times an hour.
export const RETENTION_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

export function startRetentionSweep(scheduler: Scheduler, intervalMs = RETENTION_SWEEP_INTERVAL_MS): () => void {
  return scheduler.every(intervalMs, () => {
    try {
      pruneRequestAnalytics();
    } catch (err) {
      console.error(`[retention] scheduled prune failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, { name: 'retention-sweep' });
}
