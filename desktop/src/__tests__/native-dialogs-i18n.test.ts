import { describe, expect, it } from 'vitest';
import { dt, NATIVE_LOCALES } from '../i18n.js';
import { resolveBootThemeChoice } from '../theme-choice.js';

// #347: the LAN-access warning, hidden-tray notice and startup error box are
// native dialogs shown by the main process. They must follow the desktop
// locale like the tray/popover already do.
const NATIVE_DIALOG_KEYS = [
  'lanAccessTitle',
  'lanAccessMessage',
  'lanAccessEnable',
  'lanAccessCancel',
  'lanAccessWarning',
  'trayHiddenTitle',
  'trayHiddenMessage',
  'trayHiddenDetail',
  'trayHiddenContinue',
  'openDashboard',
  'startupFailedTitle',
] as const;

describe('native dialogs follow the desktop locale (#347)', () => {
  it('has every dialog key translated in all non-English locales', () => {
    for (const key of NATIVE_DIALOG_KEYS) {
      const english = dt('en', key);
      expect(english, key).not.toBe(key);
      for (const locale of NATIVE_LOCALES.filter((l) => l !== 'en')) {
        expect(dt(locale, key), `${locale} ${key} is untranslated`).not.toBe(
          english,
        );
        expect(dt(locale, key), `${locale} ${key} is empty`).not.toBe('');
      }
    }
  });

  it('interpolates the port into the LAN warning', () => {
    for (const locale of NATIVE_LOCALES) {
      expect(dt(locale, 'lanAccessWarning', { port: 31415 })).toContain(
        '31415',
      );
    }
  });
});

describe('boot-time theme validation (#347)', () => {
  it('accepts only dark, light or system and falls back to system', () => {
    for (const raw of [undefined, null, '', 'blue', 'Dark', 42, {}]) {
      expect(resolveBootThemeChoice(raw, undefined), String(raw)).toBe(
        'system',
      );
      expect(resolveBootThemeChoice(undefined, raw), String(raw)).toBe(
        'system',
      );
    }
    for (const raw of ['dark', 'light', 'system'] as const) {
      expect(resolveBootThemeChoice(raw, undefined)).toBe(raw);
      expect(resolveBootThemeChoice(undefined, raw)).toBe(raw);
    }
  });

  it('lets a valid env override win and ignores an invalid one', () => {
    expect(resolveBootThemeChoice('dark', 'light')).toBe('dark');
    expect(resolveBootThemeChoice('blue', 'light')).toBe('light');
    expect(resolveBootThemeChoice('', 'light')).toBe('light');
    expect(resolveBootThemeChoice(undefined, 'light')).toBe('light');
  });
});
