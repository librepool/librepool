// #105 / T66: fallback-loop failure windows and route streaks must be bounded
// and expire instead of living for the process lifetime.

import { describe, it, expect, beforeEach } from 'vitest';
import {
  MODEL_FAILURE_WINDOW_MS,
  MAX_MODEL_FAILURE_WINDOWS,
  MAX_FALLBACK_STREAK_ENTRIES,
  recordModelFailureTimestamp,
  deleteModelFailureWindow,
  pruneStaleModelFailureWindows,
  resetModelFailureWindows,
  setTruncationStreak,
  getTruncationStreak,
  resetTruncationStreaks,
  setEmptyCompletionStreak,
  getEmptyCompletionStreak,
  resetEmptyCompletionStreaks,
  forgetFallbackLoopStateForKey,
  forgetFallbackLoopStateForModel,
  modelFailureWindowCountForTests,
  hasModelFailureWindowForTests,
  truncationStreakCountForTests,
  hasTruncationStreakForTests,
  emptyCompletionStreakCountForTests,
  hasEmptyCompletionStreakForTests,
} from '../../lib/fallback-loop-registries.js';

beforeEach(() => {
  resetModelFailureWindows();
  resetTruncationStreaks();
  resetEmptyCompletionStreaks();
});

describe('model failure windows are swept and capped (#105)', () => {
  it('drops a window whose newest failure is older than the sliding window', () => {
    const t0 = Date.UTC(2026, 8, 10, 9, 0, 0);
    recordModelFailureTimestamp(1, t0);
    expect(hasModelFailureWindowForTests(1)).toBe(true);

    // A later failure for another model sweeps the stale window.
    recordModelFailureTimestamp(2, t0 + MODEL_FAILURE_WINDOW_MS);
    expect(hasModelFailureWindowForTests(1)).toBe(false);
    expect(hasModelFailureWindowForTests(2)).toBe(true);
    expect(modelFailureWindowCountForTests()).toBe(1);
  });

  it('filters old timestamps from a live window and keeps only recent ones', () => {
    const t0 = Date.UTC(2026, 8, 10, 9, 0, 0);
    recordModelFailureTimestamp(1, t0);
    const live = recordModelFailureTimestamp(1, t0 + MODEL_FAILURE_WINDOW_MS + 1);
    expect(live).toHaveLength(1);
    expect(live[0]).toBe(t0 + MODEL_FAILURE_WINDOW_MS + 1);
  });

  it('prunes explicitly and reports how many windows were removed', () => {
    const t0 = Date.UTC(2026, 8, 10, 9, 0, 0);
    recordModelFailureTimestamp(1, t0);
    recordModelFailureTimestamp(2, t0);
    expect(pruneStaleModelFailureWindows(t0 + MODEL_FAILURE_WINDOW_MS + 1)).toBe(2);
    expect(modelFailureWindowCountForTests()).toBe(0);
  });

  it('caps the map at the bound and evicts the oldest inserted model', () => {
    const now = Date.UTC(2026, 8, 10, 9, 0, 0);
    for (let id = 1; id <= MAX_MODEL_FAILURE_WINDOWS + 1; id++) {
      recordModelFailureTimestamp(id, now);
    }
    expect(modelFailureWindowCountForTests()).toBe(MAX_MODEL_FAILURE_WINDOWS);
    expect(hasModelFailureWindowForTests(1)).toBe(false);
    expect(hasModelFailureWindowForTests(2)).toBe(true);
    expect(hasModelFailureWindowForTests(MAX_MODEL_FAILURE_WINDOWS + 1)).toBe(true);
  });

  it('forgets a model window on delete', () => {
    recordModelFailureTimestamp(7, 1000);
    deleteModelFailureWindow(7);
    expect(hasModelFailureWindowForTests(7)).toBe(false);
  });
});

