import { electronTestSwitches } from './fixtures/electron-test-environment.mjs';
import fusionEnabled from '../../../config/fusion-enabled.json' with { type: 'json' };
import connectCatalog from '../../../resources/connect/channels.json' with { type: 'json' };
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

import react from '@vitejs/plugin-react';
import { createServer } from 'vite';
import electronBinary from 'electron';
import { runSettingsScreenProcess } from './fixtures/settings-screen-process.mjs';

const electronRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const fixtureRoot = join(electronRoot, 'test', 'fixtures');
const electronDriver = join(fixtureRoot, 'settings-screen-electron.mjs');

async function runScenario(scenario, fixtureTheme = process.env.LINGXI_SETTINGS_SCREEN_THEME === 'dark' ? 'dark' : 'light') {
  const viteCacheDir = mkdtempSync(join(tmpdir(), `lingxi-settings-screen-vite-${scenario}-`));
  const vite = await createServer({
    root: fixtureRoot,
    cacheDir: viteCacheDir,
    optimizeDeps: { entries: ['settings-screen-fixture.html'] },
    configFile: false,
    logLevel: 'error',
    server: {
      host: '127.0.0.1', port: 0, strictPort: false, hmr: false,
      // Collection covers use direct asset URLs outside the Electron package.
      fs: { allow: [electronRoot, resolve(electronRoot, '../../resources/extension-artwork/drawable-nodpi')] },
    },
    plugins: [react()],
    resolve: {
      dedupe: ['react', 'react-dom', 'livekit-client', 'firebase', 'qrcode-generator'],
      alias: { '@renderer': resolve(electronRoot, 'src/renderer') },
    },
  });
  const temporaryUserData = mkdtempSync(join(tmpdir(), `lingxi-settings-screen-electron-${scenario}-`));

  try {
    await vite.listen();
    const address = vite.httpServer?.address();
    assert.ok(address && typeof address === 'object' && address.port, 'Vite fixture server did not bind a port');
    const fixtureUrl = `http://127.0.0.1:${address.port}/settings-screen-fixture.html?theme=${fixtureTheme}&scenario=${scenario}`;
    return await runSettingsScreenProcess(electronBinary, [...electronTestSwitches, electronDriver, fixtureUrl], {
      cwd: electronRoot,
      scenario,
      env: {
        ...process.env,
        ELECTRON_ENABLE_LOGGING: '0',
        ELECTRON_IS_DEV: '0',
        LINGXI_TEST_USER_DATA: temporaryUserData,
        LINGXI_SETTINGS_SCREEN_SCENARIO: scenario,
      },
    });
  } finally {
    await vite.close();
    rmSync(viteCacheDir, { recursive: true, force: true });
    rmSync(temporaryUserData, { recursive: true, force: true });
  }
}

test('Connect opens Discord from search, preserves the query until Escape and fits all editors in short windows', async () => {
  const channels = [
    ...connectCatalog,
    { id: 'qq', label: 'QQ Bot · C2C', fields: ['ALLOW', 'APP_ID', 'APP_SECRET', 'PORT'] },
    { id: 'teams', label: 'Microsoft Teams · Personal', fields: ['ALLOW', 'TENANT_ID', 'APP_ID', 'APP_SECRET', 'PORT'] },
    { id: 'googlechat', label: 'Google Chat · DM', fields: ['ALLOW', 'AUDIENCE', 'PORT'] },
  ];
  for (const theme of ['light', 'dark']) {
    const { editor, layouts } = await runScenario('connect-picker', theme);
    assert.deepEqual(editor, { title: 'Discord', secret: 'password', aligned: true, fits: true });
    for (const width of [760, 520]) {
      const rows = layouts.filter(row => row.width === width);
      assert.deepEqual(rows.map(row => row.id), channels.map(channel => channel.id));
      for (const [index, row] of rows.entries()) {
        const { label, fields } = channels[index];
        const context = `${theme} ${width}px ${row.id}`;
        assert.equal(row.title, label, context);
        assert.equal(row.scheme, theme, context);
        assert.deepEqual(row.fields.map(field => field.name).sort(), [...fields].sort(), context);
        for (const { name, type, autocomplete, labelled, editable, section } of row.fields) {
          const field = `${context} ${name}`;
          const secret = /(?:TOKEN|SECRET|API_KEY)$/.test(name);
          assert.equal(type, secret ? 'password' : 'text', field);
          if (secret) assert.equal(autocomplete, 'new-password', field);
          assert.ok(labelled && editable, `${field} needs an accessible label and editable input`);
          if (fields.length >= 4) {
            const group = ['ALLOW', 'ROOMS'].includes(name) ? 'access'
              : ['SERVER', 'GRAPH_VERSION', 'AUDIENCE', 'PORT'].includes(name) ? 'connection' : 'identity';
            assert.equal(section, group, field);
          }
        }
        if (fields.length >= 4) {
          assert.ok(row.groups.length >= 2 && row.groups.every(title => title && !title.startsWith('connect_')),
            `${context} needs localized field groups`);
        }
        assert.ok(row.blankBlocked, `${context} allows an empty submission`);
        assert.ok(row.fits && row.scrollable && row.actions, `${context} overflow or unreachable controls`);
      }
    }
  }
});

