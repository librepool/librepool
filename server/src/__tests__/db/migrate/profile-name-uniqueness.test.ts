import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  down,
  PROFILE_NAME_LOWER_UNIQUE_INDEX,
  up,
} from '../../../db/migrations/20261220_000002_profile_name_uniqueness.js';

const opened: Database.Database[] = [];

afterEach(() => {
  for (const db of opened.splice(0)) db.close();
});

function seededDb(): Database.Database {
  const db = new Database(':memory:');
  opened.push(db);
  db.exec('CREATE TABLE profiles (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)');
  const insert = db.prepare('INSERT INTO profiles (name) VALUES (?)');
  insert.run('Work');
  insert.run('work');
  insert.run('WORK');
  insert.run('Other');
  insert.run('abcdefghijklmnopqrst');
  insert.run('abcdefghijklmnopqrst');
  return db;
}

describe('profile name uniqueness migration (#293)', () => {
  it('renames later case-insensitive duplicates deterministically and enforces uniqueness', () => {
    const db = seededDb();

    up(db);

    const rows = db.prepare('SELECT id, name FROM profiles ORDER BY id ASC').all() as {
      id: number;
      name: string;
    }[];
    expect(rows.map(row => row.name)).toEqual([
      'Work',
      'work-2',
      'WORK-3',
      'Other',
      'abcdefghijklmnopqrst',
      'abcdefghijklmnopqr-6',
    ]);
    expect(new Set(rows.map(row => row.name.toLowerCase())).size).toBe(rows.length);

    expect(() => db.prepare('INSERT INTO profiles (name) VALUES (?)').run('wOrK')).toThrow(/UNIQUE constraint failed/);

    // Re-running up is idempotent.
    expect(() => up(db)).not.toThrow();
    const index = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get(PROFILE_NAME_LOWER_UNIQUE_INDEX);
    expect(index).toBeDefined();
  });

  it('folds only ASCII like the LOWER() index and preserves non-ASCII case variants', () => {
    const db = new Database(':memory:');
    opened.push(db);
    db.exec('CREATE TABLE profiles (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)');
    const insert = db.prepare('INSERT INTO profiles (name) VALUES (?)');
    insert.run('Étude');
    insert.run('étude');

    up(db);

    const rows = db.prepare('SELECT id, name FROM profiles ORDER BY id ASC').all() as {
      id: number;
      name: string;
    }[];
    expect(rows.map(row => row.name)).toEqual(['Étude', 'étude']);
    expect(() => db.prepare('INSERT INTO profiles (name) VALUES (?)').run('étude')).toThrow(/UNIQUE constraint failed/);
    expect(() => db.prepare('INSERT INTO profiles (name) VALUES (?)').run('work')).not.toThrow();
    expect(() => db.prepare('INSERT INTO profiles (name) VALUES (?)').run('WORK')).toThrow(/UNIQUE constraint failed/);
  });

  it('drops the unique index on down so the migration can be rolled back', () => {
    const db = seededDb();
    up(db);

    down(db);

    const index = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get(PROFILE_NAME_LOWER_UNIQUE_INDEX);
    expect(index).toBeUndefined();
    expect(() => db.prepare('INSERT INTO profiles (name) VALUES (?)').run('WORK')).not.toThrow();
  });
});