describe('route streaks are bounded and forgettable (#105)', () => {
  it('caps truncation and empty-completion streaks and evicts the oldest route', () => {
    for (let i = 0; i <= MAX_FALLBACK_STREAK_ENTRIES; i++) {
      setTruncationStreak('groq', `model-${i}`, 1, 1);
      setEmptyCompletionStreak('groq', `model-${i}`, 1, 1);
    }
    expect(truncationStreakCountForTests()).toBe(MAX_FALLBACK_STREAK_ENTRIES);
    expect(emptyCompletionStreakCountForTests()).toBe(MAX_FALLBACK_STREAK_ENTRIES);
    expect(hasTruncationStreakForTests('groq', 'model-0', 1)).toBe(false);
    expect(hasTruncationStreakForTests('groq', 'model-1', 1)).toBe(true);
    expect(hasEmptyCompletionStreakForTests('groq', 'model-0', 1)).toBe(false);
    expect(hasEmptyCompletionStreakForTests('groq', 'model-1', 1)).toBe(true);
  });

  it('updating an existing streak does not evict another route', () => {
    setTruncationStreak('groq', 'model-a', 1, 1);
    setTruncationStreak('groq', 'model-b', 1, 1);
    for (let i = 0; i < MAX_FALLBACK_STREAK_ENTRIES; i++) {
      setTruncationStreak('groq', 'model-a', 1, i + 2);
    }
    expect(truncationStreakCountForTests()).toBe(2);
    expect(getTruncationStreak('groq', 'model-a', 1)).toBe(MAX_FALLBACK_STREAK_ENTRIES + 1);
    expect(getTruncationStreak('groq', 'model-b', 1)).toBe(1);
    expect(getEmptyCompletionStreak('groq', 'missing', 1)).toBe(0);
  });

  it('forgets only the deleted key id, leaving sibling keys intact', () => {
    setTruncationStreak('groq', 'model-a', 1, 2);
    setTruncationStreak('groq', 'model-a', 2, 2);
    setTruncationStreak('groq', 'model-a', 12, 2);
    setEmptyCompletionStreak('groq', 'model-a', 1, 1);
    setEmptyCompletionStreak('groq', 'model-a', 2, 1);
    setEmptyCompletionStreak('groq', 'model-a', 12, 1);

    forgetFallbackLoopStateForKey(1);

    expect(hasTruncationStreakForTests('groq', 'model-a', 1)).toBe(false);
    expect(hasTruncationStreakForTests('groq', 'model-a', 2)).toBe(true);
    // Key 12 must not match the suffix for key 1.
    expect(hasTruncationStreakForTests('groq', 'model-a', 12)).toBe(true);
    expect(hasEmptyCompletionStreakForTests('groq', 'model-a', 1)).toBe(false);
    expect(hasEmptyCompletionStreakForTests('groq', 'model-a', 2)).toBe(true);
    expect(hasEmptyCompletionStreakForTests('groq', 'model-a', 12)).toBe(true);
  });

  it('forgets the failure window and both streaks for a deleted model, leaving siblings', () => {
    recordModelFailureTimestamp(1, 1000);
    recordModelFailureTimestamp(2, 1000);
    setTruncationStreak('groq', 'model-a', 1, 2);
    setTruncationStreak('groq', 'model-b', 1, 2);
    setEmptyCompletionStreak('groq', 'model-a', 1, 1);
    setEmptyCompletionStreak('groq', 'model-b', 1, 1);
    // A different platform with the same model id must not be forgotten.
    setTruncationStreak('mistral', 'model-a', 1, 2);

    forgetFallbackLoopStateForModel(1, 'groq', 'model-a');

    expect(hasModelFailureWindowForTests(1)).toBe(false);
    expect(hasModelFailureWindowForTests(2)).toBe(true);
    expect(hasTruncationStreakForTests('groq', 'model-a', 1)).toBe(false);
    expect(hasTruncationStreakForTests('groq', 'model-b', 1)).toBe(true);
    expect(hasTruncationStreakForTests('mistral', 'model-a', 1)).toBe(true);
    expect(hasEmptyCompletionStreakForTests('groq', 'model-a', 1)).toBe(false);
    expect(hasEmptyCompletionStreakForTests('groq', 'model-b', 1)).toBe(true);
  });
});