test('usage shows account limits and switches local per-key charts in both appearances', async () => {
  for (const theme of ['light', 'dark']) assert.deepEqual(await runScenario('usage', theme), { limits: [68, 31], fits: true });
});

test('tools settings pair related groups on desktop, stack in narrow windows and toggle from labels', async () => {
  for (const theme of ['light', 'dark']) {
    const { layouts: [wide, narrow], write } = await runScenario('tools-layout', theme);
    assert.ok(wide.paired && wide.fits && wide.fieldsVisible, theme);
    assert.ok(narrow.stacked && narrow.fits, theme);
    assert.deepEqual(write, { destination: 'user', patch: { promptSuggestionEnabled: false } });
  }
});

test('all settings pages fit macOS windows and name their switches', async () => {
  for (const theme of ['light', 'dark']) {
    const states = await runScenario('macos-audit', theme);
    const pagesAt = width => states.filter(state => state.width === width).map(state => state.page);
    const widePages = pagesAt(1000);
    assert.ok(['skills', 'plugins', 'mcp'].every(page => widePages.includes(page)));
    assert.deepEqual(pagesAt(760), widePages);
    assert.deepEqual(states.filter(state => state.activePageHidden || state.clippedLabels.length), [], `${theme}: settings navigation`);
    assert.deepEqual(states.filter(state => state.overflow || state.bottomOverflow || state.unnamedSwitches || state.placeholder), [], `${theme}: layout or accessible names`);
  }
});

test('Skills asks before leaving in a modal and keeps unsaved edits on Escape or Continue', async () => {
  for (const theme of ['light', 'dark']) {
    const result = await runScenario('skills-discard', theme);
    assert.deepEqual(result.back, { centered: true, focus: '继续编辑', discard: '丢弃并离开' });
    assert.deepEqual(result.change, { centered: true, focus: '继续编辑', discard: '丢弃并切换' });
    assert.equal(result.restored, true);
    assert.equal(result.patch, null);
  }
});

test('Skills keeps account sync separate from project settings and edits the private library', async () => {
  for (const theme of ['light', 'dark']) {
    const result = await runScenario('skills-settings', theme);
    assert.deepEqual(result.catalog, {
      names: ['review', 'release-notes', 'design', 'workflow'],
      sources: ['随应用提供 · 只读', '用户目录', '插件 · 只读', '用户目录'],
      neutral: true, error: '解析错误',
    });
    assert.match(result.explanation, /从灵犀账号单向读取.*不会上传本地或项目文件/);
    assert.doesNotMatch(result.explanation, /Claude/);
    assert.equal(result.afterCancel, null);
    assert.equal(result.user, '/lingxi-skills:weekly-report');
    assert.match(result.projectTarget, /对所有项目生效/);
    assert.equal(result.project, null);
    assert.equal(result.fits, true);
    assert.equal(result.providers, null);
    assert.deepEqual(result.calls, []);
    assert.ok(result.actions.every(action => action === 'get_catalog'));
  }
});

