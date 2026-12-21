import crypto from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, getSetting, initDb, setSetting } from '../../db/index.js';
import { catalogShapeProblems, syncCatalog } from '../../services/catalog-sync.js';

// #199: catalogShapeProblems is the only guard between a fetched catalog and
// applyCatalog. Its models walk must validate every field applyCatalog binds,
// with path-labelled diagnostics instead of raw SQLite NOT NULL/bind errors.

const validModel = {
  platform: 'groq',
  modelId: 'x',
  displayName: 'X',
  intelligenceRank: 100,
  speedRank: 5,
  sizeLabel: 'Medium',
  limits: { rpm: 20, rpd: 100, tpm: 10000, tpd: null },
  monthlyTokenBudget: null,
  contextWindow: null,
  enabled: true,
  supportsVision: false,
  supportsTools: true,
};

function base(extra: Record<string, unknown> = {}) {
  return {
    version: '2099.01.01',
    generatedAt: new Date().toISOString(),
    tier: 'live',
    models: [validModel],
    quirks: [],
    ...extra,
  };
}

function problemsFor(models: unknown[]): string[] {
  return catalogShapeProblems(base({ models }));
}

describe('catalogShapeProblems validates model fields (#199)', () => {
  it('accepts a fully populated model with nullable fields set to null', () => {
    expect(problemsFor([{
      ...validModel,
      contextWindow: null,
      monthlyTokenBudget: null,
      limits: { rpm: null, rpd: null, tpm: null, tpd: null },
    }])).toEqual([]);
  });

  it('reports the minimal repro doc as a path-labelled problem', () => {
    const problems = problemsFor([
      { platform: 'groq', modelId: 'x', displayName: 'X', enabled: true, limits: {} },
    ]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^models\[0\] /);
  });

  it.each([
    ['intelligenceRank'],
    ['speedRank'],
    ['sizeLabel'],
    ['contextWindow'],
    ['monthlyTokenBudget'],
  ])('rejects a model omitting required %s', (field) => {
    const model: Record<string, unknown> = { ...validModel };
    delete model[field];
    const problems = problemsFor([model]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`models[0] ${field}`);
  });

  it.each(['rpm', 'rpd', 'tpm', 'tpd'])('rejects a model omitting limits.%s', (field) => {
    const limits: Record<string, unknown> = { ...validModel.limits };
    delete limits[field];
    const problems = problemsFor([{ ...validModel, limits }]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`models[0] limits.${field}`);
  });

  it('rejects missing or non-object limits', () => {
    expect(problemsFor([{ ...validModel, limits: undefined }])[0]).toContain('models[0] limits');
    expect(problemsFor([{ ...validModel, limits: null }])[0]).toContain('models[0] limits');
    expect(problemsFor([{ ...validModel, limits: 'nope' }])[0]).toContain('models[0] limits');
    expect(problemsFor([{ ...validModel, limits: [] }])[0]).toContain('models[0] limits');
  });

  it.each([
    ['intelligenceRank', 1.5],
    ['intelligenceRank', Number.NaN],
    ['intelligenceRank', Number.POSITIVE_INFINITY],
    ['speedRank', '5'],
    ['speedRank', Number.NaN],
    ['sizeLabel', 3],
    ['contextWindow', '8192'],
    ['contextWindow', Number.NaN],
    ['contextWindow', Number.POSITIVE_INFINITY],
    ['monthlyTokenBudget', 123],
    ['limits.rpm', '20'],
    ['limits.rpm', Number.NaN],
    ['limits.rpd', Number.POSITIVE_INFINITY],
    ['limits.tpm', -1.5],
  ])('rejects invalid %s=%s', (field, value) => {
    const model: Record<string, any> = { ...validModel, limits: { ...validModel.limits } };
    if (field.startsWith('limits.')) model.limits[field.slice('limits.'.length)] = value;
    else model[field] = value;
    const problems = problemsFor([model]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`models[0] ${field}`);
  });

  it('accepts absent/null capability flags (#2260 unknown) and rejects non-boolean values', () => {
    const withoutFlags = { ...validModel } as Record<string, unknown>;
    delete withoutFlags.supportsVision;
    delete withoutFlags.supportsTools;
    expect(problemsFor([withoutFlags])).toEqual([]);
    expect(problemsFor([{ ...validModel, supportsVision: null, supportsTools: null }])).toEqual([]);
    expect(problemsFor([{ ...validModel, supportsVision: 'yes' }])).toEqual([
      'models[0] supportsVision is not a boolean',
    ]);
    expect(problemsFor([{ ...validModel, supportsTools: 1 }])).toEqual([
      'models[0] supportsTools is not a boolean',
    ]);
  });
});

describe('syncCatalog reports model shape problems without touching the DB (#199)', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const originalPubkey = process.env.CATALOG_PUBKEY;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    process.env.CATALOG_PUBKEY = publicPem;
  });

  beforeEach(() => {
    initDb(':memory:');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    getDb().close();
  });

  afterAll(() => {
    if (originalPubkey === undefined) delete process.env.CATALOG_PUBKEY;
    else process.env.CATALOG_PUBKEY = originalPubkey;
  });

  it('fails with the path-labelled shape error and leaves models and applied stamp unchanged', async () => {
    setSetting('catalog_applied_version', '2000.01.01');
    setSetting('catalog_applied_tier', 'live');
    setSetting('catalog_applied_json', '{"marker":"untouched"}');
    const countBefore = (getDb().prepare('SELECT COUNT(*) n FROM models').get() as { n: number }).n;
    const bad = base({
      models: [{ platform: 'groq', modelId: 'bad-shape-model-199', displayName: 'Bad', enabled: true, limits: {} }],
    });
    const bytes = Buffer.from(JSON.stringify(bad));
    const signature = crypto.sign(null, bytes, privateKey).toString('base64');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (!String(input).includes('/v1/latest')) return new Response('{}', { status: 404 });
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'x-catalog-signature': signature },
      });
    }));

    const result = await syncCatalog(true);
    expect(result).toMatchObject({ ok: false, action: 'error' });
    expect(result.detail).toContain('catalog payload has unexpected shape: models[0] ');
    expect(getSetting('catalog_last_error')).toContain('catalog payload has unexpected shape: models[0] ');
    expect(getSetting('catalog_applied_version')).toBe('2000.01.01');
    expect(getSetting('catalog_applied_tier')).toBe('live');
    expect(getSetting('catalog_applied_json')).toBe('{"marker":"untouched"}');
    expect((getDb().prepare('SELECT COUNT(*) n FROM models').get() as { n: number }).n).toBe(countBefore);
    expect(getDb().prepare("SELECT id FROM models WHERE model_id = 'bad-shape-model-199'").get()).toBeUndefined();
  });
});
