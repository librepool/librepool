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
  const match = [...allJobs].find(([name]) => name === 'catalog-desktop');
  assert.ok(match, 'no CI job runs the catalog typecheck');
  const [name, lines] = match;
  const block = lines.join('\n');

  assert.match(block, /node-version:\s*\[\s*['"]22['"]\s*,\s*['"]24['"]\s*\]/, `${name}: matrix runs Node 22 and 24`);
  assert.match(block, /node-version:\s*\$\{\{\s*matrix\.node-version\s*\}\}/, `${name}: setup-node uses the matrix node version`);
  assert.match(block, /run: npm ci(?:\s|$)/, `${name}: root npm ci (desktop imports server/src)`);
  assert.match(block, /working-directory: catalog/, `${name}: catalog commands`);
  assert.match(block, /run: npm ci && npm test && npm run typecheck/, `${name}: catalog suite + typecheck`);
  assert.match(block, /working-directory: desktop/, `${name}: desktop commands`);
  assert.match(block, /run: npm ci && npm test/, `${name}: desktop suite`);

  const testJob = allJobs.get('test')?.join('\n') ?? '';
  for (const action of ['actions/checkout', 'actions/setup-node']) {
    const pattern = new RegExp(`uses: ${action}@([a-f0-9]+)\\s+#\\s*(\\S+)`);
    const expected = testJob.match(pattern);
    assert.ok(expected, `test job pins ${action}`);
    const actual = block.match(pattern);
    assert.ok(actual, `${name} pins ${action}`);
    assert.equal(actual[1], expected[1], `${name} pins ${action} to the same SHA`);
    assert.equal(actual[2], expected[2], `${name} pins ${action} to the same version comment`);
  }
});

test('CI workflow pins GITHUB_TOKEN to contents: read', () => {
  const topLevel = workflow.split(/^jobs:\s*$/m)[0] ?? '';
  const match = topLevel.match(/^permissions:\s*\n((?:  [^\n]*\n?)+)/m);
  assert.ok(match, 'ci.yml has a top-level permissions block');
  assert.match(match[1], /^\s+contents:\s*read\s*(?:#.*)?$/m, 'ci.yml grants contents: read');
  assert.equal((match[1].match(/^\s+\S/mg) ?? []).length, 1, 'ci.yml grants no extra token scopes');
});