test('recommended skills search, add their source and follow the chosen package before installation', async () => {
  for (const theme of ['light', 'dark']) {
    const result = await runScenario('extension-recommendations', theme);
    const { items } = JSON.parse(readFileSync(new URL('../../../resources/extensions/public-directory.json', import.meta.url), 'utf8'));
    const packs = items.filter(item => item.skills?.length);
    assert.deepEqual(result.initial.groups, ['design', 'graphics', 'development', 'database', 'productivity'].map(category =>
      [category, packs.filter(item => item.category === category).length]));
    assert.equal(result.pixelGallery, 'https://patch-gg.github.io/pixelfx/');
    assert.equal(result.initial.overflow, false);
    assert.equal(result.search, true);
    assert.equal(result.installed, true);
    assert.equal(result.narrow, true);
    assert.equal(result.mcpTemplate, true);
    assert.deepEqual(result.mcpScopeOptions, ['user', 'project']);
    assert.deepEqual(result.details, { examples: 2, skills: 4, noMutations: true });
    assert.equal(result.copied, true);
    assert.equal(result.beforeUninstall, 2);
    assert.equal(result.cancelUninstall, true);
    assert.equal(result.credentialCleanup, true);
    assert.equal(result.uninstall.revision, 'b'.repeat(64));
    assert.deepEqual(JSON.parse(result.uninstall.payload_json), { action: 'uninstall', plugin: 'document-skills@anthropic-agent-skills', scope: 'user', confirmed: true });
    assert.equal(result.cancelMcp, true);
    assert.equal(result.removeMcp.scope, 'project');
    assert.equal(result.removeMcp.revision, 'p'.repeat(64));
    assert.deepEqual(JSON.parse(result.removeMcp.payload_json), { scope: 'project', name: 'notion' });
    assert.equal(result.sourceFocused, true);
    assert.deepEqual(result.review, { focused: true, source: 'anthropics/skills', leakedJson: false, hasInput: false });
    assert(result.beforePreview.every(({ command }) => command.action === 'get_catalog'));
    assert.equal(result.beforeConfirmation.filter(({ command }) => command.action === 'apply_operation').length, 0);
    assert.equal(result.selectedPackage.filter(({ command }) => command.action === 'apply_operation').length, 1);
    const applied = result.completed.filter(({ command }) => command.action === 'apply_operation');
    assert.deepEqual(applied.map(({ command }) => JSON.parse(command.payload_json)), [
      { action: 'marketplace_add', source: 'anthropics/skills', scope: 'user', confirmed: true },
      { action: 'install', plugin: 'document-skills@anthropic-agent-skills', scope: 'user', confirmed: true },
    ]);
    assert.equal(applied[1].command.revision, 'b'.repeat(64));
  }
});

test('settings controls expose focus, scope, saving and accessibility preferences', async () => {
  for (const theme of ['light', 'dark']) {
    const state = await runScenario('macos-controls', theme);
    assert.equal(state.searchFocus, true);
    assert.equal(state.savingDisabled, true);
    assert.equal(state.selectedScope, true);
    assert.equal(state.scheme, theme);
    assert.ok(state.primaryContrast >= 4.5, `${theme}: primary label contrast ${state.primaryContrast}`);
    assert.deepEqual(state.accessibility.motion, ['0s', '0s']);
    assert.equal(state.accessibility.border, state.accessibility.text);
    assert.equal(state.accessibility.selectedNavOutline, 'solid');
  }
});

test('extension scope tabs list named projects after User and bind each view to its actual scope', async () => {
  for (const theme of ['light', 'dark']) {
    const result = await runScenario('extension-project-tabs', theme);
    assert.deepEqual(result.withoutProjects, ['推荐', '用户']);
    for (const page of Object.values(result.all)) {
      assert.deepEqual(page.labels, ['推荐', '用户', 'LingXi', 'Breeze', 'client/demo', 'tools/demo']);
    }
    assert.deepEqual(result.all.skills.userItems, ['user skill']);
    assert.deepEqual(result.all.skills.projectItems, ['project skill']);
    assert.deepEqual(result.all.plugins.userItems, ['User plugin']);
    assert.deepEqual(result.all.plugins.projectItems, ['Project plugin']);
    assert.deepEqual(result.all.mcp.userItems, ['user server']);
    assert.deepEqual(result.all.mcp.projectItems.sort(), ['local server', 'project server']);
    assert.equal(result.waiting, true, 'the previous project is hidden while reading a different directory');
    assert.equal(result.staleIsolated, true);
    const { initialLayout, pendingLayout, resolvedLayout } = result.layouts;
    for (const key of ['toolbar', 'tabs', 'list']) {
      assert.notEqual(initialLayout[key], null);
      assert.equal(pendingLayout[key], initialLayout[key], `${theme} pending ${key}`);
      assert.equal(resolvedLayout[key], initialLayout[key], `${theme} resolved ${key}`);
    }
    assert.equal(pendingLayout.selected, 'Breeze');
    assert.equal(pendingLayout.empty, false);
    assert.deepEqual(pendingLayout.rows, []);
    assert.deepEqual(resolvedLayout.reads, ['/work/Breeze:mcp_admin', '/work/client/demo:mcp_admin']);
    assert.equal(result.readFailed, true, 'a read error must not appear as an empty catalog');
    assert.equal(result.after.activeChat, result.before.activeChat);
    assert.deepEqual(result.after.navCalls, []);
    assert.equal(result.chatless.activeChat, '');
    assert.deepEqual(result.chatless.navCalls, []);
    assert.equal(result.projectManager.activeChat, '');
    assert.deepEqual(result.projectManager.navCalls, []);
    assert.equal(result.createScope, 'project');
    assert.equal(result.fits, true);
  }
});

