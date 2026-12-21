import { afterEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDb, initDb } from '../../db/index.js';
import { applyCatalog } from '../../services/catalog-sync.js';

afterEach(() => getDb().close?.());

it('exports embedding rate limits and re-applying the export keeps them (#163)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-embedding-limits-'));
  try {
    const dbPath = path.join(dir, 'test.db');
    initDb(dbPath);
    const db = getDb();
    const row = db.prepare(
      'SELECT id, family, platform, model_id FROM embedding_models ORDER BY priority ASC, platform ASC, model_id ASC LIMIT 1',
    ).get() as { id: number; family: string; platform: string; model_id: string };
    db.prepare(
      'UPDATE embedding_models SET rpm_limit = 100, rpd_limit = 1000, tpm_limit = 200000, tpd_limit = 1000000 WHERE id = ?',
    ).run(row.id);

    const cli = fileURLToPath(new URL('../../scripts/export-catalog.ts', import.meta.url));
    const output = execFileSync(process.execPath, ['--import', 'tsx', cli, '--db', dbPath, '--stdout'], { encoding: 'utf8' });
    const doc = JSON.parse(output);
    const entry = doc.embeddings.find((e: { platform: string; modelId: string; family: string }) =>
      e.platform === row.platform && e.modelId === row.model_id && e.family === row.family);
    expect(entry).toMatchObject({ rpm: 100, rpd: 1000, tpm: 200000, tpd: 1000000 });

    // Simulate the next sync writing by the exported document: the limits must
    // round-trip instead of being cleared to NULL.
    db.prepare('UPDATE embedding_models SET rpm_limit = NULL, rpd_limit = NULL, tpm_limit = NULL, tpd_limit = NULL WHERE id = ?').run(row.id);
    applyCatalog(db, doc);
    const after = db.prepare(
      'SELECT rpm_limit, rpd_limit, tpm_limit, tpd_limit FROM embedding_models WHERE platform = ? AND model_id = ?',
    ).get(row.platform, row.model_id);
    expect(after).toEqual({ rpm_limit: 100, rpd_limit: 1000, tpm_limit: 200000, tpd_limit: 1000000 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
