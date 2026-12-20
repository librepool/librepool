import { getDb } from './server.mjs';
import {
  todayStatsFromDb,
  lastModelFromDb,
  hourlyRequestsFromDb,
  successRateTodayFromDb,
} from './stats-query.js';

export interface TodayStats {
  requests: number;
  tokens: number;
  lastModel: string;
}

// Direct SQL on the server bundle's own connection — no HTTP, no auth, no
// second better-sqlite3 handle (avoids WAL writer contention). The query
// functions live in stats-query.ts so they can be tested in isolation (#318).
// todayStats deliberately keeps counting every row (including canceled) in its
// headline count, matching the server analytics totalRequests definition.
export function todayStats(): TodayStats {
  try {
    const db = getDb();
    return { ...todayStatsFromDb(db), lastModel: lastModelFromDb(db) };
  } catch {
    return { requests: 0, tokens: 0, lastModel: '—' };
  }
}

export { formatTokens } from './stats-format.js';

// 24 hourly buckets, oldest → newest, for the popover chart. created_at is
// UTC "YYYY-MM-DD HH:MM:SS" text — parse with an explicit Z.
export function hourlyRequests(): number[] {
  try {
    return hourlyRequestsFromDb(getDb());
  } catch {
    // fresh DB / no requests table content — all zeros is fine
    return new Array<number>(24).fill(0);
  }
}

export function successRateToday(): number | null {
  try {
    return successRateTodayFromDb(getDb());
  } catch {
    return null;
  }
}