test('plugin install counts appear only for plugins from the verified public source', async () => {
  const result = await runScenario('plugin-install-counts');
  assert.deepEqual(result, { recommended: true, alias: true, customHidden: true, missingHidden: true, detail: true });
});

test('recommendation badges verify source aliases and late catalogs preserve manual drafts', async () => {
  const result = await runScenario('recommendation-catalog-safety');
  assert.deepEqual(result, {
    aliasInstalled: true, refreshed: true, differentSourceNotInstalled: true, retainedManualDraft: true,
    errorKeptSource: true, longSourceFits: true, keepEditingFocused: true, restoredFocus: true, noApplyOnCancel: true,
    removed: { action: 'marketplace_remove', name: 'my-skills', scope: 'user', confirmed: true },
  });
});

test('expanded settings editors fit a narrow macOS window', async () => {
  for (const theme of ['light', 'dark']) {
    const states = await runScenario('macos-editors', theme);
    assert.equal(states.length, fusionEnabled ? 6 : 5);
    assert.deepEqual(states.filter(state => state.overflow || !state.dialogFits || !state.editor), []);
    assert.ok(states.every(state => state.fieldHeights.every(height => height <= 44)), 'single-line fields retain macOS control height');
  }
});

test('the layer switcher appears only on layered pages', async () => {
  const { permissions, diagnostics, mcp, customProviders } = await runScenario('layer-switcher');
  assert.equal(permissions.hasLayerSwitcher, true, 'permissions is layered and must offer user/project');
  assert.equal(diagnostics.hasLayerSwitcher, false, 'diagnostics is client-owned and must not show a layer switcher');
  // `permissions` (编码, layered) vs `diagnostics` (高级, not layered) alone
  // cannot fail a regression that keys the switcher off `group === '编码'`
  // instead of `page.layered` — both pages agree on both properties. These
  // three are the ones that actually separate the two rules.
  assert.equal(mcp.hasLayerSwitcher, false, 'mcp is inside 编码 but NOT layered — its own storage, no layer switcher');
  assert.equal(customProviders.hasLayerSwitcher, false, 'custom providers use Host-wide settings');
});

test('settings preserves content and scroll track insets while scrolling and switching pages', async () => {
  for (const theme of ['light', 'dark']) {
    const result = await runScenario('window-chrome', theme);
    assert.equal(result.hasDragRegion, true);
    assert.equal(result.dragRegionMode, 'drag');
    assert.equal(result.dragRegionHeight, '40px');
    assert.deepEqual(result.dragRegionEdges, [0, 88, 0]);
    for (const page of result.extensionHeaders) {
      assert.equal(page.top, 10, page.id);
      assert.equal(page.hasIntro, false, page.id);
      assert.ok(page.toolbarGap >= 0 && page.toolbarGap <= 12, `${page.id}: toolbar gap ${page.toolbarGap}px`);
      assert.ok(page.controls.every((control) => control.hit && control.mode === 'no-drag'), page.id);
    }
    if (process.platform === 'darwin') assert.ok(result.backLeft >= 88);
    assert.equal(result.computerTop, 10, 'Computer Use starts at the shared top inset');
    assert.equal(result.browserTop, 10, 'Browser breadcrumb starts at the shared top inset');
    for (const [position, state] of Object.entries(result.layout)) {
      const context = `${theme} ${position}`;
      assert.deepEqual(state.viewportInsets, { top: 0, right: 6, bottom: 8 }, `${context}: viewport keeps the window edge insets`);
      assert.deepEqual(state.contentInsets, { top: 10, left: 32, right: 26, bottom: 32 }, `${context}: inner content keeps its padding`);
      assert.equal(state.backTop, 10, `${context}: Back aligns with the start of the content`);
      assert.ok(state.contentBottomClearance >= 32, `${context}: final content clears the bottom padding`);
      assert.deepEqual(state.sidebarInsets, { left: 6, right: 6, bottom: 8 }, `${context}: sidebar scroll track remains inset`);
      assert.equal(state.scrollPaddingTop, '0px', context);
      assert.equal(state.scrollPaddingBottom, '0px', context);
      for (const scrollbar of state.scrollbars) {
        assert.equal(scrollbar.width, 'thin', `${context}: settings uses the shared native width`);
      }
      assert.equal(state.scrollbars[0].colors, state.scrollbars[1].colors, `${context}: both panes use the shared thumb and track colors`);
      assert.notEqual(state.scrollbars[0].colors, 'auto', `${context}: native colors are themed`);
    }
    assert.equal(result.layout.top.scrollTop, 0, 'Voice starts at the top');
    assert.ok(result.layout.bottom.scrollTop > 0, 'Voice has enough content to exercise scrolling');
    assert.equal(result.layout.bottom.atBottom, true, 'Voice reaches the end of its content');
    assert.equal(result.layout.switched.scrollTop, 0, 'switching settings pages resets the content scroll');
    assert.equal(result.layout.returned.scrollTop, 0, 'returning to Voice starts at the top');
    assert.equal(result.layout.narrow.windowWidth, 760, 'the same insets hold in a narrow window');
  }
});

