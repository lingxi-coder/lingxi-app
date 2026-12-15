import { bridgePages } from './bridge';
import { collaborationPages } from './collaboration';
import workflows from './product-workflows.json';
import { harnessPages } from './harness';
import { llmPages } from './llm';
import { mobilePages } from './mobile';
import { DocPage, DocText } from './types';
import { operationsPages } from './operations';
import { runtimeSystemPages } from './runtime-system';
import { llmServicePages } from './llm-services';
import { platformPages } from './platforms';
import { agentWorkflowPages } from './agent-workflows';
import { guidePages, productPages, usePages } from './guide';
import { customizePages, extraProductPages, handbookReferencePages, sessionPages } from './handbook';
export { docMarkdown } from './markdown';

/** Product handbook groups. SDK and operations pages stay outside this list. */
export const userDocGroupIds: Array<DocPage['group']> = ['guide', 'use', 'customize', 'reference', 'product'];

export const docGroups: Array<{ id: DocPage['group']; title: DocText }> = [
  { id: 'guide', title: { en: 'Get started', zh: '开始' } },
  { id: 'use', title: { en: 'Use LingXi', zh: '使用' } },
  { id: 'customize', title: { en: 'Customize', zh: '定制' } },
  { id: 'reference', title: { en: 'Reference', zh: '参考' } },
  { id: 'product', title: { en: 'Collaboration & devices', zh: '协作与设备' } },
  { id: 'start', title: { en: 'API', zh: 'API' } },
  { id: 'harness', title: { en: 'Harness Runtime', zh: 'Harness Runtime' } },
  { id: 'llm', title: { en: 'LLM Client', zh: 'LLM Client' } },
  { id: 'mobile', title: { en: 'Mobile Linux', zh: 'Mobile Linux' } },
  { id: 'bridge', title: { en: 'Product integrations', zh: '产品集成' } },
  { id: 'system', title: { en: 'System internals', zh: '系统机制' } },
  { id: 'operations', title: { en: 'Development & operations', zh: '开发与运维' } },
];

