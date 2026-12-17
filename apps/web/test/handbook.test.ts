import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { docGroups, docPages, docMarkdown, searchDocs, visibleDocPages } from '../src/data/docs';
import { visibleApiEntries, visibleApiEntry } from '../src/data/docs/availability';
import fusionEnabled from '../../../config/fusion-enabled.json';
import { docsBaseline, resolveDocSources } from '../src/data/docs/sources';
import { markdownHref } from '../src/data/docs/markdown';
import workflows from '../src/data/docs/product-workflows.json';
const web = fileURLToPath(new URL('..', import.meta.url));
const output = path.resolve(web, '../../docs/technical');

test('the live guide respects Fusion availability without changing the source manual', () => {
  const id = 'automation-workflows-fusion';
  const raw = docPages.find(page => page.id === id)!;
  const visible = visibleDocPages.find(page => page.id === id)!;
  assert.match(raw.title.en, /Fusion/);
  for (const locale of ['en', 'zh'] as const) {
    assert.equal(searchDocs('fusion', locale).length > 0, fusionEnabled);
    assert.equal(/fusion/i.test(docMarkdown(visible, locale, 'clipboard')), fusionEnabled);
    assert.match(visible.title[locale], /Workflow/);
  }
  assert.equal(visibleApiEntry({ name: 'FusionStrategyDto', file: 'protocol.ts' }), fusionEnabled);
  assert.ok(visibleApiEntry({ name: 'ModelDetailsDto', file: 'protocol.ts' }));
});

test('API search and displayed declarations retain shared types without hidden feature instructions', () => {
  const { entries } = JSON.parse(readFileSync(path.join(web, 'public/api-index.json'), 'utf8'));
  const visible = visibleApiEntries(entries);
  assert.equal(visible.some(entry => /fusion/i.test([entry.name, entry.file, entry.signature, entry.summary].join(' '))), fusionEnabled);
  for (const name of ['ConfigurationDomainDto', 'NativeUiControlRequest', 'RegistryToolInvoker::with_background_owned']) {
    assert.ok(visible.some(entry => entry.name === name), name);
  }
  assert.match(visible.find(entry => entry.name === 'NativeUiControlRequest')!.signature, /ui_render/);
  assert.ok(entries.some((entry: { name: string }) => entry.name === 'FusionStrategyDto'));
});

function bilingual(value: { en: string; zh: string }) {
  assert.ok(value.en.trim() && value.zh.trim(), 'Both language values must be substantive');
}

test('complete handbook covers core domains with actual sources and bilingual rich content', () => {
  const ids = new Set(docPages.map((page) => page.id));
  assert.equal(ids.size, docPages.length);
  assert.ok(docPages.length >= 40);
  for (const required of ['system-overview', 'development-workflow', 'harness', 'agent-execution', 'session-storage', 'configuration-security', 'extensions-lifecycle', 'agents-background', 'automation-workflows-fusion', 'llm-client', 'llm-audio', 'llm-files', 'llm-realtime', 'mobile-linux', 'bridge-client', 'desktop-host', 'cli-tui', 'web-product', 'build-release', 'validation-evidence', 'troubleshooting']) assert.ok(ids.has(required), required);
  for (const page of docPages) {
    assert.ok(docGroups.some((group) => group.id === page.group));
    assert.ok(page.sources?.length, page.id + ': source contract');
    assert.equal(resolveDocSources(page).length, page.sources?.length, page.id + ': saved provenance');
    for (const source of resolveDocSources(page)) {
      assert.match(source.revision, /^[0-9a-f]{40}$/u);
      if (source.sourceState !== 'committed') assert.equal(source.url, undefined);
      else assert.ok(source.url?.includes(`/blob/${source.revision}/${source.path}`));
    }
    for (const section of page.sections) {
      for (const value of [...(section.paragraphs ?? []), ...(section.bullets ?? []), ...(section.steps ?? [])]) bilingual(value);
      for (const table of section.tables ?? []) {
        table.headers.forEach(bilingual);
        for (const row of table.rows) { assert.equal(row.length, table.headers.length); row.forEach(bilingual); }
      }
      for (const link of section.links ?? []) {
        bilingual(link.label);
        if (link.href.startsWith('/docs/')) {
          const [id, anchor] = link.href.slice('/docs/'.length).split('#');
          const destination = docPages.find((candidate) => candidate.id === id);
          assert.ok(destination, `${page.id}: ${link.href}`);
          if (anchor) assert.ok(destination.sections.some((candidate) => candidate.id === anchor), `${page.id}: ${link.href}`);
        }
      }
      if (section.diagram) {
        bilingual(section.diagram.alt);
        assert.ok(existsSync(path.join(web, 'public', section.diagram.src)), section.diagram.src);
        assert.ok(readFileSync(path.join(web, 'public', section.diagram.src), 'utf8').includes('<svg'));
      }
    }
  }
  for (const repository of docsBaseline.repositories) assert.match(repository.treeFingerprint, /^sha256:[0-9a-f]{64}$/u);
});

