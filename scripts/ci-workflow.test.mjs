import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');

// Split the top-level jobs so assertions target the catalog/desktop job rather
// than matching commands or Node versions from the existing test matrix.
function jobs() {
  const result = new Map();
  let current = null;
  let inJobs = false;
  for (const line of workflow.split('\n')) {
    if (/^jobs:\s*$/.test(line)) {
      inJobs = true;
      continue;
    }
    if (inJobs && /^\S/.test(line)) inJobs = false;
    if (!inJobs) continue;
    const header = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
    if (header) {
      current = header[1];
      result.set(current, []);
    } else if (current) {
      result.get(current).push(line);
    }
  }
  return result;
}

test('CI runs catalog and desktop suites on Node 22 and 24', () => {
  const allJobs = jobs();
  const match = [...allJobs].find(([, lines]) =>
    lines.some(line => line.includes('catalog') && /npm run typecheck/.test(lines.join('\n'))));
  assert.ok(match, 'no CI job runs the catalog typecheck');
  const [name, lines] = match;
  const block = lines.join('\n');

  for (const version of ['22', '24']) {
    assert.match(block, new RegExp(`node-version:[^\\n]*['"]?${version}['"]?`), `${name}: Node ${version}`);
  }
  assert.match(block, /run: npm ci(?:\s|$)/, `${name}: root npm ci (desktop imports server/src)`);
  assert.match(block, /working-directory: catalog/, `${name}: catalog commands`);
  assert.match(block, /run: npm ci && npm test && npm run typecheck/, `${name}: catalog suite + typecheck`);
  assert.match(block, /working-directory: desktop/, `${name}: desktop commands`);
  assert.match(block, /run: npm ci && npm test/, `${name}: desktop suite`);

  const testJob = allJobs.get('test')?.join('\n') ?? '';
  for (const action of ['actions/checkout', 'actions/setup-node']) {
    const pattern = new RegExp(`uses: ${action}@([a-f0-9]+)`);
    const expected = testJob.match(pattern)?.[1];
    assert.ok(expected, `test job pins ${action}`);
    assert.equal(block.match(pattern)?.[1], expected, `${name} pins ${action} to the same SHA`);
  }
});
