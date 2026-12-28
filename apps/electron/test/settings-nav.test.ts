import { FUSION_AVAILABLE } from '../src/shared/fusionAvailability';
import { channels } from '../src/shared/imChannels';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { SETTINGS_NAV, navPageLabel, searchNav } from '../src/renderer/components/settings/nav';
import { DESKTOP_LOCALES, loadLocaleCatalog, tr } from '../src/renderer/i18n/locale';
import { installTestLocale } from './test-locale';
import { PAGE_CONTENT, settingsPageKey } from '../src/renderer/components/settings/SettingsScreen';

test('Connect keeps its editor through engine startup and layer changes', () => {
  assert.equal(settingsPageKey('im-channels', undefined, 'user'), settingsPageKey('im-channels', 'new', 'project'));
  assert.equal(settingsPageKey('computer-use', undefined, 'user'), settingsPageKey('computer-use', 'new', 'project'));
  assert.notEqual(settingsPageKey('permissions', undefined, 'user'), settingsPageKey('permissions', 'new', 'project'));
});

test('search routes language to General and pending messages to Tools and Agent', () => {
  for (const term of ['Language', '语言']) assert.equal(searchNav(term)[0]?.id, 'general');
  for (const term of ['Now', 'Next', 'Later', 'Pending messages', '待发送消息', '消息优先级']) {
    assert.equal(searchNav(term)[0]?.id, 'tools-agent');
    assert.ok(!searchNav(term).some(page => page.id === 'general'));
  }
});

test('the nav declares available pages across four groups', () => {
  assert.equal(SETTINGS_NAV.length, FUSION_AVAILABLE ? 23 : 22);
  assert.deepEqual(
    [...new Set(SETTINGS_NAV.map((p) => p.group))],
    ['个人', '模型与服务', '编码', '高级'],
  );
});

test('layered is a data property, not a group property — provider accounts and other pages break the correspondence', () => {
  // layered means "this page's values live in the four settings layers and need
  // the layer switcher to pick a target". Group is a navigation concept and
  // does not determine this. Named here explicitly so a future edit that
  // "fixes" one of these back to match its group is caught, not shipped:
  //   - mcp: inside 编码, but NOT layered (its own three-scope storage, no layers).
  //   - custom-providers: Host-global and independent of project layers.
  //   - fusion: its strategy list owns the three settings scopes and its filter.
  const layeredIds = new Set([
    'permissions', 'tools-agent', 'hooks', 'plugins',
  ]);
  for (const page of SETTINGS_NAV) {
    assert.equal(
      page.layered, layeredIds.has(page.id),
      `${page.id}.layered must be ${layeredIds.has(page.id)}`,
    );
  }
});

test('client-owned pages do not need the engine', () => {
  for (const id of ['account', 'usage', 'appearance', 'projects', 'diagnostics', 'about', 'voice', 'notifications', 'remote-control', 'computer-use', 'custom-providers']) {
    assert.equal(
      SETTINGS_NAV.find((p) => p.id === id)?.needsEngine, false,
      `${id} lives in the client and must stay usable with no engine`,
    );
  }
});

test('provider credentials stays visible while the engine is disconnected', () => {
  assert.equal(
    SETTINGS_NAV.find((page) => page.id === 'provider-credentials')?.needsEngine,
    false,
    'the page owns engine recovery and must not be replaced by the generic engine-required placeholder',
  );
});

test('search finds a page by a settings key it owns', () => {
  const hits = searchNav('outputStyle');
  assert.ok(
    hits.some((p) => p.id === 'tools-agent'),
    'searching a settings key must reach the page that owns it',
  );
});

test('base URL search belongs to custom providers, not built-in credentials', () => {
  assert.deepEqual(
    searchNav('baseUrl').map((page) => page.id),
    ['custom-providers'],
  );
});

test('search finds nothing for a key no page declares', () => {
  assert.deepEqual(
    searchNav('zzzzz-not-a-setting'), [],
    'if this returned hits, the search test above would prove nothing',
  );
});

