// Boot-time theme resolution for the desktop main process (#347). The
// persisted choice may be hand-edited and LIBREPOOL_THEME is a free-form env
// override, so neither can be trusted to be one of Electron's themeSource
// values. Anything else falls back to 'system'.
export type ThemeChoice = 'dark' | 'light' | 'system';

export function resolveBootThemeChoice(envRaw: unknown, configRaw: unknown): ThemeChoice {
  if (envRaw !== undefined && envRaw !== null && envRaw !== '') {
    if (envRaw === 'dark' || envRaw === 'light' || envRaw === 'system') return envRaw;
    return 'system';
  }
  return configRaw === 'dark' || configRaw === 'light' || configRaw === 'system'
    ? configRaw
    : 'system';
}
