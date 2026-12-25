import { afterAll, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-catalog-missing-db-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const cli = fileURLToPath(new URL('../../scripts/export-catalog.ts', import.meta.url));

// Issue #1109: a typo'd --db must not silently become a fresh baseline DB and
// export a catalog that prunes the fleet's models.
it('refuses an explicit --db path that does not exist and writes nothing', () => {
  const dbPath = path.join(dir, 'typo.db');
  const outPath = path.join(dir, 'catalog.live.json');

  const res = spawnSync(process.execPath, ['--import', 'tsx', cli, '--db', dbPath, '--out', outPath], {
    encoding: 'utf8',
  });

  expect(res.status).toBe(1);
  expect(res.stderr).toContain(dbPath);
  expect(fs.existsSync(dbPath)).toBe(false);
  expect(fs.existsSync(outPath)).toBe(false);
});
