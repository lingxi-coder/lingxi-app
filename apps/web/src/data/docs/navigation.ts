import type { DocPage, DocText } from './types';

/** Product handbook groups. SDK and operations pages stay outside this list. */
export const userDocGroupIds: Array<DocPage['group']> = ['guide', 'use', 'customize', 'reference', 'product'];

export const docGroups: Array<{ id: DocPage['group']; title: DocText }> = [
  { id: 'guide', title: { en: 'Get started', zh: '开始' } },
  { id: 'use', title: { en: 'Use LingXi', zh: '使用' } },
  { id: 'customize', title: { en: 'Customize', zh: '定制' } },
  { id: 'reference', title: { en: 'Reference', zh: '参考' } },
  { id: 'product', title: { en: 'On your devices', zh: '在你的设备上' } },
  { id: 'start', title: { en: 'API', zh: 'API' } },
  { id: 'harness', title: { en: 'Harness Runtime', zh: 'Harness Runtime' } },
  { id: 'llm', title: { en: 'LLM Client', zh: 'LLM Client' } },
  { id: 'mobile', title: { en: 'Mobile Linux', zh: 'Mobile Linux' } },
  { id: 'bridge', title: { en: 'Product integrations', zh: '产品集成' } },
  { id: 'system', title: { en: 'System internals', zh: '系统机制' } },
  { id: 'operations', title: { en: 'Development & operations', zh: '开发与运维' } },
];
