/**
 * Per-key monthly budget (#1158): optional request/token caps per api_keys row,
 * enforced against the CURRENT UTC month's successful requests. A key at its
 * cap returns `quota_exceeded` (429) with a Retry-After of "seconds until the
 * next month" — the semantic GateLLM-style rejection so an agent knows when the
 * window resets instead of hammering a 429.
 *
 * Successful usage is retained in key_monthly_usage independently of analytics
 * retention. Active requests reserve their estimated tokens until their route
 * is released. Actual provider usage is settled by the request-log transaction;
 * token estimates are an admission guard, not an exact upstream billing cap.
 * Caps are opt-in (0 = unlimited) and reset on UTC month boundaries.
 */
import { getDb } from '../db/index.js';

export interface MonthlyBudgetCaps {
  /** 0 = unlimited (the default, unchanged behaviour). */
  requestCap: number;
  /** 0 = unlimited. */
  tokenCap: number;
}

export interface MonthlyUsage {
  /** Successful requests in the current UTC month. */
  requests: number;
  /** Sum of (input_tokens + output_tokens) over those successes. */
  tokens: number;
}

export type BudgetVerdict =
  | { allowed: true }
  | { allowed: false; reason: 'monthly_request_cap' | 'monthly_token_cap'; retryAfterSec: number };

function utcNextMonthStartMs(now = Date.now()): number {
  const d = new Date(now);
  const month = d.getUTCMonth() + 1;
  return Date.UTC(d.getUTCFullYear() + Math.floor(month / 12), month % 12, 1);
}

interface Reservation { keyId: number; tokens: number }
// These requests belong to this process and remain reserved until completion,
// even if a stream outlives the short rate-limit lease timeout. A restarted
// process has no active requests; completed usage remains in SQLite.
const reservations = new WeakMap<ReturnType<typeof getDb>, Set<Reservation>>();

function activeReservations(): Set<Reservation> {
  const db = getDb();
  let active = reservations.get(db);
  if (!active) { active = new Set(); reservations.set(db, active); }
  return active;
}

export function getMonthlyBudgetCaps(keyId: number): MonthlyBudgetCaps {
  const row = getDb().prepare(
    'SELECT monthly_request_cap, monthly_token_cap FROM api_keys WHERE id = ?',
  ).get(keyId) as { monthly_request_cap: number; monthly_token_cap: number } | undefined;
  if (!row) return { requestCap: 0, tokenCap: 0 };
  return { requestCap: row.monthly_request_cap, tokenCap: row.monthly_token_cap };
}

export function setMonthlyBudgetCaps(
  keyId: number,
  patch: Partial<MonthlyBudgetCaps>,
): boolean {
  const sets: string[] = [];
  const values: number[] = [];
  if (patch.requestCap !== undefined) {
    sets.push('monthly_request_cap = ?');
    values.push(patch.requestCap);
  }
  if (patch.tokenCap !== undefined) {
    sets.push('monthly_token_cap = ?');
    values.push(patch.tokenCap);
  }
  if (sets.length === 0) return false;
  const result = getDb().prepare(`UPDATE api_keys SET ${sets.join(', ')} WHERE id = ?`).run(...values, keyId);
  return result.changes > 0;
}

export function getMonthlyUsage(keyId: number, now = Date.now()): MonthlyUsage {
  const row = getDb().prepare(`
    SELECT requests, tokens FROM key_monthly_usage WHERE key_id = ? AND month = ?
  `).get(keyId, new Date(now).toISOString().slice(0, 7)) as MonthlyUsage | undefined;
  return { requests: Number(row?.requests ?? 0), tokens: Number(row?.tokens ?? 0) };
}

/**
 * Settle one successful request straight into the ledger, for surfaces that
 * log to their own table instead of `requests` (decisions). Same arithmetic
 * as the requests_key_monthly_usage trigger, so caps and /v1/usage see it
 * without the request also counting in the dashboard's request analytics.
 */
export function recordMonthlyUsage(keyId: number, tokens: number, now = Date.now()): void {
  getDb().prepare(`
    INSERT INTO key_monthly_usage (key_id, month, requests, tokens)
    VALUES (?, ?, 1, ?)
    ON CONFLICT(key_id, month) DO UPDATE SET
      requests = requests + 1,
      tokens = tokens + excluded.tokens
  `).run(keyId, new Date(now).toISOString().slice(0, 7), Math.max(0, Math.floor(tokens)));
}

/**
 * Add tokens to the CURRENT month's ledger WITHOUT counting another request.
 * Used by the custom probe (#1099): its three upstream calls are one request
 * on the ledger (the `requests` row) but the capability probes' tokens must
 * still count against the cap. Same table/rounding as the requests trigger.
 */
export function addMonthlyUsageTokens(keyId: number, tokens: number, now = Date.now()): void {
  if (tokens <= 0) return;
  getDb().prepare(`
    INSERT INTO key_monthly_usage (key_id, month, requests, tokens)
    VALUES (?, ?, 0, ?)
    ON CONFLICT(key_id, month) DO UPDATE SET tokens = tokens + excluded.tokens
  `).run(keyId, new Date(now).toISOString().slice(0, 7), Math.max(0, Math.floor(tokens)));
}

