import test from 'node:test';
import { readFileSync } from 'node:fs';
import { visibleApiEntries } from '../src/data/docs/availability';
import assert from 'node:assert/strict';
import { handbookAssets } from '../scripts/handbook-assets';
import { visibleDocPages, docMarkdown, searchDocs } from '../src/data/docs';
import { prepareDocSearch } from '../src/data/docs/search';

test('localized assets preserve all visible articles, exported Markdown and search results', () => {
  const { files, manifest } = handbookAssets();
  assert.equal(files.size, (visibleDocPages.length + 1) * 2 + 1);
  const source = JSON.parse(readFileSync(new URL('../public/api-index.json', import.meta.url), 'utf8'));
  const entries = visibleApiEntries(source.entries);
  const preview = JSON.parse(files.get(manifest.apiPreview!)!);
  assert.deepEqual(preview, { ...source, total: entries.length, entries: entries.slice(0, 30) });
  assert.ok(manifest.pages.every(page => !('sections' in page)));
  for (const locale of ['en', 'zh'] as const) {
    for (const page of visibleDocPages) {
      const localized = JSON.parse(files.get(manifest.assets[page.id][locale])!);
      assert.equal(localized.description[locale === 'en' ? 'zh' : 'en'], '');
      assert.equal(docMarkdown(localized, locale, 'clipboard'), docMarkdown(page, locale, 'clipboard'));
    }
    const search = prepareDocSearch(JSON.parse(files.get(manifest.assets._search[locale])!), locale);
    for (const query of ['sessions', 'HarnessBuilder', '资源完整性', 'fusion', '如何安装']) {
      assert.deepEqual(search(query).map(result => [result.page.id, result.sectionId, result.excerpt]),
        searchDocs(query, locale).map(result => [result.page.id, result.sectionId, result.excerpt]));
    }
  }
});
