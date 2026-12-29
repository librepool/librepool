import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CatalogStore, loadSeed } from './catalog-store.ts';
import { defaultScrapedModel } from './scraper.ts';
import {
  buildLiveDocument,
  buildMonthlySnapshot,
  FREE_LAG_MS,
  isFreeVisible,
} from './snapshot.ts';
import type { Catalog } from './types.ts';

const NOW = Date.parse('2026-11-07T00:00:00.000Z');
// 15-day cutoff at NOW is 2026-10-23T00:00:00Z.
assert.equal(FREE_LAG_MS, 15 * 24 * 60 * 60 * 1000);

test('isFreeVisible: absent premiumSince is always free', () => {
  assert.equal(isFreeVisible(undefined, NOW), true);
  assert.equal(isFreeVisible(null, NOW), true);
});

test('isFreeVisible: exactly 15 days old is free, one second younger is not', () => {
  assert.equal(isFreeVisible('2026-10-23T00:00:00.000Z', NOW), true);
  assert.equal(isFreeVisible('2026-10-23T00:00:01.000Z', NOW), false);
  assert.equal(isFreeVisible('2026-11-06T00:00:00.000Z', NOW), false);
});

test('isFreeVisible: unreadable stamp fails closed (loadSeed rejects such seeds)', () => {
  assert.equal(isFreeVisible('not-a-date', NOW), false);
  assert.equal(isFreeVisible('', NOW), false);
});

function liveDoc(): Catalog {
  const limits = { rpm: null, rpd: null, tpm: null, tpd: null };
  return {
    version: '2026.11.06',
    generatedAt: '2026-11-06T00:00:00.000Z',
    tier: 'live',
    models: [
      {
        platform: 'groq',
        modelId: 'old-chat',
        displayName: 'Old',
        intelligenceRank: 100,
        speedRank: 1,
        sizeLabel: 'Small',
        limits,
        monthlyTokenBudget: null,
        contextWindow: null,
        enabled: true,
        supportsVision: false,
        supportsTools: true,
        premiumSince: '2026-09-01T00:00:00.000Z',
      },
      {
        platform: 'groq',
        modelId: 'new-chat',
        displayName: 'New',
        intelligenceRank: 100,
        speedRank: 1,
        sizeLabel: 'Small',
        limits,
        monthlyTokenBudget: null,
        contextWindow: null,
        enabled: true,
        supportsVision: false,
        supportsTools: true,
        premiumSince: '2026-11-05T00:00:00.000Z',
      },
      {
        platform: 'mistral',
        modelId: 'grandfathered',
        displayName: 'Grandfathered',
        intelligenceRank: 100,
        speedRank: 1,
        sizeLabel: 'Small',
        limits,
        monthlyTokenBudget: null,
        contextWindow: null,
        enabled: true,
        supportsVision: false,
        supportsTools: true,
      },
    ],
    embeddings: [
      {
        family: 'f',
        platform: 'google',
        modelId: 'old-emb',
        displayName: 'Old Emb',
        dimensions: 768,
        maxInputTokens: null,
        priority: 1,
        enabled: true,
        quotaLabel: '',
        premiumSince: '2026-09-01T00:00:00.000Z',
      },
      {
        family: 'f',
        platform: 'google',
        modelId: 'new-emb',
        displayName: 'New Emb',
        dimensions: 768,
        maxInputTokens: null,
        priority: 2,
        enabled: true,
        quotaLabel: '',
        premiumSince: '2026-11-02T00:00:00.000Z',
      },
    ],
    transcriptionModels: [
      {
        platform: 'mistral',
        modelId: 'old-stt',
        displayName: 'Old STT',
        priority: 1,
        enabled: true,
        premiumSince: '2026-10-10T00:00:00.000Z',
      },
      {
        platform: 'groq',
        modelId: 'new-stt',
        displayName: 'New STT',
        priority: 2,
        enabled: true,
        premiumSince: '2026-11-03T00:00:00.000Z',
      },
    ],
    videoModels: [
      {
        platform: 'pollinations',
        modelId: 'old-video',
        displayName: 'Old Video',
        priority: 1,
        enabled: true,
        premiumSince: '2026-10-20T00:00:00.000Z',
      },
    ],
    searchEngines: [
      {
        platform: 'tavily',
        engineId: 'old-search',
        displayName: 'Old Search',
        priority: 1,
        enabled: true,
        premiumSince: '2026-09-01T00:00:00.000Z',
      },
      {
        platform: 'exa',
        engineId: 'new-search',
        displayName: 'New Search',
        priority: 2,
        enabled: true,
        premiumSince: '2026-11-04T00:00:00.000Z',
      },
    ],
    decisionModels: [
      {
        platform: 'cloudflare',
        modelId: 'old-decision',
        displayName: 'Old Decision',
        priority: 1,
        enabled: true,
        premiumSince: '2026-10-05T00:00:00.000Z',
      },
      {
        platform: 'cloudflare',
        modelId: 'new-decision',
        displayName: 'New Decision',
        priority: 2,
        enabled: true,
        premiumSince: '2026-11-06T00:00:00.000Z',
      },
    ],
    specialistTextModels: [
      {
        platform: 'ovh',
        modelId: 'old-spec',
        displayName: 'Old Specialist',
        enabled: true,
        task: 'translation',
        quotaLabel: 'Free',
        premiumSince: '2026-10-01T00:00:00.000Z',
      },
      {
        platform: 'tanod',
        modelId: 'new-spec',
        displayName: 'New Specialist',
        enabled: true,
        task: 'summarization',
        premiumSince: '2026-11-05T00:00:00.000Z',
      },
    ],
    quirks: [],
  };
}

