/** @jsxRuntime automatic */
import type { ReactNode } from 'react';

const glyphs = new Map<string, ReactNode>([
  ['copy', <><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" /></>],
  ['search', <><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></>],
  ['check', <><path d="M20 6 9 17l-5-5" /></>],
  ['chevron', <><path d="m6 9 6 6 6-6" /></>],
  ['chevronR', <><path d="m9 18 6-6-6-6" /></>],
  ['chevronL', <><path d="m15 18-6-6 6-6" /></>],
  ['file', <><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /></>],
  ['hand', <><path d="M6.5 11V7.5a1.5 1.5 0 0 1 3 0V10M9.5 10V5.5a1.5 1.5 0 0 1 3 0V10M12.5 10V6.5a1.5 1.5 0 0 1 3 0v4M15.5 10V8.5a1.5 1.5 0 0 1 3 0V14c0 4.4-2.8 7-7 7-3.2 0-5-1.5-6.4-4L3.3 13.8a1.6 1.6 0 0 1 2.7-1.7l1.5 2" /></>],
  ['shieldCheck', <><path d="M12 3 20 6v5c0 5.2-3.4 8.4-8 10-4.6-1.6-8-4.8-8-10V6l8-3Z" /><path d="m8.5 12 2.2 2.2 4.8-5" /></>],
  ['lock', <><rect x="5" y="10" width="14" height="11" rx="2" /><path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3" /></>],
  ['x', <><path d="M18 6 6 18M6 6l12 12" /></>],
  ['pencil', <><path d="M12 3H7a4 4 0 0 0-4 4v10a4 4 0 0 0 4 4h10a4 4 0 0 0 4-4v-5" /><path d="m10 14 1-4L18.5 2.5a2.12 2.12 0 0 1 3 3L14 13z" /></>],
  ['shield', <><path d="M12 3 20 6v5c0 5.2-3.4 8.4-8 10-4.6-1.6-8-4.8-8-10V6l8-3Z" /></>],
]);

export function composerMenuGlyph(name: string): ReactNode {
  return glyphs.get(name);
}

export function ComposerMenuIcon({ name, size = 16, stroke = 1.6 }: {
  name: string;
  size?: number;
  stroke?: number;
}) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth={stroke} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {composerMenuGlyph(name)}
  </svg>;
}
