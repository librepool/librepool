import { createRequire } from 'node:module';
import type { Db, DbFactory, DbStatement } from './types.js';

const runtimeRequire = createRequire(import.meta.url);

type NodeSqliteRunResult = {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
};

type NodeSqliteStatement = {
  run(...params: unknown[]): NodeSqliteRunResult;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  // Row streaming: early node:sqlite exposes `iterate()`, the stable API is
  // `[Symbol.iterator]()`. Both are optional so the documented `all()` fallback
  // in the backup dump still applies when neither exists.
  iterate?(...params: unknown[]): Iterable<unknown>;
  [Symbol.iterator]?(): Iterator<unknown>;
};

type NodeSqliteDatabase = {
  prepare(sql: string): NodeSqliteStatement;
  exec(sql: string): void;
  close(): void;
};

type NodeSqliteModule = {
  DatabaseSync: new (path: string) => NodeSqliteDatabase;
};

function loadNodeSqlite(): NodeSqliteModule {
  try {
    return runtimeRequire('node:sqlite') as NodeSqliteModule;
  } catch (cause) {
    throw new Error(
      'Android/Termux requires Node.js 22.13 or newer for the built-in node:sqlite database driver.',
      { cause },
    );
  }
}

function numberResult(value: number | bigint): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) {
    throw new Error(`SQLite returned an integer outside JavaScript's safe range: ${value}`);
  }
  return n;
}

/** Exported for tests: builds the `iterate` adapter for one statement. */
export function wrapStatementIterator(
  statement: NodeSqliteStatement,
): ((...params: unknown[]) => Iterable<unknown>) | undefined {
  if (typeof statement.iterate === 'function') {
    return (...params) => statement.iterate!(...params);
  }
  const symbolIterator = (statement as { [Symbol.iterator]?: unknown })[Symbol.iterator];
  if (typeof symbolIterator === 'function') {
    return (...params) => {
      // `[Symbol.iterator]()` cannot take bound parameters, and falling back to
      // `all()` here would silently hold the whole result set in memory,
      // defeating the streaming this adapter exists for (#1116). Throwing keeps
      // the fallback decision visible to the caller.
      if (params.length > 0) {
        throw new Error('cannot stream a statement with bound parameters via [Symbol.iterator]');
      }
      // Capture the driver's iterator once: iterating the returned value twice
      // must fail, not silently start a second query (re-running the query
      // would be surprising) or resume an exhausted one (silent truncation).
      const iterator = symbolIterator.call(statement) as Partial<Iterator<unknown>> | undefined;
      if (!iterator || typeof iterator.next !== 'function') {
        // Do not let a cast paper over a driver that hands back something that
        // is not an iterator (e.g. an array-like); callers would silently see
        // zero rows.
        throw new Error('node:sqlite [Symbol.iterator]() did not return an iterator');
      }
      const driver = iterator as Iterator<unknown>;
      let consumed = false;
      return {
        [Symbol.iterator]: () => {
          if (consumed) {
            throw new Error('node:sqlite streaming iterable is single-use; call iterate() again');
          }
          consumed = true;
          // Hand out a wrapper rather than the driver iterator so an early exit
          // (`break`/`return`/`throw` inside a `for...of`) can close the
          // statement. SQLite keeps a statement mid-iteration until its
          // iterator is released, and while it is open the driver refuses new
          // work ("database connection is busy executing a query"), so the
          // "call iterate() again" advice above is only safe once we have
          // released it here. Consumers that never start iterating, or that
          // exhaust the stream, need no cleanup: an exhausted iterator is
          // already released by the driver.
          let released = false;
          return {
            next: () => {
              if (released) return { value: undefined, done: true };
              const result = driver.next();
              if (result.done) released = true;
              return result;
            },
            return: (value?: unknown) => {
              if (released) return { value, done: true };
              released = true;
              if (typeof driver.return === 'function') return driver.return(value);
              return { value, done: true };
            },
          };
        },
      };
    };
  }
  return undefined;
}

function wrapStatement(statement: NodeSqliteStatement): DbStatement {
  return {
    get: (...params) => statement.get(...params),
    all: (...params) => statement.all(...params),
    // node:sqlite statements stream rows; yielding them one at a time keeps
    // streaming consumers (e.g. the backup dump, #1116) from loading a whole
    // table into memory on Android/Termux. Newer Node exposes the rows through
    // `iterate()`, the stable API is `[Symbol.iterator]`; accept either.
    iterate: wrapStatementIterator(statement),
    run: (...params) => {
      const result = statement.run(...params);
      return {
        changes: numberResult(result.changes),
        lastInsertRowid: numberResult(result.lastInsertRowid),
      };
    },
  };
}

/**
 * `node:sqlite` adapter used on Android, where better-sqlite3 does not publish
 * prebuilt binaries. It exposes only the small synchronous database contract
 * the server uses and implements better-sqlite3-style nested transactions with
 * savepoints.
 */
export const nodeSqliteFactory: DbFactory = (resolvedPath) => {
  const { DatabaseSync } = loadNodeSqlite();
  const raw = new DatabaseSync(resolvedPath);
  let transactionDepth = 0;
  let savepointSequence = 0;

  const database: Db = {
    name: resolvedPath,
    memory: resolvedPath === ':memory:',
    prepare: (sql) => wrapStatement(raw.prepare(sql)),
    exec: (sql) => raw.exec(sql),
    pragma: (source) => raw.prepare(`PRAGMA ${source}`).all(),
    close: () => raw.close(),
    transaction: <F extends (...args: any[]) => unknown>(fn: F): F => {
      const wrapped = function (this: unknown, ...args: Parameters<F>): ReturnType<F> {
        const outermost = transactionDepth === 0;
        const savepoint = `librepool_tx_${++savepointSequence}`;

        raw.exec(outermost ? 'BEGIN' : `SAVEPOINT ${savepoint}`);
        transactionDepth += 1;

        try {
          const result = fn.apply(this, args) as ReturnType<F>;
          if (result && typeof (result as { then?: unknown }).then === 'function') {
            throw new Error('SQLite transaction callbacks must be synchronous');
          }
          raw.exec(outermost ? 'COMMIT' : `RELEASE SAVEPOINT ${savepoint}`);
          return result;
        } catch (error) {
          try {
            if (outermost) {
              raw.exec('ROLLBACK');
            } else {
              raw.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
              raw.exec(`RELEASE SAVEPOINT ${savepoint}`);
            }
          } catch {
            // Preserve the original callback/commit error.
          }
          throw error;
        } finally {
          transactionDepth -= 1;
        }
      };
      return wrapped as F;
    },
  };

  return database;
};