test('the four configuration managers render without horizontal dialog overflow', async () => {
  const result = await runScenario('visual-admin');
  assert.deepEqual(result.pages, ['skills', 'mcp', 'plugins', 'hooks']);
  for (const [page, state] of Object.entries(result.layout)) {
    assert.equal(state.placeholderKind, null, `${page} must render its real settings page`);
    assert.equal(state.horizontalOverflow, false, `${page} must fit the settings dialog horizontally`);
  }
  assert.equal(result.layout.hooks.structuredHookEditor, true, 'hooks must expose event/group/handler controls');
  assert.equal(result.layout.hooks.advancedHookJson, true, 'hooks must retain the advanced JSON editor');
  assert.equal(result.layout.mcp.structuredMcpEditor, true, 'MCP must expose transport-aware structured controls');
  assert.equal(result.layout.plugins.manifestPluginEditor, true, 'plugins must render manifest-driven configuration fields');
});

test('custom providers import, save credentials, preserve edits and isolate session drafts', async () => {
  const result = await runScenario('custom-providers');
  assert.equal(result.locked.editorDisabled, true, 'the editor is disabled while a Host save is pending');
  assert.equal(result.locked.noLayerSwitcher, true);
  assert.deepEqual(result.saved.credentialWrites, ['customlab']);
  assert.equal(JSON.stringify(result.saved.lastProviderSettingsPatch).includes('test-only-secret'), false);
  assert.equal(result.fixedId, true);
  const edited = result.edited.lastProviderSettingsPatch.providers;
  assert.deepEqual(Object.keys(edited), ['customlab']);
  assert.deepEqual(edited.customlab.models[0].aliases, ['fast']);
  assert.deepEqual(edited.customlab.models[0].capabilities, { reasoning: true });
  assert.deepEqual(edited.customlab.models[0].metadata, { display_name: 'Model A' });
  assert.equal(edited.customlab.supportsWebsockets, false);
  assert.equal(edited.customlab.models.length, 1);
  assert.equal(edited.customlab.models[0].id, 'model-renamed');
  assert.deepEqual(edited.customlab.pricing, { 'model-renamed': { inputPerMtok: 1, outputPerMtok: 2 } });
  assert.ok(result.invalidText);
  assert.equal(result.invalidText.includes('test-only-secret'), false);
  assert.equal(result.conflictSkipped, true);
  const imported = result.partial.lastProviderSettingsPatch.providers;
  assert.deepEqual(Object.keys(imported).sort(), ['customlab', 'imported']);
  assert.equal(imported.customlab.baseUrl, 'https://changed.example/v1');
  assert.equal(imported.imported.type, 'anthropic');
  assert.equal(JSON.stringify(imported).includes('test-only-import-secret'), false);
  assert.deepEqual(result.retried.credentialWrites, ['customlab', 'imported']);
  assert.equal(result.clearedOnSwitch, true);
  assert.equal(result.overflow, false);
  assert.match(result.retryError, /正整数/);
  assert.equal(result.malformedRowSurvives, true);
  assert.deepEqual(result.dualAuth, { keyPresent: true });
  assert.deepEqual(result.toggledPricing, { 'final-model': { inputPerMtok: 1, outputPerMtok: 2 }, other: { inputPerMtok: 3, outputPerMtok: 4 } });
  assert.equal(result.pricingTargetProtected, true);
});

test('provider drafts and pending credential writes do not survive switching sessions', async () => {
  const result = await runScenario('provider-session-isolation');
  assert.equal(result.draftCleared, true);
  assert.deepEqual(result.state.credentialWrites, []);
  assert.equal(result.state.hasLayerSwitcher, false, 'provider settings remain Host-wide');
});