test('monthly snapshot keeps only entries 15+ days old, in every section', () => {
  const monthly = buildMonthlySnapshot(liveDoc(), NOW);
  assert.equal(monthly.tier, 'monthly');
  assert.equal(monthly.version, '2026.11.06');
  assert.deepEqual(monthly.models.map((m) => m.modelId).sort(), [
    'grandfathered',
    'old-chat',
  ]);
  assert.deepEqual(
    (monthly.embeddings ?? []).map((m) => m.modelId),
    ['old-emb'],
  );
  assert.deepEqual(
    (monthly.transcriptionModels ?? []).map((m) => m.modelId),
    ['old-stt'],
  );
  assert.deepEqual(
    (monthly.videoModels ?? []).map((m) => m.modelId),
    ['old-video'],
  );
  assert.deepEqual(
    (monthly.searchEngines ?? []).map((m) => m.engineId),
    ['old-search'],
  );
  assert.deepEqual(
    (monthly.decisionModels ?? []).map((m) => m.modelId),
    ['old-decision'],
  );
  assert.deepEqual(
    (monthly.specialistTextModels ?? []).map((m) => m.modelId),
    ['old-spec'],
  );
  assert.equal('premiumSince' in monthly.specialistTextModels![0], false);
});

test('specialist text models: live document serves them stripped and monthly drops young rows', () => {
  const live = liveDoc();
  const served = buildLiveDocument(live, live.models, NOW);
  assert.deepEqual(
    (served.specialistTextModels ?? []).map((m) => m.modelId),
    ['old-spec', 'new-spec'],
  );
  assert.equal('premiumSince' in served.specialistTextModels![0], false);
  assert.equal(served.specialistTextModels![0].task, 'translation');
  assert.equal(served.specialistTextModels![0].quotaLabel, 'Free');
  const monthly = buildMonthlySnapshot(live, NOW);
  assert.deepEqual(
    (monthly.specialistTextModels ?? []).map((m) => m.modelId),
    ['old-spec'],
  );
});

test('live and monthly documents preserve unset capability flags (#367)', () => {
  const row = defaultScrapedModel(
    'google',
    'gemini-2.5-flash',
    '2026-09-01T00:00:00.000Z',
  );
  const live = buildLiveDocument(
    {
      version: '2026.11.06',
      generatedAt: '2026-11-06T00:00:00.000Z',
      tier: 'live',
      models: [row],
      quirks: [],
    },
    [row],
    NOW,
  );
  assert.equal(live.models[0].supportsVision, null);
  assert.equal(live.models[0].supportsTools, null);
  const monthly = buildMonthlySnapshot(live, NOW);
  assert.equal(monthly.models[0].supportsVision, null);
  assert.equal(monthly.models[0].supportsTools, null);
});

test('monthly snapshot coerces a null monthlyTokenBudget to empty string', () => {
  const monthly = buildMonthlySnapshot(liveDoc(), NOW);
  // The router's models.monthly_token_budget is TEXT NOT NULL DEFAULT '' —
  // a null budget in the served document would fail the whole sync.
  for (const m of monthly.models) {
    assert.equal(typeof m.monthlyTokenBudget, 'string');
  }
  assert.equal(
    monthly.models.find((m) => m.modelId === 'old-chat')!.monthlyTokenBudget,
    '',
  );
});

test('monthly snapshot names live-only platforms in managedPlatforms', () => {
  const monthly = buildMonthlySnapshot(liveDoc(), NOW);
  // groq (new-chat, new-stt), google (new-emb), exa (new-search),
  // cloudflare (new-decision), tanod (new-spec) still have live-only rows;
  // mistral/tavily/pollinations do not.
  assert.deepEqual(monthly.managedPlatforms, [
    'cloudflare',
    'exa',
    'google',
    'groq',
    'tanod',
  ]);
});

