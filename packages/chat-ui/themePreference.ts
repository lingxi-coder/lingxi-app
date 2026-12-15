export type ThemeMode = 'dark' | 'light';

/**
 * With no saved choice both clients follow system changes until the user
 * chooses a specific appearance.
 */
export type ThemePreference = ThemeMode | 'system';

/** Resolves a preference to an actual palette, given the OS's current pick. */
export function resolveThemeMode(preference: ThemePreference | undefined, prefersDark: boolean): ThemeMode {
  if (preference === 'dark' || preference === 'light') return preference;
  return prefersDark ? 'dark' : 'light';
}

/**
 * The slice of `MediaQueryList` `watchThemePreference` needs — narrow enough
 * to fake in a unit test without a real DOM.
 */
export interface SystemColorSchemeQuery {
  readonly matches: boolean;
  addEventListener(type: 'change', listener: () => void): void;
  removeEventListener(type: 'change', listener: () => void): void;
}

export function watchThemePreference(
  preference: ThemePreference | undefined,
  query: SystemColorSchemeQuery,
  onChange: (mode: ThemeMode) => void,
): () => void {
  if (preference === 'dark' || preference === 'light') {
    onChange(preference);
    return () => {};
  }
  const applySystemTheme = () => onChange(resolveThemeMode(preference, query.matches));
  applySystemTheme();
  query.addEventListener('change', applySystemTheme);
  return () => query.removeEventListener('change', applySystemTheme);
}
