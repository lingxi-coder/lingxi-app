import { readFileSync } from 'node:fs';
import { visibleApiEntries } from '../src/data/docs/availability';
import { createHash } from 'node:crypto';
import { docDirectory, searchRecords, visibleDocPages } from '../src/data/docs';
import type { HandbookManifest } from '../src/data/docs/browser';

/** Use the same filtered handbook and search records as the CLI. Bodies are
 * keyed by both page and locale. Only the small navigation manifest ships in JS. */
export function handbookAssets() {
  const files = new Map<string, string>();
  const manifest: HandbookManifest = { pages: docDirectory, assets: {} };
  const add = (id: string, build: (locale: 'en' | 'zh') => string) => {
    const emit = (locale: 'en' | 'zh') => {
      const data = build(locale);
      const hash = createHash('sha256').update(data).digest('hex').slice(0, 16);
      const url = `/assets/docs-${id}-${locale}-${hash}.json`;
      files.set(url, data);
      return url;
    };
    manifest.assets[id] = { en: emit('en'), zh: emit('zh') };
  };
  for (const page of visibleDocPages) {
    // Keep the DocText contract intact for Markdown export and UI components.
    add(page.id, locale => JSON.stringify(page, (_, value) =>
      typeof value?.en === 'string' && typeof value.zh === 'string'
        ? { en: locale === 'en' ? value.en : '', zh: locale === 'zh' ? value.zh : '' } : value));
  }
  add('_search', locale => JSON.stringify(searchRecords(locale)));
  const api = JSON.parse(readFileSync(new URL('../public/api-index.json', import.meta.url), 'utf8')) as { entries: Parameters<typeof visibleApiEntries>[0] };
  const entries = visibleApiEntries(api.entries);
  const preview = JSON.stringify({ ...api, entries: entries.slice(0, 30), total: entries.length });
  const hash = createHash('sha256').update(preview).digest('hex').slice(0, 16);
  manifest.apiPreview = `/assets/docs-api-preview-${hash}.json`;
  files.set(manifest.apiPreview, preview);
  return { files, manifest };
}
