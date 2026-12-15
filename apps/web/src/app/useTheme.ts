import { Dispatch, SetStateAction, useCallback, useEffect, useState } from 'react';
import { type ThemeMode, resolveThemeMode, watchThemePreference } from '../../../../packages/chat-ui/themePreference';

export type Theme = ThemeMode;
const key = 'lingxi.web.theme';
const systemTheme = () => window.matchMedia('(prefers-color-scheme: dark)');

function readPreference(): Theme | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (saved === 'dark' || saved === 'light') return saved;
  } catch { /* Follow the system when storage is unavailable. */ }
  return undefined;
}

export function useTheme(): [Theme, Dispatch<SetStateAction<Theme>>] {
  const [preference, setPreference] = useState(readPreference);
  const [theme, updateTheme] = useState(() => resolveThemeMode(preference, systemTheme().matches));
  const setTheme = useCallback<Dispatch<SetStateAction<Theme>>>((next) => {
    const value = typeof next === 'function' ? next(document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light') : next;
    document.documentElement.dataset.theme = value;
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Theme remains usable without storage. */ }
    setPreference(value);
    updateTheme(value);
  }, []);
  useEffect(() => watchThemePreference(preference, systemTheme(), updateTheme), [preference]);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === key || event.key === null) setPreference(readPreference());
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  return [theme, setTheme];
}
