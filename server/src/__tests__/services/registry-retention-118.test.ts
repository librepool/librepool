// #118 / T78: bounded/expiring model-probe pacing state and retirement
// observations. Both were process-lifetime maps whose entries only vanished on
// a happy path, so deleted/retired candidates or one-off probable signals stuck
// around until restart.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb } from '../../db/index.js';
import {
  runModelProbePass,
  resetModelProbeState,
  modelProbeStateSizeForTests,
  hasModelProbeStateForTests,
  MAX_MODEL_PROBE_STATE_ENTRIES,
  MODEL_PROBE_STATE_RETENTION_MS,
} from '../../services/model-probe.js';
import {
  noteModelRetirementSignal,
  resetModelRetirementObservations,
  modelRetirementObservationCountForTests,
  hasModelRetirementObservationForTests,
  MAX_MODEL_RETIREMENT_OBSERVATIONS,
  RETIREMENT_OBSERVATION_WINDOW_MS,
} from '../../services/model-retirement.js';

const PROBABLE_404 = Object.assign(
  new Error('API error 404: this model is no longer available'),
  { status: 404 },
);

beforeEach(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  resetModelProbeState();
  resetModelRetirementObservations();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('model-probe pacing state retention (#118)', () => {
  it('caps the map and evicts the oldest scheduled candidate', async () => {
    const candidates = Array.from({ length: MAX_MODEL_PROBE_STATE_ENTRIES + 1 }, (_, i) => ({
      platform: 'probe-test',
      modelId: `cap-model-${i}`,
      modelDbId: i + 1,
      keyId: 1,
      endpointScope: '',
    }));
    await runModelProbePass({ jitter: () => 0, select: () => candidates });

    expect(modelProbeStateSizeForTests()).toBe(MAX_MODEL_PROBE_STATE_ENTRIES);
    expect(hasModelProbeStateForTests('probe-test', 'cap-model-0', '', 1)).toBe(false);
    expect(hasModelProbeStateForTests('probe-test', 'cap-model-1', '', 1)).toBe(true);
    expect(hasModelProbeStateForTests(
      'probe-test', `cap-model-${MAX_MODEL_PROBE_STATE_ENTRIES}`, '', 1,
    )).toBe(true);
  });

  it('drops candidates that have not been touched within the retention window', async () => {
    const t0 = Date.UTC(2026, 8, 10, 9, 0, 0);
    const candidate = {
      platform: 'probe-test',
      modelId: 'idle-model',
      modelDbId: 1,
      keyId: 1,
      endpointScope: '',
    };
    await runModelProbePass({ jitter: () => 0, now: t0, select: () => [candidate] });
    expect(hasModelProbeStateForTests('probe-test', 'idle-model', '', 1)).toBe(true);

    await runModelProbePass({
      jitter: () => 0,
      now: t0 + MODEL_PROBE_STATE_RETENTION_MS + 1,
      select: () => [],
    });
    expect(modelProbeStateSizeForTests()).toBe(0);
    expect(hasModelProbeStateForTests('probe-test', 'idle-model', '', 1)).toBe(false);
  });
});

describe('model-retirement observations retention (#118)', () => {
  it('sweeps observations older than the corroboration window on the next signal', () => {
    vi.useFakeTimers();
    const t0 = Date.UTC(2026, 8, 11, 9, 0, 0);
    vi.setSystemTime(t0);

    noteModelRetirementSignal(
      { modelDbId: 1, platform: 'groq', modelId: 'stale-model' },
      PROBABLE_404,
      {},
    );
    expect(hasModelRetirementObservationForTests('groq', 'stale-model', '')).toBe(true);

    vi.setSystemTime(t0 + RETIREMENT_OBSERVATION_WINDOW_MS + 1);
    noteModelRetirementSignal(
      { modelDbId: 2, platform: 'groq', modelId: 'fresh-model' },
      PROBABLE_404,
      {},
    );

    expect(hasModelRetirementObservationForTests('groq', 'stale-model', '')).toBe(false);
    expect(hasModelRetirementObservationForTests('groq', 'fresh-model', '')).toBe(true);
    expect(modelRetirementObservationCountForTests()).toBe(1);
  });

  it('caps the observation map and evicts the oldest entry', () => {
    for (let i = 0; i <= MAX_MODEL_RETIREMENT_OBSERVATIONS; i++) {
      noteModelRetirementSignal(
        { modelDbId: i + 1, platform: 'groq', modelId: `obs-model-${i}` },
        PROBABLE_404,
        {},
      );
    }

    expect(modelRetirementObservationCountForTests()).toBe(MAX_MODEL_RETIREMENT_OBSERVATIONS);
    expect(hasModelRetirementObservationForTests('groq', 'obs-model-0', '')).toBe(false);
    expect(hasModelRetirementObservationForTests('groq', 'obs-model-1', '')).toBe(true);
    expect(hasModelRetirementObservationForTests(
      'groq', `obs-model-${MAX_MODEL_RETIREMENT_OBSERVATIONS}`, '',
    )).toBe(true);
  });
});