test('the project tab requires an open project and the local tab is hidden', async () => {
  const { withoutProject, withProject } = await runScenario('project-tabs');
  assert.equal(withoutProject.userDisabled, false, 'the user layer needs no project and must stay editable');
  assert.equal(withoutProject.projectDisabled, true);
  assert.equal(withoutProject.localDisabled, null);
  // The reason must be visible TEXT, not just a `title=` tooltip: Chromium
  // does not dispatch the pointer events a native tooltip needs on a
  // DISABLED control, and a tooltip is invisible to keyboard/screen-reader
  // users regardless.
  assert.match(withoutProject.layerSwitcherReasonText ?? '', /项目/, 'the disabled reason must be visible text, not a title= tooltip');
  // And the disabling is really keyed on the project, not permanent: once one
  // opens, the project tab becomes usable.
  assert.equal(withProject.projectDisabled, false);
  assert.equal(withProject.localDisabled, null);
  assert.equal(withProject.userDisabled, false);
  assert.equal(withProject.layerSwitcherReasonText, null, 'once a project is open there is nothing to explain');
});

test('the settings shell never renders an engine restart banner', async () => {
  const state = await runScenario('no-engine-banner');
  assert.equal(state.hasBanner, false, 'runtime active/effective differences do not belong in settings chrome');
});

test('opening settings while the session is loading sends nothing, and the snapshot fetch retries once the session is ready — with no extra action', async () => {
  const { initial, whileLoading, afterReady } = await runScenario('session-loading-guard');
  // Counts are relative to each other, not a hardcoded number: React
  // StrictMode's dev-mode mount→cleanup→mount probe re-runs an effect with
  // no cleanup function twice, so exactly how many times the initial,
  // already-ready mount fires the fetch is an artifact of the test harness,
  // not something this scenario is testing.
  assert.equal(whileLoading.refreshCalls, initial.refreshCalls, 'a session still loading must not receive a fetch attempt at all');
  assert.ok(afterReady.refreshCalls > whileLoading.refreshCalls, 'once loading finishes the effect must retry on its own, with no separate action');
});

test('settings excludes background window dragging and Back responds to mouse input', async () => {
  const { panelRegion, backgroundRegion, afterClose } = await runScenario('back-click');
  assert.equal(backgroundRegion, 'drag');
  assert.equal(panelRegion, 'no-drag', 'settings must exclude the native drag regions beneath its overlay');
  assert.equal(afterClose.dialogPresent, false);
  assert.equal(afterClose.closeCalls, 1);
});

test('the settings-focus behavior starts at Back, traverses search, and restores the opener on return', async () => {
  const { onMount, afterForwardTab, afterBackwardTab, afterClose } = await runScenario('focus-trap');
  assert.equal(onMount.activeElementAriaLabel, '返回应用', 'mounting an aria-modal dialog must move focus INTO it, not leave it in the background');
  assert.equal(afterForwardTab.activeElementAriaLabel, '搜索设置', 'Tab from Back moves to search');
  assert.equal(afterBackwardTab.activeElementAriaLabel, '返回应用', 'Shift+Tab from search returns to Back');
  assert.equal(afterClose.activeElementId, 'opener', 'closing must restore focus to whatever had it before the dialog mounted');
});

// This scenario used to select `voice` (the one remaining `implemented:
// false` page after Task 19) and assert `placeholderKind === 'not-
// implemented'`, proving the shell renders an explicit placeholder rather
// than a blank panel for a declared-but-unbuilt page. Task 9 of the
// desktop-audio-capability plan built `Voice.tsx`, so `voice` is now
// `implemented: true` too (pinned by `settings-nav.test.ts`'s "every
// declared settings page is implemented") — there is no more honest
// `implemented: false` page left anywhere in `SETTINGS_NAV` for this
// scenario to demonstrate the `not-implemented` placeholder with, so the
// scenario and this test were retired rather than kept pointed at a page
// that no longer proves anything. `voice` now gets the same positive
// "renders real content, not a placeholder" check as every other page —
// see `all six Task 18 pages...` below (extended to eight).

test('a malformed settings snapshot surfaces as an error banner instead of throwing through the render', async () => {
  const { state, errorTop } = await runScenario('malformed-snapshot');
  assert.equal(state.hasSnapshotError, true);
  assert.ok(errorTop >= 44, 'the error stays inside content below macOS window controls');
});

test('settings pages and the Hooks configuration-file shortcut render real content', async () => {
  const { placeholderKinds, afterHooksEscapeHatch, hasFiles, fileActions } = await runScenario('page-content');
  for (const id of ['permissions', 'tools-agent', 'skills', 'mcp', 'hooks', 'plugins', 'diagnostics', 'voice']) {
    assert.equal(placeholderKinds[id], null, `${id} must render real content, not a placeholder`);
  }
  assert.equal(hasFiles, true);
  assert.equal(afterHooksEscapeHatch.placeholderKind, null);
  assert.deepEqual(fileActions.opened, ['/test/home/.lingxi/settings.json', '/test/project/.lingxi/settings.local.json']);
  assert.equal(fileActions.missingDisabled, true);
  assert.equal(fileActions.brokenShown, true);
  assert.equal(fileActions.error, 'test open failure');
  assert.equal(fileActions.rawEditor, false);
});

