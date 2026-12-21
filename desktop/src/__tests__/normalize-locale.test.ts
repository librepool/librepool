import { describe, expect, it } from 'vitest';
import { normalizeLocale } from '../i18n.js';

describe('normalizeLocale', () => {
  it('falls back to en for non-string input instead of throwing', () => {
    for (const raw of [
      42,
      {},
      [],
      true,
      Symbol('x'),
      { toString: () => 'fr' },
    ]) {
      expect(normalizeLocale(raw as unknown as string)).toBe('en');
    }
    expect(normalizeLocale(null)).toBe('en');
    expect(normalizeLocale(undefined)).toBe('en');
  });

  it('maps supported string locales as before', () => {
    expect(normalizeLocale('zh-Hant')).toBe('zh-CN');
    expect(normalizeLocale('pt-PT')).toBe('pt-BR');
    expect(normalizeLocale('fr-CA')).toBe('fr');
    expect(normalizeLocale('es-MX')).toBe('es');
    expect(normalizeLocale('it-IT')).toBe('it');
    expect(normalizeLocale('de')).toBe('en');
  });
});