// Until Task 9 of the desktop-audio-capability plan, `voice` was the one
// `implemented: false` entry left in `SETTINGS_NAV` — every OTHER page had
// already been built by Tasks 15-19. `voice` needed the voice preferences/
// capability-probe/capture/synthesis modules those tasks' own predecessors
// (Tasks 4-8) built first, which did not exist yet when `nav.ts` was
// written. With `Voice.tsx` landed, there is no more honest
// `implemented: false` page left to demonstrate — see
// `settings-screen.test.mjs`'s `page-content` scenario, which now checks
// `voice` renders real content the same way it already checks the other
// fifteen pages.
test('every declared settings page is implemented', () => {
  for (const page of SETTINGS_NAV) {
    assert.equal(page.implemented, true, `${page.id}.implemented must be true`);
  }
});

// Task 20 fix round 1, Important: before this, every `implemented: true`
// page having a `PAGE_CONTENT` entry was true by coincidence — the fourteen
// ids on each side happened to line up. `PAGE_CONTENT` is a
// `Partial<Record<string, ...>>`, so a silently-dropped or typo'd key would
// type-check fine and just fall through to the `not-wired` placeholder at
// runtime. This pins the correspondence directly: every page this shell
// claims is built must actually have a component registered for it, so the
// layer-switcher-over-placeholder state this task closed off cannot come
// back through a future edit that adds a nav entry (or a `PAGE_CONTENT` key)
// without its other half.
test('every implemented nav page has a real PAGE_CONTENT entry — not by coincidence', () => {
  for (const page of SETTINGS_NAV.filter((p) => p.implemented)) {
    assert.ok(
      PAGE_CONTENT[page.id],
      `${page.id} is implemented:true but has no PAGE_CONTENT component — it would silently fall back to the "not-wired" placeholder`,
    );
  }
});

test('configuration files are discoverable in diagnostics without a raw editor page', () => {
  assert.equal(PAGE_CONTENT['raw-json'], undefined);
  assert.equal(SETTINGS_NAV.some((page) => page.id === 'raw-json'), false);
  assert.deepEqual(searchNav('settings.json').map((page) => page.id), ['diagnostics']);
});

test('computer access settings share the Bot label, work offline and support former device names', async () => {
  assert.equal(searchNav('computer use')[0]?.id, 'computer-use');
  assert.equal(searchNav('应用控制')[0]?.id, 'computer-use');
  const page = SETTINGS_NAV.find((entry) => entry.id === 'computer-use');
  assert.equal(page?.layered, false);
  assert.equal(page?.needsEngine, false);
  for (const term of ['Bot', 'desktop assistance', 'Controlled devices', '可控设备', '桌面协助']) {
    assert.ok(searchNav(term).some(entry => entry.id === 'computer-use'));
  }
  for (const locale of DESKTOP_LOCALES) {
    await loadLocaleCatalog(locale);
    const restore = installTestLocale(locale);
    try { assert.equal(navPageLabel(page!), tr('desktop_computer_title')); } finally { restore(); }
  }
});

test('Connect is searchable by its new and former names and by channel without a running session', () => {
  for (const term of ['Connect', '连接', 'IM connections', 'IM 连接', '微信', ...channels.flatMap(c => [c.id, c.label])]) {
    const page = searchNav(term).find(p => p.id === 'im-channels');
    assert.ok(page && !page.needsEngine && !page.layered && PAGE_CONTENT[page.id]);
  }
});

test('Connect uses the localized name in the sidebar and page header', async () => {
  const page = SETTINGS_NAV.find(entry => entry.id === 'im-channels')!;
  const labels = { en: 'Connect', 'zh-Hans': '连接', 'zh-Hant': '連線', ja: '接続', ko: '연결' };
  for (const locale of DESKTOP_LOCALES) {
    await loadLocaleCatalog(locale);
    const restore = installTestLocale(locale);
    try {
      assert.equal(navPageLabel(page), labels[locale]);
      assert.ok(searchNav(labels[locale]).includes(page));
      assert.notEqual(tr('desktop_connect_stopped'), tr('desktop_apps_stopping'), locale);
    } finally {
      restore();
    }
  }
});
