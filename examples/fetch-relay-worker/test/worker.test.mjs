import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';

const RELAY_URL = 'https://relay.example.com/';
const RELAY_TOKEN = 'test-relay-token';

// Node exposes `crypto.subtle.digest` but not the Workers-only
// `crypto.subtle.timingSafeEqual`, so add it to the real webcrypto before
// importing the worker. Augmenting (instead of replacing) `crypto` keeps the
// rest of the platform surface available and in sync with the Workers runtime.
globalThis.crypto ??= webcrypto;
Object.defineProperty(globalThis.crypto.subtle, 'timingSafeEqual', {
  value(a, b) {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    return left.length === right.length && left.equals(right);
  },
  configurable: true,
});

const { default: worker } = await import('../src/index.js');

let fetchedTargets = [];
const realFetch = globalThis.fetch;

function relayRequest(target) {
  return new Request(RELAY_URL, {
    method: 'GET',
    headers: {
      'Fetch-Relay-Authorization': `Bearer ${RELAY_TOKEN}`,
      'Fetch-Relay-Target': target,
    },
  });
}

async function callWorker(target) {
  const response = await worker.fetch(relayRequest(target), { RELAY_TOKEN });
  if (response.status === 204) return { status: response.status, body: null };
  // Errors are JSON; forwarded upstream bodies are passed through verbatim.
  const isJson = (response.headers.get('content-type') || '').includes('json');
  const body = isJson ? await response.json() : await response.text();
  return { status: response.status, body };
}

before(() => {
  globalThis.fetch = async (input) => {
    fetchedTargets.push(String(input));
    return new Response('upstream-ok', { status: 200 });
  };
});

after(() => {
  globalThis.fetch = realFetch;
});

beforeEach(() => {
  fetchedTargets = [];
});

test('rejects trailing-dot localhost forms before fetching', async () => {
  for (const target of [
    'http://localhost./admin',
    'http://foo.localhost./x',
    'http://service.local./x',
    'http://metadata.google.internal./computeMetadata',
  ]) {
    const { status, body } = await callWorker(target);
    assert.equal(status, 400, `${target} should be rejected`);
    assert.equal(body.error, 'local_target_forbidden', `${target} should be a local target`);
  }
  assert.deepEqual(fetchedTargets, []);
});

test('rejects trailing-dot relay loop forms before fetching', async () => {
  const { status, body } = await callWorker('https://relay.example.com./admin');
  assert.equal(status, 400);
  assert.equal(body.error, 'relay_loop_forbidden');
  assert.deepEqual(fetchedTargets, []);
});

test('still rejects the plain local and relay-loop forms', async () => {
  assert.equal((await callWorker('http://localhost/admin')).body.error, 'local_target_forbidden');
  assert.equal((await callWorker('http://service.local/x')).body.error, 'local_target_forbidden');
  assert.equal((await callWorker(RELAY_URL)).body.error, 'relay_loop_forbidden');
  assert.deepEqual(fetchedTargets, []);
});

test('forwards public targets', async () => {
  const { status } = await callWorker('https://example.com/data');
  assert.equal(status, 200);
  assert.deepEqual(fetchedTargets, ['https://example.com/data']);
});