test('Markdown includes every shared content block, explicit anchor and source attribution', () => {
  for (const page of docPages) for (const locale of ['zh', 'en'] as const) {
    const markdown = docMarkdown(page, locale);
    for (const section of page.sections) {
      assert.ok(markdown.includes(`<a id="${section.id}"></a>`));
      for (const text of [...(section.paragraphs ?? []), ...(section.bullets ?? []), ...(section.steps ?? [])]) assert.ok(markdown.includes(text[locale]));
      for (const block of section.code ?? []) assert.ok(markdown.includes(block.code));
      for (const api of section.apis ?? []) assert.ok(markdown.includes(api.signature));
      for (const link of section.links ?? []) assert.ok(markdown.includes(`](${markdownHref(link.href)})`));
      if (section.diagram) assert.ok(markdown.includes(markdownHref(section.diagram.src)));
    }
    for (const source of resolveDocSources(page)) assert.ok(markdown.includes(source.repo + '/' + source.path));
    const saved = readFileSync(path.join(output, locale, page.id + '.md'), 'utf8');
    assert.equal(createHash('sha256').update(saved).digest('hex'), createHash('sha256').update(markdown + '\n<!-- Generated from apps/web/src/data/docs. Do not edit this file directly. -->\n').digest('hex'), `${locale}/${page.id}.md is stale`);
  }
});

