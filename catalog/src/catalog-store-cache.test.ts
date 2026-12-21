// #693: GET /v1/latest rebuilt, serialized and re-signed the whole catalog on
// every request (and even for ?since= 304s). The store now caches the live doc,
// its bytes and signature keyed by seed, answers ?since before building, and
// invalidates on replaceSeed / seed-file reload.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CatalogStore } from './catalog-store.ts';
import { LicenseStore } from './license-store.ts';
import { createFeedHandler } from './server.ts';
import { generateKeypair, publicKeyPem, verifyBytes } from './signing.ts';
import type { SeedCatalog } from './types.ts';

const LIMITS = { rpm: null, rpd: null, tpm: null, tpd: null };
const NOW = Date.parse('2026-11-08T00:00:00.000Z');

function seedOf(version: string, modelId = 'model-a'): SeedCatalog {
  return {
    version,
    models: [
      {
        platform: 'groq',
        modelId,
        displayName: modelId,
        intelligenceRank: 100,
        speedRank: 1,
        sizeLabel: 'Small',
        limits: LIMITS,
        monthlyTokenBudget: null,
        contextWindow: null,
        enabled: true,
        supportsVision: false,
        supportsTools: true,
      },
    ],
    quirks: [],
  };
}

test('CatalogStore caches the live document and payload bytes/signature until the seed changes (#693)', () => {
  const kp = generateKeypair();
  const privateKey = crypto.createPrivateKey({
    key: kp.privatePem,
    format: 'pem',
  });
  const store = new CatalogStore(seedOf('2026.11.06'));

  const first = store.liveDocument(NOW);
  const second = store.liveDocument(NOW + 5000);
  assert.equal(second, first, 'second liveDocument returns the cached object');

  const put1 = store.signedLivePayload(privateKey);
  const put2 = store.signedLivePayload(privateKey);
  assert.equal(put2.bytes, put1.bytes, 'serialized bytes are reused');
  assert.equal(put2.signature, put1.signature, 'signature is reused');
  assert.equal(verifyBytes(kp.publicPem, put1.bytes, put1.signature), true);
  const parsed = JSON.parse(put1.bytes.toString('utf8')) as {
    generatedAt: string;
    models: Array<{ modelId: string }>;
  };
  assert.deepEqual(
    parsed.models.map((m) => m.modelId),
    ['model-a'],
  );
  assert.equal(
    parsed.generatedAt,
    first.generatedAt,
    'generatedAt freezes with the cached document',
  );

  store.replaceSeed(seedOf('2026.11.07', 'model-b'));
  const after = store.signedLivePayload(privateKey);
  assert.notEqual(after.bytes, put1.bytes);
  assert.notEqual(after.signature, put1.signature);
  assert.equal(
    (JSON.parse(after.bytes.toString('utf8')) as { version: string }).version,
    '2026.11.07',
  );
  assert.equal(verifyBytes(kp.publicPem, after.bytes, after.signature), true);
  assert.equal(store.liveDocument(NOW).models[0].modelId, 'model-b');
});

test('CatalogStore invalidates the live cache when the seed file reloads (#693)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-store-cache-'));
  const seedPath = path.join(dir, 'seed.json');
  const write = (seed: SeedCatalog) => {
    fs.writeFileSync(seedPath, JSON.stringify(seed));
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(seedPath, future, future);
  };
  write(seedOf('2026.11.06', 'before'));
  const store = new CatalogStore(seedOf('2026.11.06', 'before'), seedPath);
  const first = store.liveDocument(NOW);
  assert.equal(store.liveDocument(NOW), first);
  write(seedOf('2026.11.07', 'after'));
  const reloaded = store.liveDocument(NOW);
  assert.notEqual(reloaded, first);
  assert.equal(reloaded.version, '2026.11.07');
  assert.deepEqual(
    reloaded.models.map((m) => m.modelId),
    ['after'],
  );
});

