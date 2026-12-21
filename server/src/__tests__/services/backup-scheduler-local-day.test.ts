import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getDb, getSetting, initDb, setSetting } from '../../db/index.js';
import { NodeScheduler } from '../../lib/scheduler.js';
import { readBackupSchedule, startBackupScheduler, writeBackupSchedule } from '../../services/backups.js';

const dbFaults = vi.hoisted(() => ({ failGetSetting: false }));
vi.mock('../../db/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db/index.js')>();
  return {
    ...actual,
    getSetting: (key: string) => {
      if (dbFaults.failGetSetting) throw new Error('settings read failed');
      return actual.getSetting(key);
    },
  };
});

// #1888: the scheduler compared the configured HH:MM to local time but stamped
// backup_last_run_day with the UTC date, so a non-UTC host ran at the local
// hour UTC midnight crossed — and twice on the first day.
const LAST_RUN_SETTING = 'backup_last_run_day';
const ORIGINAL_TZ = process.env.TZ;

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function localStamp(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function useTz(tz: string): void {
  process.env.TZ = tz;
}

function restoreTz(): void {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = ORIGINAL_TZ;
}

/** Local hour of 15:00 UTC must match the zone under test, or a missed TZ
 *  assignment would fail for a different reason than #1888. */
function expectOffsetHours(hoursFromUtc: number): void {
  const probe = new Date(Date.UTC(2026, 10, 10, 15, 0, 0));
  expect(probe.getHours()).toBe((15 + hoursFromUtc + 24) % 24);
}

function scheduledRuns(): string[] {
  const rows = getDb().prepare(
    "SELECT created_at FROM backups WHERE source = 'scheduled' ORDER BY id",
  ).all() as { created_at: string }[];
  return rows.map((row) => localStamp(new Date(row.created_at)));
}

/** Walk the real 60s scheduler from local 2026-11-10 00:00 across `days`
 *  midnights, one minute per tick — the same step the bug was reported with. */
function stepLocalDays(days: number): { runs: string[]; lastRunDay: string | undefined } {
  const start = new Date(2026, 10, 10, 0, 0, 0);
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const stop = startBackupScheduler(new NodeScheduler());
  try {
    for (let minute = 0; minute < days * 24 * 60; minute++) {
      vi.advanceTimersByTime(60_000);
    }
  } finally {
    stop();
    vi.useRealTimers();
  }
  return { runs: scheduledRuns(), lastRunDay: getSetting(LAST_RUN_SETTING) };
}

// #508: a hand-edited schedule never passed the route's strict HH:mm check, and
// the reader used a shape-only one — so "99:99" sorted above every real clock
// time and fired on the first tick instead of falling back to 03:00.
describe('readBackupSchedule refuses times the route would reject (#508)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  const store = (time: string) => setSetting('backup_schedule', JSON.stringify({ enabled: true, time, intervalDays: 1, backupPath: '' }));

  it('falls back to the default time for impossible values', () => {
    for (const bad of ['99:99', '25:00', '12:60', '7:30']) {
      store(bad);
      // '03:00' is DEFAULT_SCHEDULE.time; spelled out so this case depends
      // only on readBackupSchedule's behaviour.
      expect(readBackupSchedule().time, bad).toBe('03:00');
    }
  });

  it('keeps a valid time', () => {
    store('07:30');
    expect(readBackupSchedule().time).toBe('07:30');
  });
});

describe('backup scheduler local day (#1888)', () => {
  let dataDir = '';
  let loggedErrors: unknown[][] = [];

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeapi-backup-day-'));
    process.env.LIBREPOOL_DB_PATH = path.join(dataDir, 'freeapi.db');
    initDb(':memory:');
  });

  afterAll(() => {
    restoreTz();
    delete process.env.LIBREPOOL_DB_PATH;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    loggedErrors = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      loggedErrors.push(args);
    });
    getDb().prepare('DELETE FROM backups').run();
    getDb().prepare('DELETE FROM settings WHERE key = ?').run(LAST_RUN_SETTING);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    restoreTz();
  });

  it('runs once per local day at 03:00 in America/Argentina/Buenos_Aires', () => {
    useTz('America/Argentina/Buenos_Aires');
    expectOffsetHours(-3);
    writeBackupSchedule({ enabled: true, time: '03:00', intervalDays: 1, backupPath: '' });

    const observed = stepLocalDays(3);

    expect(loggedErrors).toEqual([]);
    // 21:00 is UTC midnight in this zone. The UTC day key fires there, and
    // again at 03:00 on day one.
    expect(observed).toEqual({
      runs: ['2026-11-10 03:00', '2026-11-11 03:00', '2026-11-12 03:00'],
      lastRunDay: '2026-11-12',
    });
  });

  it('runs once per local day at 08:00 in a UTC+9 zone', () => {
    useTz('Asia/Tokyo');
    expectOffsetHours(9);
    writeBackupSchedule({ enabled: true, time: '08:00', intervalDays: 1, backupPath: '' });

    const observed = stepLocalDays(3);

    expect(loggedErrors).toEqual([]);
    // 09:00 is UTC midnight here, one hour after the configured 08:00, so day
    // one runs at both and later days run at 09:00.
    expect(observed).toEqual({
      runs: ['2026-11-10 08:00', '2026-11-11 08:00', '2026-11-12 08:00'],
      lastRunDay: '2026-11-12',
    });
  });

  it('spaces runs by intervalDays on the local calendar', () => {
    useTz('America/Argentina/Buenos_Aires');
    expectOffsetHours(-3);
    writeBackupSchedule({ enabled: true, time: '03:00', intervalDays: 2, backupPath: '' });

    const observed = stepLocalDays(5);

    expect(loggedErrors).toEqual([]);
    expect(observed).toEqual({
      runs: ['2026-11-10 03:00', '2026-11-12 03:00', '2026-11-14 03:00'],
      lastRunDay: '2026-11-14',
    });
  });

  it('honors an existing backup_last_run_day value for the local calendar', () => {
    useTz('America/Argentina/Buenos_Aires');
    expectOffsetHours(-3);
    writeBackupSchedule({ enabled: true, time: '03:00', intervalDays: 1, backupPath: '' });
    // Same YYYY-MM-DD the scheduler already persists. Stored before this
    // process starts, so a same-local-day tick must not run again.
    setSetting(LAST_RUN_SETTING, '2026-11-10');

    const observed = stepLocalDays(3);

    expect(loggedErrors).toEqual([]);
    expect(observed).toEqual({
      runs: ['2026-11-11 03:00', '2026-11-12 03:00'],
      lastRunDay: '2026-11-12',
    });
  });
});

