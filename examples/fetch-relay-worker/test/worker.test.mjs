import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';

const RELAY_URL = 'https://relay.example.com/';
const RELAY_TOKEN = 'test-relay-token';

// Node exposes `crypto.subtle.digest` but not the Workers-only
// `crypto.subtle.timingSafeEqual`, so shim it before importing the worker.
const realSubtle = webcrypto.subtle;
globalThis.crypto = {
  randomUUID: webcrypto.randomUUID,
  subtle: {
    digest: realSubtle.digest.bind(realSubtle),
    timingSafeEqual(a, b) {
      const left = Buffer.from(a);
      const right = Buffer.from(b);
      return left.length === right.length && left.equals(right);
    },
  },
};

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
  const body = response.status === 204 ? null : await response.json();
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
