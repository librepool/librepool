import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

// node:sqlite ships in Node 22.13+. CI also tests Node 20, where the built-in
// module (and therefore the Android fallback) does not exist — skip the tests
// that open a database there; the factory-selection test still runs everywhere.
const hasNodeSqlite = (() => {
  try {
    createRequire(import.meta.url)('node:sqlite');
    return true;
  } catch {
    return false;
  }
})();
const itWithSqlite = it.skipIf(!hasNodeSqlite);
import { connectDb, defaultDbFactory } from '../../db/index.js';
import { nodeSqliteFactory, wrapStatementIterator } from '../../db/node-sqlite.js';
import { runMigrationsSync } from '../../db/migrate/runner.js';
import type { Db } from '../../db/types.js';
import { createApp } from '../../app.js';
import { initDb } from '../../db/index.js';
import { mintDashboardToken } from '../helpers/auth.js';

describe('node:sqlite Android fallback', () => {
  let db: Db | undefined;
  const tempDirs: string[] = [];

  afterEach(() => {
    db?.close?.();
    db = undefined;
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is selected only for Android', () => {
    expect(defaultDbFactory('android')).toBe(nodeSqliteFactory);
    expect(defaultDbFactory('darwin')).not.toBe(nodeSqliteFactory);
    expect(defaultDbFactory('linux')).not.toBe(nodeSqliteFactory);
  });

  itWithSqlite('runs the complete application migration set', () => {
    db = connectDb(':memory:', { factory: nodeSqliteFactory, ensureDir: false });
    runMigrationsSync(db, 'up');

    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
    expect(tables.map((row) => row.name)).toContain('api_keys');
    expect((db.prepare('SELECT COUNT(*) AS count FROM models').get() as { count: number }).count).toBeGreaterThan(0);
  });

  itWithSqlite('opens a file-backed database with WAL and file metadata', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-node-sqlite-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'librepool.db');

    db = connectDb(dbPath, { factory: nodeSqliteFactory });
    db.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
    db.prepare('INSERT INTO sample (value) VALUES (?)').run('persisted');

    expect(db.name).toBe(dbPath);
    expect(db.memory).toBe(false);
    expect(fs.existsSync(dbPath)).toBe(true);
    expect(db.pragma('journal_mode')).toEqual([{ journal_mode: 'wal' }]);
  });

  itWithSqlite('serves the analytics summary', async () => {
    // This driver has only get/all/run, so better-sqlite3 extras such as
    // pluck() throw here while every other test passes.
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    db = initDb(':memory:', { factory: nodeSqliteFactory });
    const insert = db.prepare(`
      INSERT INTO requests (platform, model_id, status, input_tokens, output_tokens, latency_ms)
      VALUES ('test', 'test-model', 'success', 1, 1, ?)
    `);
    for (let ms = 10; ms <= 100; ms += 10) insert.run(ms);

    const server = createApp().listen(0, '127.0.0.1');
    try {
      if (!server.listening) await new Promise<void>((resolve) => server.once('listening', () => resolve()));
      const { port } = server.address() as { port: number };
      const res = await fetch(`http://127.0.0.1:${port}/api/analytics/summary?range=24h`, {
        headers: { Authorization: `Bearer ${mintDashboardToken()}` },
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ p50LatencyMs: 50, p95LatencyMs: 90 });
    } finally {
      server.close();
    }
  });

  itWithSqlite('supports nested transaction commit and rollback semantics', () => {
    db = connectDb(':memory:', { factory: nodeSqliteFactory, ensureDir: false });
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');

    const outer = db.transaction(() => {
      db!.prepare('INSERT INTO items (value) VALUES (?)').run('outer');
      db!.transaction(() => {
        db!.prepare('INSERT INTO items (value) VALUES (?)').run('inner');
      })();

      try {
        db!.transaction(() => {
          db!.prepare('INSERT INTO items (value) VALUES (?)').run('rolled-back');
          throw new Error('rollback inner savepoint');
        })();
      } catch {
        // The outer transaction remains usable and commits.
      }
    });

    outer();

    const rows = db.prepare('SELECT value FROM items ORDER BY id').all() as { value: string }[];
    expect(rows.map((row) => row.value)).toEqual(['outer', 'inner']);
  });

  itWithSqlite('streams rows through the [Symbol.iterator] adapter', () => {
    db = connectDb(':memory:', { factory: nodeSqliteFactory, ensureDir: false });
    db.exec('CREATE TABLE streamed (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
    for (const value of ['a', 'b', 'c']) db.prepare('INSERT INTO streamed (value) VALUES (?)').run(value);

    const statement = db.prepare('SELECT value FROM streamed ORDER BY id');
    expect(typeof statement.iterate).toBe('function');
    const values = [...(statement.iterate!() as Iterable<{ value: string }>)].map((row) => row.value);
    expect(values).toEqual(['a', 'b', 'c']);
  });
});