describe('backup scheduler tick guards (#172)', () => {
  let dataDir = '';
  let loggedErrors: unknown[][] = [];

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeapi-backup-guard-'));
    process.env.LIBREPOOL_DB_PATH = path.join(dataDir, 'freeapi.db');
    initDb(':memory:');
  });

  afterAll(() => {
    delete process.env.LIBREPOOL_DB_PATH;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    dbFaults.failGetSetting = false;
    loggedErrors = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      loggedErrors.push(args);
    });
    getDb().prepare('DELETE FROM backups').run();
    getDb().prepare('DELETE FROM settings WHERE key = ?').run(LAST_RUN_SETTING);
  });

  afterEach(() => {
    dbFaults.failGetSetting = false;
    vi.useRealTimers();
    vi.restoreAllMocks();
    restoreTz();
  });

  it('does not throw at registration or on ticks when the schedule read fails, and retries later', () => {
    useTz('UTC');
    writeBackupSchedule({ enabled: true, time: '03:00', intervalDays: 1, backupPath: '' });
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 10, 2, 59, 0));
    dbFaults.failGetSetting = true;

    let stop: (() => void) | undefined;
    expect(() => {
      stop = startBackupScheduler(new NodeScheduler());
    }).not.toThrow();
    try {
      // Registration tick (02:59) fails on the day read instead of throwing.
      expect(loggedErrors.length).toBeGreaterThanOrEqual(1);
      expect(String(loggedErrors[0][0])).toContain('[backups] scheduled backup tick failed:');

      // 03:00 tick fails again on readBackupSchedule, logs, and schedules nothing.
      vi.advanceTimersByTime(60_000);
      expect(loggedErrors.length).toBeGreaterThanOrEqual(2);
      expect(scheduledRuns()).toEqual([]);
      dbFaults.failGetSetting = false;
      expect(getSetting(LAST_RUN_SETTING)).toBeUndefined();

      // Healthy DB: the next minute retries and runs the scheduled backup.
      vi.advanceTimersByTime(60_000);
      expect(scheduledRuns()).toEqual(['2026-11-10 03:01']);
      expect(getSetting(LAST_RUN_SETTING)).toBe('2026-11-10');
    } finally {
      stop?.();
    }
  });

  it('leaves the last-run day unmarked when the backup fails and retries on the next tick', () => {
    useTz('UTC');
    writeBackupSchedule({ enabled: true, time: '03:00', intervalDays: 1, backupPath: '../escape' });
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 10, 2, 59, 0));

    const stop = startBackupScheduler(new NodeScheduler());
    try {
      // 03:00: createBackup fails; nothing is recorded as run.
      vi.advanceTimersByTime(60_000);
      expect(loggedErrors.some(args => String(args[0]).includes('[backups] scheduled backup tick failed:'))).toBe(true);
      expect(scheduledRuns()).toEqual([]);
      expect(getSetting(LAST_RUN_SETTING)).toBeUndefined();

      // Fix the destination: 03:01 retries and succeeds.
      writeBackupSchedule({ enabled: true, time: '03:00', intervalDays: 1, backupPath: '' });
      vi.advanceTimersByTime(60_000);
      expect(scheduledRuns()).toEqual(['2026-11-10 03:01']);
      expect(getSetting(LAST_RUN_SETTING)).toBe('2026-11-10');

      // Later ticks that same day do not duplicate the backup.
      vi.advanceTimersByTime(60_000);
      expect(scheduledRuns()).toEqual(['2026-11-10 03:01']);
    } finally {
      stop();
    }
  });
});
