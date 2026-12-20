import type { Db } from '../types.js';

const MAX_PROFILE_NAME_LENGTH = 20;
export const PROFILE_NAME_LOWER_UNIQUE_INDEX = 'idx_profiles_name_lower_unique';

interface ProfileNameRow {
  id: number;
  name: string;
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
    const lower = row.name.toLowerCase();
    if (!firstByLower.has(lower)) firstByLower.set(lower, row.id);
  }

  const used = new Set(firstByLower.keys());
  const update = db.prepare('UPDATE profiles SET name = ? WHERE id = ?');
  for (const row of rows) {
    if (firstByLower.get(row.name.toLowerCase()) === row.id) continue;
    const renamed = uniqueProfileName(row.name, row.id, used);
    used.add(renamed.toLowerCase());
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
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}
