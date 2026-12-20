import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

// #317: every GitHub Actions job must declare timeout-minutes, otherwise a
// hung test/build burns GitHub's 6-hour default per job leg.
const workflows = new URL('../.github/workflows/', import.meta.url);

function jobsOf(source) {
  const lines = source.split(/\r?\n/);
  const jobsStart = lines.findIndex(line => /^jobs:\s*$/.test(line));
  assert.ok(jobsStart >= 0, 'workflow has a jobs block');
  const jobs = new Map();
  for (let i = jobsStart + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\S/.test(line)) break;
    const match = /^  ([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (!match) continue;
    const body = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j];
      if (/^\S/.test(next) || /^  [A-Za-z0-9_-]+:\s*$/.test(next)) break;
      body.push(next);
    }
    jobs.set(match[1], body.join('\n'));
  }
  return jobs;
}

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