test('switching layers clears dirty settings drafts and reopens plugin config from the new layer', async () => {
  // Layer changes remount the settings page. Verify a dirty Tools Agent field
  // is re-seeded immediately and an extension detail reopened afterward reads
  // the selected plugin's config from the new layer.
  const {
    toolsInitial, toolsDirty, toolsAfterSwitch,
    configInitial, configDirty, configAfterSwitch,
  } = await runScenario('layer-reseed');

  assert.equal(toolsInitial, 'Bash', 'the user layer set enabledTools to ["Bash"]');
  assert.equal(toolsDirty, 'Dirty,Value', 'the field must reflect what was typed before any layer switch');
  assert.equal(
    toolsAfterSwitch, '',
    'switching to the project layer (which set nothing) must re-seed the field to empty, not leave the dirty text or the old user-layer value sitting there',
  );

  assert.equal(configInitial, JSON.stringify({ from: 'user' }, null, 2));
  assert.equal(configDirty, 'not even json', 'the textarea must reflect what was typed before any layer switch');
  assert.equal(
    configAfterSwitch, JSON.stringify({ from: 'project' }, null, 2),
    'reopening the same plugin after switching to project must show project config, not the dirty user-layer draft',
  );
});

test('switching layers remounts the page component (key={editingLayer}), independent of any one page\'s own re-seed effect', async () => {
  // Task 18 fix round 2: pins the STRUCTURAL fix directly. Detected via DOM
  // node identity (an expando property surviving or not), not focus —
  // clicking the layer tab to cause the switch would itself move focus to
  // the tab button regardless of remounting.
  const { markerBeforeSwitch, markerAfterSwitch, markerAfterUnrelatedRerender } = await runScenario('remount-on-layer-switch');

  assert.equal(markerBeforeSwitch, 'sentinel-before-switch', 'sanity check: the marker must attach before any switch');
  assert.equal(
    markerAfterSwitch, null,
    'switching editingLayer must remount the page — the marker must NOT survive on a fresh DOM node',
  );

  // Negative control: an unrelated re-render (a fresh snapshot, same page,
  // same layer) must NOT be mistaken for a remount by this same detection
  // mechanism — otherwise this test would trivially pass for the wrong
  // reason (a marker that never survives ANY re-render, remount or not).
  assert.equal(
    markerAfterUnrelatedRerender, 'sentinel-no-layer-change',
    'a re-render that does not change editingLayer must NOT remount the page — the marker must survive',
  );
});

test('adding an allow rule dispatches exactly what capturePermissionEdit would produce, not an inline shape that happens to agree with it today', async () => {
  const { lastPermissionRuleCall } = await runScenario('permission-rule-dispatch');
  assert.deepEqual(lastPermissionRuleCall, {
    destination: 'user',
    behavior: 'allow',
    add: ['Bash(ls:*)'],
    remove: [],
  });
});

test('the layer picker changes the settings directory without opening, creating or activating a conversation', async () => {
  const { beforeSnapshot, onUserLayer, onProjectLayer, pickerOpen, afterSwitch } = await runScenario('layer-project');

  // 每一层都要有一句说明。三个裸标签（用户/项目/本地）不解释任何东西，而它们的
  // 差别有真实后果 —— 「项目」层的文件随仓库提交给整个团队。
  assert.match(onUserLayer.layerDescriptionText ?? '', /本机所有项目/,
    'the user layer must say it applies to every project on this machine');
  assert.match(onProjectLayer.layerDescriptionText ?? '', /提交/,
    'the project layer must say the file is committed and shared with the team');

  // 用户层是本机全局的，给它挂一个项目名就是在暗示一个不存在的作用域。
  assert.equal(onUserLayer.layerProjectName, null, 'the user layer must not claim a project');

  // 种雷：fixture 的 `bootstrap.workspace.path` 是 `/test/project`，而快照里
  // project 层指向 `/test/engine-answer`。读 workspace 的实现会在这里拿到
  // `project`，只有读 `files_json` 的才拿得到 `engine-answer`。
  assert.equal(onProjectLayer.layerProjectName, 'engine-answer',
    'the project name must come from the snapshot files_json, not bootstrap.workspace');
  assert.equal(onProjectLayer.layerProjectPath, '/test/engine-answer',
    'the full path is always shown alongside the name — basenames collide');

  // 快照还没到时不猜：宁可说「还不知道」也不要指着 B 写 A。
  assert.equal(beforeSnapshot.layerProjectName, null);
  assert.match(beforeSnapshot.layerProjectUnknown ?? '', /确认/,
    'with no snapshot yet the UI must say it does not know the project, not invent one');

  assert.equal(pickerOpen.hasProjectPicker, true, 'the switch button must open a project list');
  assert.equal(pickerOpen.projectSwitchWarning, null);
  assert.equal(afterSwitch.layerProjectPath, '/test/other');
  assert.equal(afterSwitch.activeChat, beforeSnapshot.activeChat);
  assert.deepEqual(afterSwitch.navCalls, []);
  assert.ok(afterSwitch.projectReads.includes('/test/other:refresh_listings'));
});

 test('Skills and MCP use separate list and detail pages with guarded back navigation', async () => {
  const result = await runScenario('configuration-navigation');
  for (const [page, checks] of Object.entries(result)) {
    for (const [name, passed] of Object.entries(checks)) assert.equal(passed, true, `${page}: ${name}`);
  }
});


