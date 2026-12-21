import { describe, expect, it } from 'vitest';
import {
  acceptsModel,
  freePolicyFor,
  isNonChatFamily,
  policyCanAccept,
} from '../../services/free-policy.js';

// #52: an automatic discovery pass adds models nobody looked at, so every
// provider needs an explicit free rule and providers without one accept
// nothing.

describe('built-in discovery free policies (#52)', () => {
  it('accepts nothing for a provider with no rule, or no provider at all', () => {
    expect(freePolicyFor('routeway')).toEqual({ kind: 'pattern', patterns: [] });
    expect(policyCanAccept('routeway')).toBe(false);
    expect(acceptsModel('routeway', { id: 'free-model', ownedBy: null })).toBe(false);
    expect(acceptsModel(undefined, { id: 'free-model', ownedBy: null })).toBe(false);
  });

  it('accepts only zero-priced models for a priced-listing provider', () => {
    expect(policyCanAccept('openrouter')).toBe(true);
    expect(acceptsModel('openrouter', { id: 'zero', ownedBy: null, priceNote: 'free', isFree: true })).toBe(true);
    expect(acceptsModel('openrouter', { id: 'unpriced', ownedBy: null })).toBe(false);
    expect(acceptsModel('openrouter', { id: 'paid', ownedBy: null, priceNote: '$1/M in $2/M out', isFree: false })).toBe(false);
  });

  it('never accepts a model explicitly marked paid under any policy', () => {
    const paid = { id: 'glm-5.3-flash:free', ownedBy: null, priceNote: '$1/M in', isFree: false };
    for (const platform of ['groq', 'mistral', 'sealion', 'openrouter', 'unorouter', 'bazaarlink', 'longcat', 'siliconflow']) {
      expect(acceptsModel(platform, paid), platform).toBe(false);
    }
    expect(acceptsModel('longcat', { id: 'explicitly-paid', ownedBy: null, isFree: false })).toBe(false);
  });

  it('applies free-key and id-pattern rules per provider', () => {
    expect(acceptsModel('groq', { id: 'llama-3.3-70b', ownedBy: null })).toBe(true);
    expect(acceptsModel('groq', { id: 'llama-3.3-70b', ownedBy: null, priceNote: 'free', isFree: true })).toBe(true);
    expect(acceptsModel('unorouter', { id: 'glm-5.3-flash:free', ownedBy: null })).toBe(true);
    expect(acceptsModel('unorouter', { id: 'glm-5.3-flash', ownedBy: null })).toBe(false);
    expect(acceptsModel('bazaarlink', { id: 'auto:free', ownedBy: null })).toBe(true);
    expect(acceptsModel('bazaarlink', { id: 'gpt-5', ownedBy: null })).toBe(false);
  });

  it('rejects non-chat families even when the id would otherwise match', () => {
    expect(isNonChatFamily('llama-guard-4-12b')).toBe(true);
    expect(acceptsModel('groq', { id: 'llama-guard-4-12b', ownedBy: null })).toBe(false);
    expect(acceptsModel('unorouter', { id: 'whisper-tts:free', ownedBy: null })).toBe(false);
  });
});
