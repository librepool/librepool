import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const seed = JSON.parse(
  readFileSync(
    resolve(import.meta.dirname, '../data/seed-catalog.json'),
    'utf8',
  ),
) as {
  models: Array<{ platform: string; modelId: string; enabled: boolean }>;
};

test('the expired Meta muse-ember-1.1 promo row is not seeded (#342)', () => {
  const metaRows = seed.models.filter(
    (m) => m.platform === 'meta' && m.enabled,
  );
  assert.deepEqual(metaRows, []);
  const promoRows = seed.models.filter(
    (m) =>
      m.modelId === 'muse-ember-1.1' || m.modelId.startsWith('muse-ember-1.1:'),
  );
  assert.deepEqual(promoRows, []);
});