test('generated content checks succeed without sibling SDK repositories', () => {
  const result = spawnSync(process.execPath, ['scripts/sync-docs.mjs', '--check', '--content-only', '--workspace', '/intentionally/absent/sdk/workspace'], { cwd: web, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('tables, steps and diagram descriptions participate in handbook search', () => {
  assert.ok(searchDocs('Unavailable', 'en').length);
  assert.ok(searchDocs('资源完整性', 'zh').length);
  assert.equal(markdownHref('/docs/harness#installation'), 'harness.md#installation');
  assert.equal(markdownHref('/docs-assets/system-layers.svg'), '../assets/system-layers.svg');
});

test('product actions in standalone Markdown open the website and chapter links stay portable', () => {
  for (const locale of ['zh', 'en'] as const) {
    const teams = docMarkdown(docPages.find(page => page.id === 'teams')!, locale);
    const bots = docMarkdown(docPages.find(page => page.id === 'bots')!, locale);
    for (const route of ['teams', 'friends']) assert.ok(teams.includes(`](https://lingxios.net/${route})`));
    assert.ok(bots.includes('](https://lingxios.net/services)'));
    assert.ok(teams.includes('](teams.md#auto-reply)'));
  }
  assert.equal(markdownHref('/teams?invite=example#join'), 'https://lingxios.net/teams?invite=example#join');
  assert.equal(markdownHref('https://example.org/help'), 'https://example.org/help');
});

test('product questions open the right section in both languages', () => {
  for (const [locale, query, pageId, sectionId] of [
    ['zh', '如何创建 team', 'teams', 'create-team'],
    ['en', 'How do I create a DM?', 'teams', 'direct-message'],
    ['zh', '如何创建一个团队？', 'teams', 'create-team'],
    ['zh', '如何发送团队消息', 'teams', 'send-message'],
    ['zh', '创建群聊并发送消息', 'teams', 'group-chat'],
    ['zh', 'Bot 自主回复', 'teams', 'auto-reply'],
    ['zh', '如何创建群聊', 'teams', 'group-chat'],
    ['zh', '如何发送 message', 'teams', 'send-message'],
    ['zh', '怎么把 Bot 分享给团队', 'teams', 'share-bot'],
    ['zh', 'Bot 不回消息', 'bots', 'no-reply'],
    ['zh', '不需要 @ 也能自主回复吗', 'teams', 'auto-reply'],
    ['en', 'Can it reply without an @?', 'teams', 'auto-reply'],
    ['zh', '远控', 'remote-control', 'same-account'],
    ['en', 'How can I publish a local app?', 'local-apps', 'publish-local'],
    ['en', 'How do I publish a local app to the market?', 'local-apps', 'market'],
    ['en', 'Can I publish my local app directly to the app market?', 'local-apps', 'market'],
    ['zh', '如何把 Local App 发布到市场？', 'local-apps', 'market'],
    ['zh', '如何发布 Local App 到应用市场？', 'local-apps', 'market'],
    ['zh', '怎么私下分享 Local App 给朋友？', 'local-apps', 'source-zip'],
    ['zh', '如何把我做的 Local App 共享给一位同事？', 'local-apps', 'source-zip'],
    ['zh', '我只在 iPhone 上有这个 Local App，怎么只发给一个同事？如果后来决定让大家都能安装，要怎么操作？', 'local-apps', 'source-zip'],
    ['zh', '我的手机通过远控打开电脑上的应用，我昨天记的数据这次还能继续用吗？', 'local-apps', 'paired-devices'],
    ['zh', '如何共享 Local App', 'local-apps', 'share-options'],
    ['zh', '让别人安装我的应用', 'local-apps', 'market'],
    ['zh', '如何添加好友？', 'friends', 'add-friend'],
    ['en', 'How do I reset my friend link?', 'friends', 'friend-link'],
    ['zh', '怎么邀请好友加入团队', 'friends', 'team-offer'],
    ['zh', '如何转让团队', 'teams', 'roles'],
    ['zh', '如何创建数据集？', 'datasets', 'personal-data'],
    ['en', 'How do I share a dataset in a group?', 'datasets', 'share-data'],
  ] as const) {
    const first = searchDocs(query, locale)[0];
    assert.deepEqual([first?.page.id, first?.sectionId], [pageId, sectionId], query);
  }
  for (const workflow of workflows) {
    const page = docPages.find(page => page.id === workflow.page);
    assert.ok(page?.sections.some(section => section.id === workflow.section), workflow.page + '#' + workflow.section);
    for (const phrase of workflow.queries) {
      for (const locale of ['en', 'zh'] as const) {
        const query = phrase.replace('{{product_name}}', 'LingXi').replace('{{product_name_zh}}', '灵犀');
        const result = searchDocs(query, locale)[0];
        assert.deepEqual([result?.page.id, result?.sectionId], [workflow.page, workflow.section], phrase);
      }
    }
  }
  for (const query of ['create admin account', 'How do I create a chatbot?', 'local app SDK protocol']) {
    assert.equal(searchDocs(query, 'en')[0]?.sectionId, undefined, query);
  }
});

test('Local App sharing guidance distinguishes public releases, source copies and remote storage in both languages', () => {
  const page = docPages.find(item => item.id === 'local-apps')!;
  for (const locale of ['en', 'zh'] as const) {
    const sectionText = (id: string) => {
      const section = page.sections.find(item => item.id === id)!;
      return [...(section.paragraphs ?? []), ...(section.steps ?? []), ...(section.bullets ?? [])]
        .map(paragraph => paragraph[locale]).join('\n');
    };
    const market = sectionText('market');
    const hidden = market.indexOf(locale === 'en' ? 'hidden' : '隐藏');
    const makePublic = market.indexOf(locale === 'en' ? 'Make public' : '上架应用');
    assert.ok(hidden >= 0 && makePublic > hidden, locale);
    for (const platform of ['iOS', 'Android']) assert.ok(market.includes(platform), locale);
    assert.match(sectionText('source-zip'), locale === 'en' ? /available only on iOS and Android/u : /仅在 iOS 和 Android 提供/u);
    const remote = sectionText('paired-devices');
    for (const storage of ['localStorage', 'IndexedDB', locale === 'en' ? 'backend' : '后端']) {
      assert.ok(remote.includes(storage), locale + ' ' + storage);
    }
  }
});