/**
 * Check a key against its monthly caps, taking the current month's successful
 * usage plus the tokens THIS request would add. Returns allowed when both caps
 * are 0 (unlimited) or neither would be exceeded.
 */
export function checkMonthlyBudget(
  keyId: number,
  estimatedTokens: number,
  now = Date.now(),
): BudgetVerdict {
  const caps = getMonthlyBudgetCaps(keyId);
  if (caps.requestCap <= 0 && caps.tokenCap <= 0) return { allowed: true };

  const usage = getMonthlyUsage(keyId, now);
  for (const reservation of activeReservations()) {
    if (reservation.keyId !== keyId) continue;
    usage.requests++;
    usage.tokens += reservation.tokens;
  }
  if (caps.requestCap > 0 && usage.requests >= caps.requestCap) {
    return { allowed: false, reason: 'monthly_request_cap', retryAfterSec: secondsUntilNextMonth(now) };
  }
  if (caps.tokenCap > 0 && (usage.tokens >= caps.tokenCap || usage.tokens + Math.max(0, estimatedTokens) > caps.tokenCap)) {
    return { allowed: false, reason: 'monthly_token_cap', retryAfterSec: secondsUntilNextMonth(now) };
  }
  return { allowed: true };
}

/**
 * Batch form of checkMonthlyBudget: one caps query and one usage query for a
 * set of keys instead of two SELECTs per key. Used by the batch gate scan so
 * /v1/providers (and any other fan-out caller) evaluates each key's monthly
 * budget once. Returns allowed=true for ids with no cap row, matching
 * getMonthlyBudgetCaps' 0/0 default.
 */
export function checkMonthlyBudgets(
  keyIds: readonly number[],
  estimatedTokens: number,
  now = Date.now(),
): Map<number, boolean> {
  const ids = [...new Set(keyIds)];
  const result = new Map<number, boolean>();
  if (ids.length === 0) return result;
  const db = getDb();
  const placeholders = ids.map(() => '?').join(',');
  const capsRows = db.prepare(
    `SELECT id, monthly_request_cap, monthly_token_cap FROM api_keys WHERE id IN (${placeholders})`,
  ).all(...ids) as Array<{ id: number; monthly_request_cap: number; monthly_token_cap: number }>;
  const capsById = new Map(capsRows.map(r => [r.id, r]));

  const month = new Date(now).toISOString().slice(0, 7);
  const usageRows = db.prepare(`
    SELECT key_id, requests, tokens FROM key_monthly_usage
     WHERE key_id IN (${placeholders}) AND month = ?
  `).all(...ids, month) as Array<{ key_id: number; requests: number; tokens: number }>;
  const usageByKey = new Map(usageRows.map(r => [r.key_id, { requests: Number(r.requests), tokens: Number(r.tokens) }]));

  // Reservations are this-process in-flight requests; tally them once.
  const reserved = new Map<number, { requests: number; tokens: number }>();
  for (const reservation of activeReservations()) {
    if (!ids.includes(reservation.keyId)) continue;
    const entry = reserved.get(reservation.keyId) ?? { requests: 0, tokens: 0 };
    entry.requests++;
    entry.tokens += reservation.tokens;
    reserved.set(reservation.keyId, entry);
  }

  for (const id of ids) {
    const caps = capsById.get(id);
    const requestCap = caps?.monthly_request_cap ?? 0;
    const tokenCap = caps?.monthly_token_cap ?? 0;
    if (requestCap <= 0 && tokenCap <= 0) {
      result.set(id, true);
      continue;
    }
    const usage = usageByKey.get(id) ?? { requests: 0, tokens: 0 };
    const extra = reserved.get(id);
    const requests = usage.requests + (extra?.requests ?? 0);
    const tokens = usage.tokens + (extra?.tokens ?? 0);
    const allowed =
      !(requestCap > 0 && requests >= requestCap) &&
      !(tokenCap > 0 && (tokens >= tokenCap || tokens + Math.max(0, estimatedTokens) > tokenCap));
    result.set(id, allowed);
  }
  return result;
}

/** Check and reserve synchronously before dispatch; release on every terminal path. */
export function reserveMonthlyBudget(
  keyId: number,
  estimatedTokens: number,
): { allowed: true; release: () => void } | Extract<BudgetVerdict, { allowed: false }> {
  const verdict = checkMonthlyBudget(keyId, estimatedTokens);
  if (!verdict.allowed) return verdict;
  const active = activeReservations();
  const reservation = { keyId, tokens: Math.max(0, estimatedTokens) };
  active.add(reservation);
  return { allowed: true, release: () => { active.delete(reservation); } };
}

/** Seconds from `now` until the next UTC month boundary — the Retry-After value. */
export function secondsUntilNextMonth(now = Date.now()): number {
  return Math.max(1, Math.floor((utcNextMonthStartMs(now) - now) / 1000));
}

/** ISO timestamp of the next UTC month boundary (for headers / diagnostics). */
export function nextMonthResetAt(now = Date.now()): string {
  return new Date(utcNextMonthStartMs(now)).toISOString();
}