describe('wrapStatementIterator [Symbol.iterator] adapter', () => {
  // A driver whose only row-streaming entry point is `[Symbol.iterator]()`,
  // which cannot take bound parameters, as in early node:sqlite builds.
  function legacyStatement(rows: unknown[]) {
    const calls = { symbolIterator: 0, all: 0 };
    const statement = {
      run: () => ({ changes: 0, lastInsertRowid: 0 }),
      get: () => rows[0],
      all: (..._params: unknown[]) => {
        calls.all += 1;
        return rows;
      },
      [Symbol.iterator]: () => {
        calls.symbolIterator += 1;
        let index = 0;
        return {
          next: () => (index < rows.length ? { value: rows[index++], done: false } : { value: undefined, done: true }),
        };
      },
    };
    return { statement, calls };
  }

  it('streams without parameters and throws on repeated iteration', () => {
    const { statement, calls } = legacyStatement([{ v: 1 }, { v: 2 }]);
    const iterate = wrapStatementIterator(statement as unknown as Parameters<typeof wrapStatementIterator>[0])!;
    const iterable = iterate();

    expect([...(iterable as Iterable<{ v: number }>)]).toEqual([{ v: 1 }, { v: 2 }]);
    // A second pass must fail loudly rather than silently yielding nothing or
    // quietly re-running the query.
    expect(() => [...(iterable as Iterable<{ v: number }>)]).toThrow(/single-use/);
    expect(calls.symbolIterator).toBe(1);
    expect(calls.all).toBe(0);
  });

  it('starts a fresh stream on each iterate() call', () => {
    const { statement, calls } = legacyStatement([{ v: 1 }, { v: 2 }]);
    const iterate = wrapStatementIterator(statement)!;

    expect([...(iterate() as Iterable<{ v: number }>)]).toEqual([{ v: 1 }, { v: 2 }]);
    expect([...(iterate() as Iterable<{ v: number }>)]).toEqual([{ v: 1 }, { v: 2 }]);
    expect(calls.symbolIterator).toBe(2);
    expect(calls.all).toBe(0);
  });

  it('throws for bound parameters instead of silently loading the whole result', () => {
    const { statement, calls } = legacyStatement([{ v: 1 }]);
    const iterate = wrapStatementIterator(statement)!;

    expect(() => iterate('bound')).toThrow(/bound parameters/);
    expect(calls.all).toBe(0);
    expect(calls.symbolIterator).toBe(0);
  });

  it('throws when [Symbol.iterator]() does not return an iterator', () => {
    const statement = {
      run: () => ({ changes: 0, lastInsertRowid: 0 }),
      get: () => undefined,
      all: () => [],
      [Symbol.iterator]: () => [{ v: 1 }],
    };
    const iterate = wrapStatementIterator(statement as unknown as Parameters<typeof wrapStatementIterator>[0])!;

    expect(() => iterate()).toThrow(/did not return an iterator/);
  });
});
