import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// #258: the build stage does `COPY . .`, so host-installed dependency trees
// and local license-service state under non-workspace packages would ride the
// Docker build context and bust its layer cache. Keep them ignored.
const ignore = readFileSync(new URL('../.dockerignore', import.meta.url), 'utf8')
  .split('\n')
  .map(line => line.trim())
  .filter(line => line && !line.startsWith('#'));

test('.dockerignore excludes every package node_modules tree in the repo', () => {
  for (const pkg of ['cli', 'catalog', 'desktop', 'client', 'server', 'shared']) {
    assert.ok(ignore.includes(`${pkg}/node_modules`), `${pkg}/node_modules is ignored`);
  }
  assert.ok(ignore.includes('node_modules'), 'root node_modules is ignored');
});

test('.dockerignore excludes desktop build output and catalog local license data', () => {
  assert.ok(ignore.includes('desktop/build'), 'desktop/build is ignored');
  assert.ok(ignore.includes('catalog/data'), 'catalog/data is ignored');
});