const overview: DocPage = {
  id: 'overview', group: 'guide',
  title: { en: 'LingXi', zh: '灵犀' },
  description: {
    en: 'Choose where to work. Use the web for messages and collaboration, open a local project on your computer or phone, or connect to a session running on your Mac.',
    zh: '从要做的事开始。用网页收发消息、参与团队协作，在电脑或手机上打开本地项目，或远程继续 Mac 上的会话。',
  },
  sourceUrl: 'https://github.com/lingxi-coder/lingxi-app',
  sources: [{ repo: 'lingxi-app', path: 'Cargo.toml' }, { repo: 'harness-runtime', path: 'crates/runtime/Cargo.toml' }, { repo: 'llm-client', path: 'src/lib.rs' }, { repo: 'mobile-linux-runtime', path: 'Cargo.toml' }],
  sections: [
    { id: 'start-here', title: { en: 'Start here', zh: '从这里开始' }, links: [
      { label: { en: 'Install LingXi', zh: '安装灵犀' }, href: '/docs/install' },
      { label: { en: 'Start your first session', zh: '开始第一次会话' }, href: '/docs/first-session' },
      { label: { en: 'Web workspace', zh: '网页工作区' }, href: '/docs/using-web' },
      { label: { en: 'Desktop', zh: '桌面版' }, href: '/docs/using-desktop' },
      { label: { en: 'iPhone and Android', zh: 'iPhone 与 Android' }, href: '/docs/using-mobile' },
      { label: { en: 'Command line', zh: '命令行' }, href: '/docs/using-cli' },
      { label: { en: 'Models and API keys', zh: '模型与 API 密钥' }, href: '/docs/accounts' },
      { label: { en: 'Tool permissions', zh: '工具权限' }, href: '/docs/permissions' },
      { label: { en: 'Choose a device', zh: '跨设备使用' }, href: '/docs/related-products' },
    ] },
    { id: 'collaborate', title: { en: 'Work across devices and with others', zh: '跨设备与团队协作' }, links: [
      { label: { en: 'Find private chats', zh: '查找好友私聊' }, href: '/docs/using-web#inbox' },
      { label: { en: 'Add a friend', zh: '添加好友' }, href: '/docs/friends#add-friend' },
      { label: { en: 'Share a Dataset', zh: '共享数据集' }, href: '/docs/datasets#share-data' },
      { label: { en: 'Notifications and read receipts', zh: '通知和已读回执' }, href: '/docs/using-web#notifications' },
      { label: { en: 'Use a Bot service', zh: '使用 Bot 服务' }, href: '/docs/using-web#services' },
      { label: { en: 'Join a team or start a chat', zh: '加入团队或新建群聊' }, href: '/docs/teams' },
      { label: { en: 'Create and share Bots', zh: '创建和共享 Bot' }, href: '/docs/bots' },
      { label: { en: 'Pair a computer for remote control', zh: '配对电脑并开启远控' }, href: '/docs/remote-control' },
      { label: { en: 'Publish and share Local Apps', zh: '发布和共享 Local App' }, href: '/docs/local-apps' },
    ] },
    { id: 'make-it-yours', title: { en: 'Work on a project', zh: '处理项目任务' }, links: [
      { label: { en: 'Resume or branch a session', zh: '恢复会话或创建分支' }, href: '/docs/sessions' },
      { label: { en: 'Set a goal and check results', zh: '设定目标并检查结果' }, href: '/docs/tasks#goal' },
      { label: { en: 'Project instructions', zh: '项目说明' }, href: '/docs/instructions' },
      { label: { en: 'Skills', zh: 'Skills' }, href: '/docs/skills' },
      { label: { en: 'MCP servers', zh: 'MCP 服务器' }, href: '/docs/mcp' },
      { label: { en: 'Settings files', zh: '设置文件' }, href: '/docs/settings' },
      { label: { en: 'Slash commands', zh: '斜杠命令' }, href: '/docs/slash-commands' },
      { label: { en: 'Troubleshooting and support', zh: '常见问题与支持' }, href: '/docs/help' },
    ] },
    { id: 'sdk-map', title: { en: 'Choose an SDK', zh: '选择 SDK' }, tables: [{ headers: [{ en: 'SDK / integration', zh: 'SDK / 集成' }, { en: 'Responsibility', zh: '职责' }, { en: 'Entry points', zh: '入口' }], rows: [
      [{ en: 'Harness Runtime', zh: 'Harness Runtime' }, { en: 'Agent loop, sessions, tools, permissions and lifecycle', zh: 'Agent 循环、会话、工具、权限与生命周期' }, { en: 'Rust facade; desktop/mobile/headless', zh: 'Rust 门面；desktop/mobile/headless' }],
      [{ en: 'LLM Client', zh: 'LLM Client' }, { en: 'Model protocols, transport, streams and provider services', zh: '模型协议、传输、流与 Provider 服务' }, { en: 'Rust LingxiClient', zh: 'Rust LingxiClient' }],
      [{ en: 'Mobile Linux', zh: 'Mobile Linux' }, { en: 'Local execution, PTY and verified resources', zh: '本地执行、PTY 与验证资源' }, { en: 'Rust contracts, Kotlin/Swift facade', zh: 'Rust 契约、Kotlin/Swift 门面' }],
      [{ en: 'Product Bridge', zh: '产品 Bridge' }, { en: 'Product host transport and client DTOs', zh: '产品宿主传输与客户端 DTO' }, { en: 'Private Node.js client and native FFI', zh: '内部 Node.js 客户端与原生 FFI' }],
    ] }] },
    { id: 'for-developers', title: { en: 'SDK guides and API reference', zh: 'SDK 指南与 API 参考' }, links: [
      { label: { en: 'Harness Runtime', zh: 'Harness Runtime' }, href: '/docs/harness' },
      { label: { en: 'LLM Client', zh: 'LLM Client' }, href: '/docs/llm-client' },
      { label: { en: 'Mobile Linux', zh: 'Mobile Linux' }, href: '/docs/mobile-linux' },
      { label: { en: 'Product Bridge', zh: '产品 Bridge' }, href: '/docs/bridge-client' },
      { label: { en: 'API reference', zh: 'API 参考' }, href: '/docs/api-reference' },
    ] },
    { id: 'integration', title: { en: 'Build and test an integration', zh: '构建与验证集成' }, links: [
      { label: { en: 'System architecture', zh: '系统架构' }, href: '/docs/system-overview' },
      { label: { en: 'Development environment', zh: '开发环境' }, href: '/docs/development-workflow' },
      { label: { en: 'Web routes and hosting', zh: '网页路由与托管' }, href: '/docs/web-product' },
      { label: { en: 'Build and release', zh: '构建与发布' }, href: '/docs/build-release' },
      { label: { en: 'Validation and testing', zh: '验证与测试' }, href: '/docs/validation-evidence' },
      { label: { en: 'Troubleshooting', zh: '开发排障' }, href: '/docs/troubleshooting' },
    ] },
    { id: 'source', title: { en: 'Source and versions', zh: '源码与版本' }, paragraphs: [
      { en: 'Check the product pin and indexed revision on the API reference page before using an example. Source links point to a published version with identical file contents. Local edits and unpublished files are labeled separately.', zh: '使用示例前，请在 API 参考页核对产品固定版本和索引对应的提交。源码链接指向文件内容完全一致的已发布版本。未提交的改动和未发布的文件会单独标注。' },
    ], note: { en: 'The CLI installer provides the application. For Rust integrations, follow the Cargo setup in the SDK guide. The Node.js Bridge package is internal to LingXi.', zh: '命令行安装包用于安装灵犀应用。集成 Rust SDK 时，请按对应指南配置 Cargo。Node.js Bridge 是灵犀内部使用的包。' } },
  ],
};

