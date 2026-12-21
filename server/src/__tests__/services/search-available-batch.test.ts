// #82: searchAvailable() is called on the inbound web-search path, so it must
// decide from batched key data rather than preparing a statement per engine.
// These characterisation cases pin its boolean results before and after the
// batching refactor.
import { describe, it, expect, beforeEach } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { searchAvailable } from '../../services/search.js';

function addKey(input: {
  platform: string;
  status?: string;
  enabled?: number;
  baseUrl?: string | null;
  modelScope?: string[] | null;
}): number {
  const row = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url, model_scope_json)
    VALUES (?, 'test', 'cipher', 'iv', 'tag', ?, ?, ?, ?)
  `).run(
    input.platform,
    input.status ?? 'healthy',
    input.enabled ?? 1,
    input.baseUrl ?? null,
    input.modelScope == null ? null : JSON.stringify(input.modelScope),
  );
  return Number(row.lastInsertRowid);
}

function addEngine(input: {
  platform: string;
  modelId: string;
  enabled?: number;
  keyId?: number | null;
  endpointScope?: string;
}): void {
  getDb().prepare(`
    INSERT INTO media_models (platform, model_id, display_name, modality, priority, enabled, quota_label, key_id, endpoint_scope)
    VALUES (?, ?, ?, 'search', 1, ?, 'test', ?, ?)
  `).run(
    input.platform,
    input.modelId,
    input.modelId,
    input.enabled ?? 1,
    input.keyId ?? null,
    input.endpointScope ?? '',
  );
}

describe('searchAvailable() (#82)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  it('is false with no search engines or keys', () => {
    expect(searchAvailable()).toBe(false);
  });

  it('is true when a catalog platform has an enabled healthy or unknown key', () => {
    addEngine({ platform: 'tavily', modelId: 'tavily-search' });
    expect(searchAvailable()).toBe(false);

    addKey({ platform: 'tavily', status: 'healthy', enabled: 0 });
    expect(searchAvailable()).toBe(false);

    addKey({ platform: 'tavily', status: 'invalid', enabled: 1 });
    expect(searchAvailable()).toBe(false);

    addKey({ platform: 'tavily', status: 'unknown', enabled: 1 });
    expect(searchAvailable()).toBe(true);
  });

  it('is true when a custom engine is bound to an enabled healthy key', () => {
    const keyId = addKey({ platform: 'custom', baseUrl: 'https://relay.example/v1' });
    addEngine({
      platform: 'custom',
      modelId: 'my-relay',
      keyId,
      endpointScope: 'https://relay.example/v1',
    });
    expect(searchAvailable()).toBe(true);
  });

  it('is false when a custom engine is unbound or its key is disabled or unhealthy', () => {
    addEngine({ platform: 'custom', modelId: 'unbound-relay', endpointScope: 'https://relay.example/v1' });
    expect(searchAvailable()).toBe(false);

    const disabled = addKey({ platform: 'custom', enabled: 0, baseUrl: 'https://a.example/v1' });
    addEngine({ platform: 'custom', modelId: 'disabled-relay', keyId: disabled, endpointScope: 'https://a.example/v1' });
    const unhealthy = addKey({ platform: 'custom', status: 'invalid', baseUrl: 'https://b.example/v1' });
    addEngine({ platform: 'custom', modelId: 'unhealthy-relay', keyId: unhealthy, endpointScope: 'https://b.example/v1' });
    expect(searchAvailable()).toBe(false);
  });

  it('sees a usable sibling key in a custom endpoint credential pool', () => {
    const bound = addKey({ platform: 'custom', enabled: 0, baseUrl: 'https://pool.example/v1' });
    addKey({ platform: 'custom', status: 'healthy', baseUrl: 'https://pool.example/v1' });
    addEngine({ platform: 'custom', modelId: 'pool-relay', keyId: bound, endpointScope: 'https://pool.example/v1' });
    expect(searchAvailable()).toBe(true);
  });

  it('ignores a disabled engine and an unknown platform even when keys exist', () => {
    addKey({ platform: 'tavily', status: 'healthy' });
    addEngine({ platform: 'tavily', modelId: 'tavily-search', enabled: 0 });
    expect(searchAvailable()).toBe(false);

    initDb(':memory:');
    addKey({ platform: 'not-a-search-provider', status: 'healthy' });
    addEngine({ platform: 'not-a-search-provider', modelId: 'mystery-search' });
    expect(searchAvailable()).toBe(false);
  });

  it('honours per-key model scope on platform and custom engines', () => {
    addEngine({ platform: 'tavily', modelId: 'tavily-search' });
    addKey({ platform: 'tavily', modelScope: ['other-engine'] });
    expect(searchAvailable()).toBe(false);
    addKey({ platform: 'tavily', modelScope: ['tavily-search'] });
    expect(searchAvailable()).toBe(true);

    initDb(':memory:');
    const bound = addKey({ platform: 'custom', baseUrl: 'https://scoped.example/v1', modelScope: ['other-engine'] });
    addEngine({ platform: 'custom', modelId: 'scoped-relay', keyId: bound, endpointScope: 'https://scoped.example/v1' });
    expect(searchAvailable()).toBe(false);
  });
});
