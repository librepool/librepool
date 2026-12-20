import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

// #317: every GitHub Actions job must declare timeout-minutes, otherwise a
// hung test/build burns GitHub's 6-hour default per job leg.
const workflows = new URL('../.github/workflows/', import.meta.url);

function jobsOf(source) {
  const lines = source.split(/\r?\n/);
  const jobs = new Map();
  let inJobs = false;
  let current = null;
  for (const line of lines) {
    if (/^jobs:\s*$/.test(line)) {
      inJobs = true;
      current = null;
      continue;
    }
    if (/^\S/.test(line)) {
      // Another top-level key ends the jobs block, but keep scanning so a
      // later top-level key can never hide a jobs block or job (#317).
      inJobs = false;
      current = null;
      continue;
    }
    if (!inJobs) continue;
    const match = /^  ([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (match) {
      current = match[1];
      jobs.set(current, []);
      continue;
    }
    if (current) jobs.get(current).push(line);
  }
  return new Map([...jobs].map(([name, body]) => [name, body.join('\n')]));
}

test('job parser still sees jobs when jobs is not the last top-level key', () => {
  const source = [
    'name: x',
    'on:',
    '  push:',
    'jobs:',
    '  first:',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 5',
    'permissions:',
    '  contents: read',
    'env:',
    '  FOO: bar',
  ].join('\n');
  const jobs = jobsOf(source);
  assert.deepEqual([...jobs.keys()], ['first']);
  assert.match(jobs.get('first'), /timeout-minutes: 5/);
});

test('every job in every workflow sets timeout-minutes', () => {
  const files = readdirSync(workflows).filter(name => /\.ya?ml$/.test(name));
  assert.ok(files.length > 0);
  for (const file of files) {
    const source = readFileSync(new URL(file, workflows), 'utf8');
    const jobs = jobsOf(source);
    assert.ok(jobs.size > 0, `${file} has jobs`);
    for (const [name, body] of jobs) {
      const match = /^    timeout-minutes:\s*(\d+)\s*$/m.exec(body);
      assert.ok(match, `${file} job ${name} sets timeout-minutes`);
      const minutes = Number(match[1]);
      assert.ok(minutes >= 1 && minutes <= 360, `${file} job ${name} timeout-minutes is sane`);
    }
  }
});