const reference: DocPage = {
  id: 'api-reference', group: 'start',
  title: { en: 'API reference', zh: 'API 参考' },
  description: { en: 'Find the API for your task, follow a complete integration guide, and search the underlying public declarations.', zh: '按任务找到推荐 API，跟随完整集成指南，再检索对应的公开接口声明。' },
  sourceUrl: 'https://github.com/lingxi-coder/lingxi-app',
  sources: [{ repo: 'lingxi-app', path: 'packages/bridge-client/src/protocol.ts' }, { repo: 'harness-runtime', path: 'crates/runtime/src/api.rs' }, { repo: 'llm-client', path: 'src/lib.rs' }, { repo: 'mobile-linux-runtime', path: 'crates/mobile-linux-api/src/lib.rs' }],
  sections: [
    {
      id: 'find-api', title: { en: 'Start with your task', zh: '从你要完成的任务开始' },
      paragraphs: [{ en: 'An integration needs more than a type signature. Start with the guide for your task: it explains the inputs to construct, events or values to consume, resources you own, and failure paths to handle.', zh: '集成一个能力需要的不只是类型签名。先选择要完成的任务：指南会说明如何构造输入、消费事件或返回值、管理资源，以及处理失败。' }],
      tables: [{ headers: [{ en: 'Task', zh: '任务' }, { en: 'API to look for', zh: '重点接口' }, { en: 'What the guide covers', zh: '指南解决的问题' }], rows: [
        [{ en: 'Run an agent', zh: '运行 Agent' }, { en: 'HarnessBuilder, SessionService, RunInput', zh: 'HarnessBuilder、SessionService、RunInput' }, { en: 'Host services, a session, one turn, streamed events, and shutdown', zh: '宿主服务、会话、单轮执行、流事件与关闭' }],
        [{ en: 'Call a model', zh: '调用模型' }, { en: 'ChatRequest, RequestOptions, ChatResponse', zh: 'ChatRequest、RequestOptions、ChatResponse' }, { en: 'Provider selection, request credentials, response text, and errors', zh: '供应商选择、请求凭据、响应正文与错误' }],
        [{ en: 'Build a streaming UI', zh: '构建流式界面' }, { en: 'ModelStream, StreamEvent', zh: 'ModelStream、StreamEvent' }, { en: 'Deltas, final output, cancellation, and structured results', zh: '增量、最终输出、取消与结构化结果' }],
        [{ en: 'Execute commands on mobile', zh: '在移动端执行命令' }, { en: 'LinuxCommandRequest, LinuxProcessHandle', zh: 'LinuxCommandRequest、LinuxProcessHandle' }, { en: 'Boot, working directories, output, stdin, exit, and host lifecycle', zh: '启动、工作目录、输出、标准输入、退出与宿主生命周期' }],
      ] }],
      links: [
        { label: { en: 'Agent sessions and turns', zh: 'Agent 会话与轮次' }, href: '/docs/harness-sessions' },
        { label: { en: 'Send the first model request', zh: '发送第一个模型请求' }, href: '/docs/llm-client#first-request' },
        { label: { en: 'Consume a model stream', zh: '消费模型流' }, href: '/docs/llm-streaming' },
        { label: { en: 'Run a complete mobile command', zh: '运行完整移动端命令' }, href: '/docs/mobile-rust#complete-command' },
      ],
    },
    { id: 'declarations', title: { en: 'Search API declarations', zh: '检索 API 声明' }, paragraphs: [{ en: 'Search a type or method name, then narrow the SDK. Open its source to inspect the complete definition. Compiler-generated Rustdoc is available under the source and build profiles below.', zh: '输入类型或方法名，再按 SDK 缩小范围。打开源码可查看完整定义；编译器生成的 Rustdoc 位于下方可展开的源码与构建配置中。' }] },
    {
      id: 'api-failures', title: { en: 'When an integration fails', zh: '接入失败时从哪里排查' },
      tables: [{ headers: [{ en: 'Symptom', zh: '现象' }, { en: 'First check', zh: '先检查' }], rows: [
        [{ en: 'A symbol or method is unavailable', zh: '找不到类型或方法' }, { en: 'The selected source revision, Cargo features, imports, and the exact signature in Rustdoc', zh: '实际依赖的源码版本、Cargo feature、导入路径和 Rustdoc 中的签名' }],
        [{ en: 'A request fails before output appears', zh: '请求在产生输出前失败' }, { en: 'The selected provider/profile, per-request credentials, and the reported error class', zh: '选中的供应商或连接、每次请求的凭据和返回的错误类型' }],
        [{ en: 'The agent waits while the model is idle', zh: '模型已空闲，Agent 仍在等待' }, { en: 'Pending permission or question events, tool completion, and event consumption in the host', zh: '待处理权限或问题事件、工具完成情况，以及宿主是否持续消费事件' }],
        [{ en: 'A mobile command cannot find a file', zh: '移动端命令找不到文件' }, { en: 'Guest-visible paths, cwd, mounts, and rootfs readiness rather than host filesystem paths', zh: 'Guest 可见路径、cwd、挂载与 rootfs 就绪状态，区分宿主文件系统路径' }],
      ] }],
      links: [
        { label: { en: 'Request errors and accounting', zh: '请求错误与结算' }, href: '/docs/llm-execution-accounting' },
        { label: { en: 'Tools and permissions', zh: '工具与权限' }, href: '/docs/harness-tools' },
        { label: { en: 'Mobile execution policies', zh: '移动端执行策略' }, href: '/docs/mobile-authorization' },
      ],
    },
  ],
};

