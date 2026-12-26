import type { DocPage } from './types';
import { searchableDocId } from './availability';
import workflows from './product-workflows.json';

export type DocSummary = Pick<DocPage, 'id' | 'group' | 'title' | 'description' | 'packageName'>;
export interface DocSearchRecord {
  page: DocSummary;
  blocks: string[];
  sections: { id: string; excerpt: string }[];
}

export interface DocSearchResult {
  page: DocSummary;
  excerpt: string;
  sectionId?: string;
}

function workflowKey(text: string): string {
  const tokens = text.toLowerCase().match(/[a-z0-9]+|[\p{L}\p{N}@]/gu) ?? [];
  return ` ${tokens.join(' ')} `;
}

// Match complete ASCII words and individual Han characters, as in the bundled skill.
// Stable ties follow the order of the shared workflow index.
export function prepareDocSearch(records: DocSearchRecord[], locale: 'en' | 'zh') {
  const overview = records[0].page;
  const entries = records.map(({ page, blocks }) => ({
    page, blocks,
    loweredBlocks: blocks.map(block => block.toLocaleLowerCase()),
    haystack: [page.title.en, page.title.zh, page.packageName ?? '', ...blocks].join(' ').toLocaleLowerCase(),
  }));
  const workflowSearch = workflows.flatMap(workflow =>
    workflow.queries.map(query => ({
      workflow,
      phrase: workflowKey(query.replace('{{product_name}}', overview.title.en).replace('{{product_name_zh}}', overview.title.zh)),
    })))
    .sort((a, b) => Array.from(b.phrase).length - Array.from(a.phrase).length);

  return (query: string): DocSearchResult[] => {
    const terms = query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
    if (!terms.length) return entries.slice(0, 7).map(({ page }) => ({ page, excerpt: page.description[locale] }));
    const question = workflowKey(query);
    const direct = workflowSearch.find(item => question.includes(item.phrase))?.workflow;
    const best = direct ?? workflows.find(workflow => workflow.contexts?.some(term => question.includes(workflowKey(term))));
    const refinement = best?.refinements?.find(item => item.qualifiers.some(phrase => question.includes(workflowKey(phrase))));
    const sectionId = refinement?.section ?? direct?.section;
    const match = best && sectionId ? records.find(item => item.page.id === best.page) : undefined;
    const section = match?.sections.find(item => item.id === sectionId);
    const results = entries.flatMap((entry) => {
      if (!terms.every((term) => entry.haystack.includes(term))) return [];
      const matchIndex = entry.loweredBlocks.findIndex((block) => terms.some((term) => block.includes(term)));
      const excerpt = matchIndex >= 0 ? entry.blocks[matchIndex]! : entry.page.description[locale];
      return [{ page: entry.page, excerpt: excerpt.slice(0, 180) }];
    });
    if (match && section) {
      return [{ page: match.page, sectionId: section.id, excerpt: section.excerpt }, ...results.filter(row => row.page !== match.page)];
    }
    // A product page named by the query should precede pages that merely cite it.
    const titleQuery = query.toLowerCase().replace(/\s+/gu, '');
    const titleMatch = (page: DocSummary) => Number([searchableDocId(page.id), page.title[locale]].some(title =>
      title.toLowerCase().replace(/\s+/gu, '').includes(titleQuery)));
    return results.sort((a, b) => titleMatch(b.page) - titleMatch(a.page));
  };
}