test('monthly snapshot strips feed-internal fields from chat models', () => {
  const doc = liveDoc();
  doc.models[0].benchmarks = { aa: 50, llmstats: 50, benchlm: 50 };
  const monthly = buildMonthlySnapshot(doc, NOW);
  const old = monthly.models.find((m) => m.modelId === 'old-chat')!;
  assert.equal('premiumSince' in old, false);
  assert.equal('benchmarks' in old, false);
  // Search/decision entries keep premiumSince (the router stores it).
  assert.equal(
    monthly.searchEngines![0].premiumSince,
    '2026-09-01T00:00:00.000Z',
  );
  assert.equal(
    monthly.decisionModels![0].premiumSince,
    '2026-10-05T00:00:00.000Z',
  );
});

function seedModel(modelId: string, premiumSince?: string) {
  return {
    platform: 'groq',
    modelId,
    displayName: modelId,
    intelligenceRank: 100,
    speedRank: 1,
    sizeLabel: 'Small',
    limits: { rpm: null, rpd: null, tpm: null, tpd: null },
    monthlyTokenBudget: null,
    contextWindow: null,
    enabled: true,
    supportsVision: false,
    supportsTools: true,
    ...(premiumSince === undefined ? {} : { premiumSince }),
  };
}

function writeSeedFile(seedPath: string, models: unknown[]): void {
  fs.writeFileSync(
    seedPath,
    JSON.stringify({
      version: '2026.11.06',
      generatedAt: '2026-11-06T00:00:00.000Z',
      tier: 'live',
      models,
      quirks: [],
    }),
  );
}

test('loadSeed rejects a seed whose second model has a malformed premiumSince, naming it', () => {
  const seedPath = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-seed-stamp-')),
    'seed.json',
  );
  writeSeedFile(seedPath, [
    seedModel('first-model', '2026-11-01T00:00:00.000Z'),
    seedModel('second-model', '2026-13-01'),
  ]);
  assert.throws(
    () => loadSeed(seedPath),
    /unreadable premiumSince .* on groq:second-model/,
  );
});

test('loadSeed rejects non-ISO premiumSince stamps (slash date, dropped trailing Z)', () => {
  const seedPath = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-seed-stamp-')),
    'seed.json',
  );
  for (const stamp of ['2026/01/05', '2026-11-05T00:00:00.000']) {
    writeSeedFile(seedPath, [
      seedModel('first-model'),
      seedModel('second-model', stamp),
    ]);
    assert.throws(
      () => loadSeed(seedPath),
      /unreadable premiumSince .* on groq:second-model/,
    );
  }
});

test('loadSeed validates premiumSince on specialist text models', () => {
  const seedPath = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-seed-specialist-')),
    'seed.json',
  );
  fs.writeFileSync(
    seedPath,
    JSON.stringify({
      version: '2026.11.06',
      generatedAt: '2026-11-06T00:00:00.000Z',
      tier: 'live',
      models: [],
      specialistTextModels: [
        {
          platform: 'ovh',
          modelId: 'Olala-v1.0-translate',
          displayName: 'Olala',
          enabled: true,
          task: 'translation',
          premiumSince: '2026/01/05',
        },
      ],
      quirks: [],
    }),
  );
  assert.throws(
    () => loadSeed(seedPath),
    /unreadable premiumSince .* on ovh:Olala-v1\.0-translate/,
  );
});

test('loadSeed rejects a premiumSince more than a year in the future, naming the entry', () => {
  const seedPath = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-seed-stamp-')),
    'seed.json',
  );
  const future = new Date(Date.now() + 400 * 24 * 60 * 60 * 1000).toISOString();
  writeSeedFile(seedPath, [
    seedModel('first-model'),
    seedModel('second-model', future),
  ]);
  assert.throws(
    () => loadSeed(seedPath),
    /future premiumSince .* on groq:second-model/,
  );
});