test('provider region saves Host settings and permits retry after an apply failure', async () => {
  const result = await runScenario('provider-region');
  assert.equal(result.initial, true);
  assert.deepEqual(result.saved, { providerRegion: 'china_mainland' });
  assert.equal(result.pending, true);
  assert.equal(result.retried, true);
});

test('Plugins, MCP and Skills share settings chrome while preserving catalogs, drafts and responsive layout', async () => {
  for (const theme of ['light', 'dark']) {
    const { baseline, shell, beforeConfirm, afterConfirm, ...checks } = await runScenario('customize', theme);
    for (const [name, passed] of Object.entries(checks)) assert.equal(passed, true, `${theme}: ${name}; ${JSON.stringify(checks)}`);
    for (const [page, state] of Object.entries(shell)) {
      const context = `${theme}: ${page}`;
      assert.deepEqual(state.geometry, baseline.geometry, `${context}: sidebar, insets, title and navigation match General`);
      assert.equal(state.title, state.navigationLabel, `${context}: title matches the settings navigation`);
      assert.equal(state.selectedNavigation, 'page', `${context}: current page is marked in settings navigation`);
      assert.equal(state.settingsSearchVisible, true, `${context}: shared settings search remains visible`);
      assert.equal(state.backButtonCount, 1, `${context}: there is one way back to the app`);
      assert.equal(state.contentScrollCount, 1, `${context}: the shell owns content scrolling`);
      assert.equal(state.legacyChromeCount, 0, `${context}: no separate Customize navigation is rendered`);
      assert.equal(state.duplicateHeadingCount, 0, `${context}: page content does not repeat the shell title`);
      assert.equal(state.nestedScrollCount, 0, `${context}: catalogs do not add a nested scroll surface`);
      assert.equal(state.layerControlCount, 0, `${context}: scopes live in the catalog switcher`);
      assert.equal(state.layerControlsVisible, false, context);
      assert.equal(state.horizontalOverflow, false, `${context}: content fits the window`);
    }
    assert.equal(beforeConfirm.filter(({ command }) => command.action === 'apply_operation').length, 0);
    const preview = beforeConfirm.find(({ command }) => command.action === 'preview_operation');
    assert.deepEqual(JSON.parse(preview.command.payload_json), { action: 'install', plugin: 'review@acme', scope: 'user' });
    const applied = afterConfirm.find(({ command }) => command.action === 'apply_operation');
    assert.equal(applied.command.revision, 'a'.repeat(64));
    assert.deepEqual(JSON.parse(applied.command.payload_json), { action: 'install', plugin: 'review@acme', scope: 'user', confirmed: true });
  }
});


test('language selection updates mounted settings, persists across reloads, and follows system/cross-window changes', async () => {
  const { options, destinations, rows, localizedSearch, restored, system, synced } = await runScenario('localization');
  assert.deepEqual(options, ['now', 'next', 'later']);
  assert.deepEqual(destinations, ['appearance', 'projects', 'diagnostics', 'about']);
  assert.deepEqual(rows.map(row => row.locale), ['en', 'ja', 'ko', 'zh-Hant', 'zh-Hans']);
  assert.deepEqual(rows.map(row => row.navigation), ['General', '一般', '일반', '一般', '通用']);
  assert.deepEqual(rows.map(row => row.search), ['Search settings', '設定を検索', '설정 검색', '搜尋設定', '搜索设置']);
  for (const row of rows) { assert.equal(row.sameSelect, true); assert.equal(row.selected, row.locale); assert.equal(row.overflow, false, row.locale); }
  assert.deepEqual(localizedSearch, { before: false, after: true, query: '音声' });
  assert.equal(restored, 'en');
  assert.deepEqual(system, { lang: 'ja', preference: '', showsLanguage: true });
  assert.equal(synced, 'ko');
});
