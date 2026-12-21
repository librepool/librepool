import { beforeEach, describe, expect, it } from 'vitest';
import {
  benchForTools,
  forgetToolCapability,
  isToolBenched,
  MAX_TOOL_CAPABILITY_ENTRIES,
  noteToolRejection,
  resetToolCapability,
  TOOL_REJECTION_LIMIT,
  toolCapabilityKey,
} from '../../lib/tool-capability.js';

// #134: tool-capability state is keyed by model+endpoint in process-lifetime
// maps. Removing a model/endpoint must drop both its pending rejections and
// bench, and the maps need a size backstop for missed prune paths.
const NOW = 1_800_000_000_000;

beforeEach(() => resetToolCapability());

describe('tool capability cleanup (#134)', () => {
  it('forgets both the bench and pending rejection counters for one key', () => {
    const key = toolCapabilityKey('custom', 'relay-model', 'https://relay.example/v1');
    benchForTools(key, NOW);
    expect(isToolBenched('custom', 'relay-model', 'https://relay.example/v1', NOW)).toBe(true);
    forgetToolCapability(key);
    expect(isToolBenched('custom', 'relay-model', 'https://relay.example/v1', NOW)).toBe(false);

    // Two pending rejections followed by a forget must not leave one short of
    // the limit in the background: two fresh rejections still only count two.
    const other = toolCapabilityKey('groq', 'rejecting-model', '');
    for (let i = 0; i < TOOL_REJECTION_LIMIT - 1; i++) noteToolRejection(other, NOW);
    forgetToolCapability(other);
    for (let i = 0; i < TOOL_REJECTION_LIMIT - 1; i++) noteToolRejection(other, NOW);
    expect(isToolBenched('groq', 'rejecting-model', '', NOW)).toBe(false);
    noteToolRejection(other, NOW);
    expect(isToolBenched('groq', 'rejecting-model', '', NOW)).toBe(true);
  });

  it('keeps an unrelated model endpoint state when forgetting a deleted one', () => {
    benchForTools(toolCapabilityKey('google', 'keep', ''), NOW);
    benchForTools(toolCapabilityKey('google', 'drop', ''), NOW);
    forgetToolCapability(toolCapabilityKey('google', 'drop', ''));
    expect(isToolBenched('google', 'keep', '', NOW)).toBe(true);
    expect(isToolBenched('google', 'drop', '', NOW)).toBe(false);
  });

  it('bounds the bench map and evicts the oldest-inserted entry', () => {
    for (let i = 0; i <= MAX_TOOL_CAPABILITY_ENTRIES; i++) {
      benchForTools(toolCapabilityKey('custom', `m-${i}`, 'https://relay.example/v1'), NOW);
    }
    expect(isToolBenched('custom', 'm-0', 'https://relay.example/v1', NOW)).toBe(false);
    expect(isToolBenched('custom', 'm-1', 'https://relay.example/v1', NOW)).toBe(true);
    expect(isToolBenched('custom', `m-${MAX_TOOL_CAPABILITY_ENTRIES}`, 'https://relay.example/v1', NOW)).toBe(true);
  });
});