test('GET /v1/latest serves cached bytes/signature and 304s without building a document (#693)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-feed-cache-'));
  const licenseStore = new LicenseStore(path.join(dir, 'licenses.db'));
  const { key } = licenseStore.issue();
  const kp = generateKeypair();
  const privateKey = crypto.createPrivateKey({
    key: kp.privatePem,
    format: 'pem',
  });
  const catalogStore = new CatalogStore(seedOf('2026.11.06'));
  const publicPem = publicKeyPem(privateKey);

  let builds = 0;
  const internals = catalogStore as unknown as {
    buildInternalLive: (nowMs: number) => unknown;
  };
  const realBuild = internals.buildInternalLive.bind(catalogStore);
  internals.buildInternalLive = (nowMs: number) => {
    builds++;
    return realBuild(nowMs);
  };

  const server = http.createServer(
    createFeedHandler({ catalogStore, licenseStore, privateKey }),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = `http://127.0.0.1:${addr.port}`;
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          licenseStore.close();
          resolve();
        });
      }),
  );

  const first = await fetch(`${base}/v1/latest`);
  assert.equal(first.status, 200);
  const firstBytes = Buffer.from(await first.arrayBuffer());
  const firstSig = first.headers.get('x-catalog-signature');
  assert.ok(firstSig);
  assert.equal(verifyBytes(publicPem, firstBytes, firstSig), true);
  assert.equal(builds, 1);

  const second = await fetch(`${base}/v1/latest`);
  assert.equal(second.status, 200);
  const secondBytes = Buffer.from(await second.arrayBuffer());
  const secondSig = second.headers.get('x-catalog-signature');
  assert.deepEqual(secondBytes, firstBytes);
  assert.equal(secondSig, firstSig);
  assert.equal(builds, 1, 'second serve did not rebuild the document');

  const notModified = await fetch(`${base}/v1/latest?since=2026.11.06:monthly`);
  assert.equal(notModified.status, 304);
  assert.equal(builds, 1, '?since= answered without building a document');

  const live = await fetch(`${base}/v1/latest`, {
    headers: { Authorization: `Bearer ${key}` },
  });
  assert.equal(live.status, 200);
  const liveBytes = Buffer.from(await live.arrayBuffer());
  const liveSig = live.headers.get('x-catalog-signature');
  assert.ok(liveSig);
  assert.equal(verifyBytes(publicPem, liveBytes, liveSig), true);
  assert.equal(builds, 2);
  const liveRepeat = await fetch(`${base}/v1/latest`, {
    headers: { Authorization: `Bearer ${key}` },
  });
  const liveRepeatBytes = Buffer.from(await liveRepeat.arrayBuffer());
  assert.deepEqual(liveRepeatBytes, liveBytes);
  assert.equal(liveRepeat.headers.get('x-catalog-signature'), liveSig);
  assert.equal(builds, 2);
});

test('?since fast path observes a seed-file reload and answers 200 with the new version (#700)', async (t) => {
  // The 304 check reads catalogStore.version, whose getter calls
  // maybeReloadSeed(); a seed update while a client polls ?since=<old>
  // must therefore be observed (200 with the new version), never a stale
  // 304 forever.
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'librepool-feed-since-reload-'),
  );
  const seedPath = path.join(dir, 'seed.json');
  const write = (seed: SeedCatalog) => {
    fs.writeFileSync(seedPath, JSON.stringify(seed));
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(seedPath, future, future);
  };
  write(seedOf('2026.11.06', 'old-model'));
  const licenseStore = new LicenseStore(path.join(dir, 'licenses.db'));
  const kp = generateKeypair();
  const privateKey = crypto.createPrivateKey({
    key: kp.privatePem,
    format: 'pem',
  });
  const catalogStore = new CatalogStore(
    seedOf('2026.11.06', 'old-model'),
    seedPath,
  );
  const server = http.createServer(
    createFeedHandler({ catalogStore, licenseStore, privateKey }),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = `http://127.0.0.1:${addr.port}`;
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          licenseStore.close();
          resolve();
        });
      }),
  );

  const unchanged = await fetch(`${base}/v1/latest?since=2026.11.06:monthly`);
  assert.equal(unchanged.status, 304);

  write(seedOf('2026.11.07', 'new-model'));
  const reloaded = await fetch(`${base}/v1/latest?since=2026.11.06:monthly`);
  assert.equal(
    reloaded.status,
    200,
    'seed reload must be observed by the ?since fast path',
  );
  const doc = JSON.parse(
    Buffer.from(await reloaded.arrayBuffer()).toString('utf8'),
  ) as {
    version: string;
    models: Array<{ modelId: string }>;
  };
  assert.equal(doc.version, '2026.11.07');
  assert.deepEqual(
    doc.models.map((m) => m.modelId),
    ['new-model'],
  );

  const nowCurrent = await fetch(`${base}/v1/latest?since=2026.11.07:monthly`);
  assert.equal(nowCurrent.status, 304);
});

test('CatalogStore rebuilds the live cache when the seed version changes in place (#693)', () => {
  const seed = seedOf('2026.11.06', 'before');
  const store = new CatalogStore(seed);
  const first = store.liveDocument(NOW);
  assert.equal(store.liveDocument(NOW), first);
  seed.version = '2026.11.07';
  const rebuilt = store.liveDocument(NOW);
  assert.notEqual(
    rebuilt,
    first,
    'a version change invalidates the cached live document',
  );
  assert.equal(rebuilt.version, '2026.11.07');
});
