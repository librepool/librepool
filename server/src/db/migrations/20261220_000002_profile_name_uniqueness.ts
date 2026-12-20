import type { Db } from '../types.js';

const MAX_PROFILE_NAME_LENGTH = 20;
export const PROFILE_NAME_LOWER_UNIQUE_INDEX = 'idx_profiles_name_lower_unique';

interface ProfileNameRow {
  id: number;
  name: string;
}

/**
 * SQLite's LOWER() folds only ASCII A-Z, so the dedup pass must fold the same
 * way as the unique index it creates. Using JS toLowerCase() would treat e.g.
 * 'Étude' and 'étude' as duplicates even though the index allows both, needlessly
 * renaming user data (#293 review).
 */
function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, ch => String.fromCharCode(ch.charCodeAt(0) + 32));
}

/**
 * Rename later duplicates deterministically (`<name>-<id>`, truncated to the
 * handler's 20-character limit) before enforcing case-insensitive uniqueness
 * (#293). The first row by id keeps the original name.
 */
export function up(db: Db): void {
  const rows = db.prepare('SELECT id, name FROM profiles ORDER BY id ASC').all() as ProfileNameRow[];
  const firstByLower = new Map<string, number>();
  for (const row of rows) {
    const lower = asciiLower(row.name);
    if (!firstByLower.has(lower)) firstByLower.set(lower, row.id);
  }

  const used = new Set(firstByLower.keys());
  const update = db.prepare('UPDATE profiles SET name = ? WHERE id = ?');
  for (const row of rows) {
    if (firstByLower.get(asciiLower(row.name)) === row.id) continue;
    const renamed = uniqueProfileName(row.name, row.id, used);
    used.add(asciiLower(renamed));
    update.run(renamed, row.id);
  }

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS ${PROFILE_NAME_LOWER_UNIQUE_INDEX}
      ON profiles (LOWER(name))
  `);
}

export function down(db: Db): void {
  db.exec(`DROP INDEX IF EXISTS ${PROFILE_NAME_LOWER_UNIQUE_INDEX}`);
}

function uniqueProfileName(original: string, id: number, used: Set<string>): string {
  const safeOriginal = original.trim() || 'profile';
  for (let attempt = 1; ; attempt++) {
    const suffix = attempt === 1 ? `-${id}` : `-${id}-${attempt}`;
    const baseLength = Math.max(1, MAX_PROFILE_NAME_LENGTH - suffix.length);
    const base = safeOriginal.slice(0, baseLength).replace(/[-_]+$/, '') || 'p';
    const candidate = `${base}${suffix}`;
    if (!used.has(asciiLower(candidate))) return candidate;
  }
}
