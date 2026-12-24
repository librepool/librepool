import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import {
  DISCOVERED_MODEL_FAILURE_LIMIT,
  DISCOVERED_MODEL_FAILURE_WINDOW_MS,
  forgetDiscoveredModelFailures,
  noteDiscoveredModelFailure,
  noteDiscoveredModelSuccess,
  resetDiscoveredModelFailures,
} from '../../services/discovered-model-failures.js';
import { newFallbackState, recordRetryableFailure, recordUpstreamSuccess } from '../../lib/fallback-loop.js';

// #52: a discovered model that upstream keeps answering 404 for (without a
// retirement signal) is stale in the provider's /models list. It must be
// turned off instead of burning a fallback slot after every bench.

const PLATFORM = 'unorouter';
const notFound = () => Object.assign(new Error('UnoRouter API error 404: Not Found'), { status: 404 });

function seedModel(source = 'discovered', modelId = 'stale-discovered'): number {
  const db = getDb();
  db.prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, enabled, source)
    VALUES (?, ?, 'Discovered', 50, 50, 1, ?)
  `).run(PLATFORM, modelId, source);
  const row = db.prepare('SELECT id FROM models WHERE platform = ? AND model_id = ?').get(PLATFORM, modelId) as { id: number };
  db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, 50, 1)').run(row.id);
  return row.id;
}

function enabled(id: number): boolean {
  const row = getDb().prepare('SELECT enabled FROM models WHERE id = ?').get(id) as { enabled: number };
  return row.enabled === 1;
}

function routeFor(id: number, keyId = 1) {
  const row = getDb().prepare('SELECT model_id FROM models WHERE id = ?').get(id) as { model_id: string };
  return {
    provider: {} as any,
    modelDbId: id,
    modelId: row.model_id,
    platform: PLATFORM,
    keyId,
    apiKey: 'k',
    displayName: 'Discovered',
    rpdLimit: null,
    tpdLimit: null,
  };
}

describe('discovered model 404 auto-disable (#52)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    resetDiscoveredModelFailures();
  });

  afterEach(() => {
    resetDiscoveredModelFailures();
  });

  it('disables a discovered model after repeated 404s from separate requests', () => {
    const id = seedModel();
    expect(noteDiscoveredModelFailure({ modelDbId: id }, notFound(), {})).toBe(false);
    expect(enabled(id)).toBe(true);
    expect(noteDiscoveredModelFailure({ modelDbId: id }, notFound(), {})).toBe(false);
    expect(enabled(id)).toBe(true);
    expect(noteDiscoveredModelFailure({ modelDbId: id }, notFound(), {})).toBe(true);
    expect(enabled(id)).toBe(false);
  });

  it('counts one request across sibling keys only once', () => {
    const id = seedModel();
    const oneRequest = {};
    for (let i = 0; i < 4; i++) {
      expect(noteDiscoveredModelFailure({ modelDbId: id }, notFound(), oneRequest)).toBe(false);
    }
    expect(enabled(id)).toBe(true);
    expect(noteDiscoveredModelFailure({ modelDbId: id }, notFound(), {})).toBe(false);
    expect(noteDiscoveredModelFailure({ modelDbId: id }, notFound(), {})).toBe(true);
    expect(enabled(id)).toBe(false);
  });

  it('counts one request across sibling keys only once when requests interleave (#1097)', () => {
    const id = seedModel();
    const requestA = {};
    const requestB = {};
    // A and B both fail on the first key, then A fails over to a sibling key.
    // A single last-trace slot would forget A here and count it again.
    expect(noteDiscoveredModelFailure({ modelDbId: id }, notFound(), requestA)).toBe(false);
    expect(noteDiscoveredModelFailure({ modelDbId: id }, notFound(), requestB)).toBe(false);
    expect(noteDiscoveredModelFailure({ modelDbId: id }, notFound(), requestA)).toBe(false);
    expect(enabled(id)).toBe(true);
  });

  it('ignores non-404 errors and rows that are not discovered models', () => {
    const discovered = seedModel('discovered', 'transient-discovered');
    const catalog = seedModel('catalog', 'catalog-model');
    const user = seedModel('user', 'user-model');
    const serverError = Object.assign(new Error('UnoRouter API error 503: unavailable'), { status: 503 });
    for (let i = 0; i < 6; i++) {
      expect(noteDiscoveredModelFailure({ modelDbId: discovered }, serverError, {})).toBe(false);
      expect(noteDiscoveredModelFailure({ modelDbId: catalog }, notFound(), {})).toBe(false);
      expect(noteDiscoveredModelFailure({ modelDbId: user }, notFound(), {})).toBe(false);
    }
    expect(enabled(discovered)).toBe(true);
    expect(enabled(catalog)).toBe(true);
    expect(enabled(user)).toBe(true);
  });

  it('a served request clears the failure count', () => {
    const id = seedModel();
    noteDiscoveredModelFailure({ modelDbId: id }, notFound(), {});
    noteDiscoveredModelFailure({ modelDbId: id }, notFound(), {});
    noteDiscoveredModelSuccess({ modelDbId: id });
    noteDiscoveredModelFailure({ modelDbId: id }, notFound(), {});
    noteDiscoveredModelFailure({ modelDbId: id }, notFound(), {});
    expect(enabled(id)).toBe(true);
    noteDiscoveredModelFailure({ modelDbId: id }, notFound(), {});
    expect(enabled(id)).toBe(false);
  });

  it('drops failures outside the 24-hour window', () => {
    const id = seedModel();
    const now = 1_000_000_000_000;
    noteDiscoveredModelFailure({ modelDbId: id }, notFound(), {}, now);
    noteDiscoveredModelFailure({ modelDbId: id }, notFound(), {}, now + 1_000);
    noteDiscoveredModelFailure({ modelDbId: id }, notFound(), {}, now + DISCOVERED_MODEL_FAILURE_WINDOW_MS + 2_000);
    expect(enabled(id)).toBe(true);
  });

  it('is wired into recordRetryableFailure and recordUpstreamSuccess', () => {
    const id = seedModel();
    for (let i = 0; i < DISCOVERED_MODEL_FAILURE_LIMIT; i++) {
      recordRetryableFailure(routeFor(id, 100 + i), notFound(), newFallbackState());
    }
    expect(enabled(id)).toBe(false);

    const second = seedModel('discovered', 'recovering-discovered');
    for (let i = 0; i < DISCOVERED_MODEL_FAILURE_LIMIT - 1; i++) {
      recordRetryableFailure(routeFor(second, 200 + i), notFound(), newFallbackState());
    }
    recordUpstreamSuccess(routeFor(second, 300), 10, newFallbackState());
    for (let i = 0; i < DISCOVERED_MODEL_FAILURE_LIMIT - 1; i++) {
      recordRetryableFailure(routeFor(second, 400 + i), notFound(), newFallbackState());
    }
    expect(enabled(second)).toBe(true);
  });

  it('forgets counters for a deleted model', () => {
    const id = seedModel();
    noteDiscoveredModelFailure({ modelDbId: id }, notFound(), {});
    forgetDiscoveredModelFailures(id);
    noteDiscoveredModelFailure({ modelDbId: id }, notFound(), {});
    expect(enabled(id)).toBe(true);
  });
});