const cliPage = usePages.filter((page) => page.id === 'using-cli');
const useAfterCli = usePages.filter((page) => page.id !== 'using-cli');
const productBeforeHelp = productPages.filter((page) => page.id !== 'help');
const helpPage = productPages.filter((page) => page.id === 'help');

// Keep previous/next navigation in the same order as the sidebar and Markdown contents.
export const docPages: DocPage[] = [
  overview, ...guidePages, ...cliPage, ...sessionPages, ...useAfterCli,
  ...customizePages, ...handbookReferencePages, ...collaborationPages, ...productBeforeHelp,
  ...extraProductPages, ...helpPage, reference,
  ...harnessPages, ...agentWorkflowPages, ...llmPages, ...llmServicePages,
  ...mobilePages, ...bridgePages, ...platformPages, ...runtimeSystemPages, ...operationsPages,
];

export function getDocPage(id: string): DocPage | undefined {
  return docPages.find((page) => page.id === id);
}

function searchKey(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/(\p{Script=Han})\s+|\s+(?=\p{Script=Han})/gu, '$1');
}

function buildSearchIndex(locale: 'en' | 'zh') {
  return docPages.map(page => {
    const titles = [page.id, page.title.en, page.title.zh, page.packageName ?? ''].map(searchKey);
    const sections = page.sections.map(section => {
      const body = [
        ...(section.paragraphs ?? []), ...(section.bullets ?? []), ...(section.steps ?? []),
        ...(section.tables ?? []).flatMap(table => [...table.headers, ...table.rows.flat()]),
        section.diagram?.alt, section.diagram?.caption, section.note,
      ].map(text => text?.[locale]);
      const blocks = [
        ...body,
        ...(section.apis ?? []).flatMap(api => [api.name, api.signature, api.description[locale]]),
        ...(section.code ?? []).flatMap(code => [typeof code.label === 'string' ? code.label : code.label[locale], code.code]),
      ].filter((text): text is string => Boolean(text)).map(text => ({ text, key: searchKey(text) }));
      return {
        id: section.id,
        headings: [searchKey(section.title.en), searchKey(section.title.zh)],
        blocks,
        summary: blocks[0]?.text ?? section.title[locale],
        links: (section.links ?? []).map(link => searchKey(link.label[locale])),
      };
    });
    const haystack = [
      ...titles, searchKey(page.description[locale]),
      ...sections.flatMap(section => [...section.headings, ...section.blocks.map(block => block.key), ...section.links]),
    ].join(' ');
    return { page, titles, sections, haystack };
  });
}

