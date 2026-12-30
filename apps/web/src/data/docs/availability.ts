import fusionEnabled from '../../../../../config/fusion-enabled.json';
import type { DocPage } from './types';

// The checked-in SDK manual and source snapshots describe every build. Keep
// their stable IDs and use the product's available features in the live UI.
export function visibleDocPage(page: DocPage): DocPage {
  if (fusionEnabled) return page;
  if (page.id === 'automation-workflows-fusion') {
    return {
      ...page,
      title: { en: 'Cron schedules', zh: 'Cron 计划任务' },
      description: {
        en: 'Follow scheduled tasks on desktop and mobile.',
        zh: '了解计划任务在桌面端和移动端的执行过程。',
      },
      sections: page.sections.filter(section => section.id !== 'fusion-lifecycle').map(section => {
        if (section.id === 'execution-matrix') {
          return {
            ...section,
            tables: section.tables?.map(table => ({
              ...table, rows: table.rows.filter(row => row[0].en !== 'Fusion'),
            })),
          };
        }
        if (section.id !== 'automation-checks') return section;
        return {
          ...section,
          bullets: section.bullets?.filter(bullet => !bullet.en.startsWith('Fusion ')),
          code: section.code?.map(block => ({
            ...block, label: { en: 'Cron checks', zh: 'Cron 检查' },
            code: block.code.split('\n').filter(line => !line.includes('fusion')).join('\n'),
          })),
        };
      }),
    };
  }
  if (page.id === 'harness') {
    return { ...page, sections: page.sections.map(section => section.id !== 'features' ? section : {
      ...section,
      bullets: section.bullets?.map(bullet => ({
        en: bullet.en.replace(', Fusion and collaboration', ' and collaboration').replace('fusion and collaboration can also be selected explicitly.', 'Collaboration can also be selected explicitly.'),
        zh: bullet.zh.replace('、Fusion 与协作', '与协作').replace('fusion 和 collaboration', 'collaboration'),
      })),
    }) };
  }
  if (page.id === 'harness-lifecycle') {
    return { ...page, sections: page.sections.map(section => section.id !== 'shutdown' ? section : {
      ...section, apis: section.apis?.map(api => api.name !== 'ShutdownReport' ? api : {
        ...api,
        signature: 'pub struct ShutdownReport { pub complete: bool, pub errors: Vec<String>, /* ... */ }',
        description: { en: 'Check whether shutdown completed and inspect any reported errors.', zh: '检查关闭是否完成，并查看错误信息。' },
      }),
    }) };
  }
  return page;
}

export function visibleDocSource(path: string): boolean {
  return fusionEnabled || !/(?:^|\/)fusion(?:[_.\/]|$)/i.test(path);
}

export function visibleApiEntry(entry: { name: string; file: string }): boolean {
  return fusionEnabled || (visibleDocSource(entry.file) && !entry.name.includes('Fusion'));
}

// The generated index can include later exports in a multiline declaration.
// Project the declaration we actually display, keeping shared SDK entries
// searchable and the generated source intact.
export function visibleApiEntries<T extends { name: string; file: string; signature: string; summary: string }>(entries: T[]): T[] {
  if (fusionEnabled) return entries;
  return entries.filter(visibleApiEntry).map(entry => {
    if (!/fusion/i.test(entry.signature) && !/fusion/i.test(entry.summary)) return entry;
    return {
      ...entry,
      signature: entry.signature.split('\nexport ', 1)[0].trimEnd().replace(/ \| 'fusion'/g, ''),
      summary: entry.summary.replace(/ \([^()]*\/fusion\b[^()]*\)/g, ''),
    };
  });
}

export function searchableDocId(id: string): string {
  return !fusionEnabled && id === 'automation-workflows-fusion' ? 'automation-workflows' : id;
}