test('CatalogStore reloads the seed when its file changes (daily rankings job)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-store-reload-'));
  const seedPath = path.join(dir, 'seed.json');
  const limits = { rpm: null, rpd: null, tpm: null, tpd: null };
  const model = (modelId: string) => ({
    platform: 'groq',
    modelId,
    displayName: modelId,
    intelligenceRank: 100,
    speedRank: 1,
    sizeLabel: 'Small',
    limits,
    monthlyTokenBudget: null,
    contextWindow: null,
    enabled: true,
    supportsVision: false,
    supportsTools: true,
  });
  const writeSeed = (version: string, models: ReturnType<typeof model>[]) => {
    fs.writeFileSync(
      seedPath,
      JSON.stringify({
        version,
        generatedAt: '2026-11-06T00:00:00.000Z',
        tier: 'live',
        models,
        quirks: [],
      }),
    );
  };
  writeSeed('2026.11.06', [model('before')]);
  const store = new CatalogStore(loadSeed(seedPath), seedPath);
  assert.deepEqual(
    store.liveDocument(NOW).models.map((m) => m.modelId),
    ['before'],
  );
  // Simulate the daily job rewriting the seed (newer mtime), no restart.
  writeSeed('2026.11.07', [model('after')]);
  const future = new Date(Date.now() + 2000);
  fs.utimesSync(seedPath, future, future);
  const doc = store.liveDocument(NOW);
  assert.equal(doc.version, '2026.11.07');
  assert.deepEqual(
    doc.models.map((m) => m.modelId),
    ['after'],
  );
  // An invalid rewrite keeps serving the last good seed.
  fs.writeFileSync(seedPath, '{broken');
  const future2 = new Date(Date.now() + 4000);
  fs.utimesSync(seedPath, future2, future2);
  assert.deepEqual(
    store.liveDocument(NOW).models.map((m) => m.modelId),
    ['after'],
  );
  // A well-formed JSON rewrite with a malformed premiumSince is rejected the
  // same way (shape parsing alone would reload it).
  fs.writeFileSync(
    seedPath,
    JSON.stringify({
      version: '2026.11.08',
      generatedAt: '2026-11-08T00:00:00.000Z',
      tier: 'live',
      quirks: [],
      models: [{ ...model('bad-stamp'), premiumSince: '2026/01/05' }],
    }),
  );
  const future3 = new Date(Date.now() + 6000);
  fs.utimesSync(seedPath, future3, future3);
  assert.deepEqual(
    store.liveDocument(NOW).models.map((m) => m.modelId),
    ['after'],
  );
});

test('CatalogStore warns once per broken seed fingerprint while serving the last good seed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-store-broken-'));
  const seedPath = path.join(dir, 'seed.json');
  const limits = { rpm: null, rpd: null, tpm: null, tpd: null };
  const model = (modelId: string) => ({
    platform: 'groq',
    modelId,
    displayName: modelId,
    intelligenceRank: 100,
    speedRank: 1,
    sizeLabel: 'Small',
    limits,
    monthlyTokenBudget: null,
    contextWindow: null,
    enabled: true,
    supportsVision: false,
    supportsTools: true,
  });
  const writeGood = (version: string) => {
    fs.writeFileSync(
      seedPath,
      JSON.stringify({
        version,
        generatedAt: '2026-11-06T00:00:00.000Z',
        tier: 'live',
        models: [model('good')],
        quirks: [],
      }),
    );
  };
  writeGood('2026.11.06');
  const store = new CatalogStore(loadSeed(seedPath), seedPath);

  // Drive the 5s retry throttle deterministically.
  const realNow = Date.now.bind(Date);
  let fakeNow = realNow();
  Date.now = () => fakeNow;
  const warns: string[] = [];
  const realWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warns.push(args.join(' '));
  };
  try {
    // A broken rewrite keeps the last good seed and warns exactly once.
    fs.writeFileSync(seedPath, '{broken');
    fakeNow += 2000;
    fs.utimesSync(seedPath, new Date(fakeNow), new Date(fakeNow));
    assert.deepEqual(
      store.liveDocument(NOW).models.map((m) => m.modelId),
      ['good'],
    );
    assert.equal(warns.length, 1);
    assert.match(warns[0], /seed reload failed for .*/);
    assert.match(warns[0], /serving last good seed/);

    // Throttled retries of the same broken file fail again but stay quiet.
    fakeNow += 6000;
    store.liveDocument(NOW);
    assert.equal(warns.length, 1);

    // A different broken rewrite (new fingerprint) warns again.
    fs.writeFileSync(seedPath, '{broken-again');
    fakeNow += 2000;
    fs.utimesSync(seedPath, new Date(fakeNow), new Date(fakeNow));
    store.liveDocument(NOW);
    assert.equal(warns.length, 2);

    // Recovery to a good seed is silent.
    writeGood('2026.11.07');
    fakeNow += 2000;
    fs.utimesSync(seedPath, new Date(fakeNow), new Date(fakeNow));
    assert.equal(store.liveDocument(NOW).version, '2026.11.07');
    assert.equal(warns.length, 2);
  } finally {
    console.warn = realWarn;
    Date.now = realNow;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
