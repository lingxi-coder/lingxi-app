import type { DocSummary } from './search';
import type { DocPage } from './types';
import { requestDeadline } from '../../utils/requestDeadline';

type Language = 'en' | 'zh';
export interface HandbookManifest {
  pages: DocSummary[];
  apiPreview?: string;
  assets: Record<string, Record<Language, string>>;
}

declare const __LINGXI_HANDBOOK__: HandbookManifest;
const manifest = typeof __LINGXI_HANDBOOK__ === 'undefined' ? undefined : __LINGXI_HANDBOOK__;
export const apiPreviewUrl = manifest?.apiPreview;
export const docPages = manifest?.pages ?? [];
export const getDocSummary = (id: string) => docPages.find(page => page.id === id);

async function readAsset<T>(id: string, locale: Language, owner?: AbortSignal): Promise<T> {
  const url = manifest?.assets[id]?.[locale];
  if (!url) throw new Error('Unavailable document');
  return requestDeadline(async signal => {
    const response = await fetch(url, { signal, credentials: 'omit' });
    if (!response.ok) throw new Error('Unavailable document');
    return response.json() as Promise<T>;
  }, owner);
}

export const loadArticle = (id: string, locale: Language, signal: AbortSignal) =>
  readAsset<DocPage>(id, locale, signal);

type Search = ReturnType<typeof import('./search').prepareDocSearch>;
const searches: Partial<Record<Language, Promise<Search>>> = {};
export function loadDocSearch(locale: Language) {
  return searches[locale] ??= Promise.all([
    import('./search'), readAsset<import('./search').DocSearchRecord[]>('_search', locale),
  ]).then(([module, records]) => module.prepareDocSearch(records, locale))
    .catch(error => { delete searches[locale]; throw error; });
}
