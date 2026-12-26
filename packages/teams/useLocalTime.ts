import { useEffect, useMemo, useState } from 'react';
import { intlTag } from './i18n.js';

const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Refresh on returning to the app as well as when the system offset changes. */
export function useLocalTime(locale: string, style: 'dateAndTime' | 'time') {
  const [zone, setZone] = useState(localZone);
  const offset = new Date().getTimezoneOffset();
  useEffect(() => {
    const refresh = () => setZone(localZone());
    if (typeof window === 'undefined') return;
    refresh();
    window.addEventListener?.('focus', refresh);
    return () => window.removeEventListener?.('focus', refresh);
  }, [offset]);
  return useMemo(() => new Intl.DateTimeFormat(intlTag(locale), style === 'dateAndTime'
    ? { timeZone: zone, dateStyle: 'short', timeStyle: 'short' }
    : { timeZone: zone, hour: '2-digit', minute: '2-digit' }), [locale, zone, style]);
}
