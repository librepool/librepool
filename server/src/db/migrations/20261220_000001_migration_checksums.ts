import type { Db } from '../types.js';

function hasChecksumColumn(db: Db): boolean {
  const columns = db.prepare('PRAGMA table_info(migrations)').all() as { name: string }[];
  return columns.some(column => column.name === 'checksum');
}

/** Record the SHA-256 of each applied migration file so later edits are detected (#292). */
export function up(db: Db): void {
  if (!hasChecksumColumn(db)) {
    db.exec('ALTER TABLE migrations ADD COLUMN checksum TEXT');
  }
}

export function down(db: Db): void {
  if (hasChecksumColumn(db)) {
    db.exec('ALTER TABLE migrations DROP COLUMN checksum');
  }
}