const searchIndexes: Partial<Record<'en' | 'zh', ReturnType<typeof buildSearchIndex>>> = {};

export interface DocSearchResult {
  page: DocPage;
  excerpt: string;
  sectionId?: string;
}

function workflowKey(text: string): string {
  const tokens = text.toLowerCase().match(/[a-z0-9]+|[\p{L}\p{N}@]/gu) ?? [];
  return ` ${tokens.join(' ')} `;
}

// Match complete ASCII words and individual Han characters, as in the bundled skill.
// Stable ties follow the order of the shared workflow index.
const workflowSearch = workflows.flatMap(workflow =>
  workflow.queries.map(query => ({
    workflow,
    phrase: workflowKey(query.replace('{{product_name}}', overview.title.en).replace('{{product_name_zh}}', overview.title.zh)),
  })))
  .sort((a, b) => Array.from(b.phrase).length - Array.from(a.phrase).length);

export function searchDocs(query: string, locale: 'en' | 'zh'): DocSearchResult[] {
  const phrase = query.trim().replace(/^(?:如何|怎么|how (?:do|can) i )\s*/iu, '').replace(/[?？]$/u, '');
  const key = searchKey(phrase);
  const tokens = phrase.split(/\s+/u).filter(Boolean).map(searchKey);
  const terms = tokens.length > 1 ? tokens.filter(term => term !== 'my') : tokens;
  if (!terms.length) return docPages.slice(0, 7).map((page) => ({ page, excerpt: page.description[locale] }));
  const question = workflowKey(query);
  const intent = workflowSearch.find(item => question.includes(item.phrase));
  const direct = intent?.workflow;
  const best = direct ?? workflows.find(workflow => workflow.contexts?.some(term => question.includes(workflowKey(term))));
  const refinement = best?.refinements?.find(item => item.qualifiers.some(phrase => question.includes(workflowKey(phrase))));
  const sectionId = refinement?.section ?? direct?.section;
  const matchPage = best && sectionId ? getDocPage(best.page) : undefined;
  const section = matchPage?.sections.find(item => item.id === sectionId);
  const index = searchIndexes[locale] ??= buildSearchIndex(locale);
  const matches = (text: string) => terms.every(term => text.includes(term));
  const ranked: Array<{ rank: number; exactHeading: boolean; result: DocSearchResult }> = [];
  for (const entry of index) {
    if (!matches(entry.haystack)) continue;
    const { page, titles, sections } = entry;
    // A heading or a single passage is a useful jump target. Scattered matches
    // and links that just mention another page should lead to the page top.
    const exactHeading = sections.find(item => item.headings.includes(key));
    const heading = exactHeading ?? sections.find(item => item.headings.some(matches));
    const passage = sections.find(item => item.blocks.some(block => matches(block.key)));
    const titleMatch = titles.some(matches);
    const target = titleMatch ? undefined : heading ?? passage;
    const excerpt = target?.blocks.find(block => matches(block.key))?.text ?? target?.summary ?? page.description[locale];
    const rank = titles.includes(key) ? 0 : titles.some(title => title.startsWith(key)) ? 1
      : titleMatch ? 2 : exactHeading ? 3 : heading ? 4 : passage ? 5 : 6;
    ranked.push({ rank, exactHeading: !!exactHeading, result: { page, excerpt: excerpt.slice(0, 180), sectionId: target?.id } });
  }
  const results = ranked.sort((a, b) => a.rank - b.rank).map(row => row.result);
  // An exact heading such as “邀请好友加入团队” is more specific than a
  // shorter workflow phrase inside it (“加入团队”).
  const preferHeading = ranked[0]?.exactHeading && intent?.phrase !== workflowKey(phrase);
  if (matchPage && section && !preferHeading) {
    const excerpt = section.steps?.[0] ?? section.paragraphs?.[0] ?? section.bullets?.[0] ?? section.title;
    return [{ page: matchPage, sectionId: section.id, excerpt: excerpt[locale] }, ...results.filter(row => row.page !== matchPage)];
  }
  return results;
}
