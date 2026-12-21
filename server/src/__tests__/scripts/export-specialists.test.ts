import { afterEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDb, initDb } from '../../db/index.js';
import { applyCatalog } from '../../services/catalog-sync.js';

afterEach(() => getDb().close?.());

it('exports specialist text models and re-applying the export keeps them (#162)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-specialists-'));
  try {
    const dbPath = path.join(dir, 'test.db');
    initDb(dbPath);
    const db = getDb();
    const cat = { version: '2099.01.01', generatedAt: new Date().toISOString(), tier: 'live' as const, models: [], quirks: [] };
    applyCatalog(db, {
      ...cat,
      specialistTextModels: [
        { platform: 'ovh', modelId: 'Olala-v1.0-translate', displayName: 'Olala Translate', enabled: true, task: 'translation', quotaLabel: 'Free tier' },
        { platform: 'ovh', modelId: 'Olala-v1.0-summarise', displayName: 'Olala Summarise', enabled: false, task: 'summarization' },
      ],
    });
    db.prepare("UPDATE media_models SET meta_json = ? WHERE platform = 'ovh' AND model_id = 'Olala-v1.0-translate'")
      .run(JSON.stringify({ premiumSince: '2026-10-01T00:00:00.000Z' }));

    const cli = fileURLToPath(new URL('../../scripts/export-catalog.ts', import.meta.url));
    const output = execFileSync(process.execPath, ['--import', 'tsx', cli, '--db', dbPath, '--stdout'], { encoding: 'utf8' });
    const doc = JSON.parse(output);
    expect(doc.counts.specialistTextModels).toBe(2);
    expect(doc.specialistTextModels).toEqual([
      {
        platform: 'ovh',
        modelId: 'Olala-v1.0-translate',
        displayName: 'Olala Translate',
        enabled: true,
        task: 'translation',
        quotaLabel: 'Free tier',
        premiumSince: '2026-10-01T00:00:00.000Z',
      },
      {
        platform: 'ovh',
        modelId: 'Olala-v1.0-summarise',
        displayName: 'Olala Summarise',
        enabled: false,
        task: 'summarization',
      },
    ]);

    // Re-applying the exported catalog restores the rows, including the
    // previously exported disable state.
    db.prepare("DELETE FROM media_models WHERE modality IN ('translation','summarization')").run();
    applyCatalog(db, doc);
    const rows = db.prepare(
      "SELECT platform, model_id, display_name, modality, enabled, quota_label FROM media_models WHERE modality IN ('translation','summarization') ORDER BY model_id",
    ).all();
    expect(rows).toEqual([
      { platform: 'ovh', model_id: 'Olala-v1.0-summarise', display_name: 'Olala Summarise', modality: 'summarization', enabled: 0, quota_label: '' },
      { platform: 'ovh', model_id: 'Olala-v1.0-translate', display_name: 'Olala Translate', modality: 'translation', enabled: 1, quota_label: 'Free tier' },
    ]);

    // An empty source DB omits the registry rather than emitting [].
    db.prepare("DELETE FROM media_models WHERE modality IN ('translation','summarization')").run();
    const empty = JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', cli, '--db', dbPath, '--stdout'], { encoding: 'utf8' }));
    expect('specialistTextModels' in empty).toBe(false);
    expect(empty.counts.specialistTextModels).toBe(0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
