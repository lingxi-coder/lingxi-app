import { configureFixtureWindow } from './electron-test-environment.mjs';
import { runSettingsFixture } from './settings-screen-process.mjs';
import { app, BrowserWindow } from 'electron';
import fusionEnabled from '../../../../config/fusion-enabled.json' with { type: 'json' };
import connectCatalog from '../../../../resources/connect/channels.json' with { type: 'json' };
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const url = process.argv.find((argument) => argument.startsWith('http://') || argument.startsWith('https://'));
if (!url) throw new Error('fixture URL is required');

const testUserData = process.env.LINGXI_TEST_USER_DATA;
if (testUserData) app.setPath('userData', testUserData);
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('disable-software-rasterizer');

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
async function waitFor(webContents, expression, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await webContents.executeJavaScript(expression)) return;
    await delay(25);
  }
  throw new Error(`timed out waiting for: ${expression}`);
}

// Run in the renderer. Check the actual scrollport and hit targets, including
// fields which only become visible after scrolling a short window.
function measureConnectEditor() {
  const modal = document.querySelector('.im-modal[open]');
  const detail = modal.querySelector('.im-detail');
  const inputs = [...detail.querySelectorAll('input')];
  const buttons = [...modal.querySelectorAll('footer button')];
  const reachable = element => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.right <= innerWidth + 1 &&
      rect.top >= 0 && rect.bottom <= innerHeight + 1 &&
      element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  };
  const fields = inputs.map(input => {
    input.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    const label = input.labels[0]?.textContent.trim();
    return {
      name: input.name,
      type: input.type,
      autocomplete: input.autocomplete,
      labelled: !!label && !label.startsWith('connect_'),
      editable: reachable(input) && input.required && !input.readOnly && !input.disabled,
      section: input.closest('.im-field-section')?.dataset.section,
    };
  });
  detail.scrollTop = detail.scrollHeight;
  const sections = [...detail.querySelectorAll('.im-field-section')];
  return {
    fields,
    title: modal.querySelector('header h2').textContent,
    scheme: getComputedStyle(modal).colorScheme,
    groups: sections.map(section => section.querySelector('h3')?.textContent.trim()),
    fits: [modal, ...modal.querySelectorAll('header, .im-editor, .im-detail, .im-row, footer')]
      .every(el => el.scrollWidth <= el.clientWidth + 1),
    scrollable: detail.scrollHeight <= detail.clientHeight + 1 ||
      (['auto', 'scroll'].includes(getComputedStyle(detail).overflowY) && detail.scrollTop > 0),
    actions: buttons.length === 2 && buttons.every(reachable),
  };
}

async function runConnectPicker(window, webContents) {
  const ids = [...connectCatalog.map(channel => channel.id), 'qq', 'teams', 'googlechat'];
  const run = expression => webContents.executeJavaScript(expression);
  const wait = expression => waitFor(webContents, expression);
  const key = keyCode => {
    webContents.sendInputEvent({ type: 'keyDown', keyCode });
    webContents.sendInputEvent({ type: 'keyUp', keyCode });
  };
  const capture = async name => {
    const folder = process.env.LINGXI_SETTINGS_SCREENSHOT_DIR;
    if (!folder) return;
    mkdirSync(folder, { recursive: true });
    await delay(160);
    const theme = new URL(url).searchParams.get('theme');
    writeFileSync(join(folder, theme + '-' + name + '.png'), (await window.capturePage()).toPNG());
  };
  await configureFixtureWindow(window);
  window.setContentSize(760, 600);
  if (process.env.LINGXI_SETTINGS_SCREENSHOT_DIR) window.showInactive();
  await run(`
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    window.lingxi.imChannels = async command => {
      if (command.action !== 'list') throw new Error('Read-only fixture');
      return ${JSON.stringify(ids)}.map(id => ({
        id, scope: 'fixture', status: 'stopped', revision: '', values: {}, saved: [], sessions: [],
      }));
    };
    window.__settingsScreenTest.selectPage('im-channels');
  `);
  await wait('!!document.querySelector(".im-welcome .im-add")');
  await run('document.querySelector(".im-add").click()');
  await wait('document.activeElement.matches(".im-search input")');
  await capture('connect-picker');
  await webContents.insertText('discord');
  await wait('document.querySelectorAll(".im-picker .im-item").length === 1');
  key('Enter');
  await wait('document.activeElement.id === "im-ALLOW"');
  const editor = await run(`(() => {
    const modal = document.querySelector('.im-modal[open]');
    return {
      title: modal.querySelector('h2').textContent,
      secret: modal.querySelector('#im-BOT_TOKEN')?.type,
      aligned: modal.querySelector('#im-BOT_TOKEN').offsetLeft === modal.querySelector('#im-ALLOW').offsetLeft,
      fits: [...modal.querySelectorAll('.im-row, .im-detail, footer')].every(el => el.scrollWidth <= el.clientWidth + 1),
    };
  })()`);
  await capture('discord-editor');
  await run('document.querySelector(".im-modal header button").click()');
  await wait('document.activeElement.matches(".im-search input") && document.activeElement.value === "discord"');
  key('Escape');
  await wait(`document.activeElement.matches(".im-search input") && !document.activeElement.value &&
    document.querySelectorAll(".im-picker .im-item").length === ${ids.length}`);

  const layouts = [];
  for (const [width, height] of [[760, 700], [520, 380]]) {
    window.setContentSize(width, height);
    await wait(`innerWidth === ${width} && innerHeight === ${height}`);
    for (const id of ids) {
      await run(`document.querySelector('.im-picker [data-channel="${id}"]').click()`);
      await wait('!!document.querySelector(".im-editor input")');
      await capture(`connect-${id}-${width}`);
      const layout = await run(`(${measureConnectEditor})()`);
      // Fakechat is initially valid because its only field has a default port.
      // Clear all port defaults to test genuinely blank forms, then restore
      // them so navigating back never discards an unsaved change.
      const port = await run('document.querySelector("#im-PORT")?.value');
      const setPort = value => run(`(() => {
        const input = document.querySelector('#im-PORT');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      if (port) await setPort('');
      const blankBlocked = await run(`[...document.querySelectorAll('.im-editor input')].every(input => !input.value) &&
        document.querySelector('.im-editor button[type=submit]').disabled`);
      if (port) await setPort(port);
      layouts.push({ id, width, ...layout, blankBlocked });
      await run('document.querySelector(".im-modal header button").click()');
      await wait('document.activeElement.matches(".im-search input")');
    }
  }
  return { editor, layouts };
}

async function runUsageScenario(window, webContents) {
  const run = expression => webContents.executeJavaScript(expression);
  window.setContentSize(1060, 860);
  await run('window.__settingsScreenTest.selectPage("usage")');
  await waitFor(webContents, 'document.querySelectorAll(".usage-dashboard meter").length === 2');
  const limits = await run('Array.from(document.querySelectorAll("meter"), m => m.value)');
  const folder = process.env.LINGXI_SETTINGS_SCREENSHOT_DIR;
  if (folder) {
    window.showInactive(); await delay(200); mkdirSync(folder, { recursive: true });
    const theme = new URL(url).searchParams.get('theme');
    writeFileSync(join(folder, 'desktop-' + theme + '.png'), (await window.capturePage()).toPNG());
  }
  await run('document.querySelectorAll(".usage-tabs [role=tab]")[1].click()');
  const total = 'document.querySelector(".daily-usage figcaption strong")?.textContent';
  for (const [key, expected] of [[0, '111'], [1, '211']]) {
    await run(`(() => {
      const s = document.querySelector(".usage-toolbar select");
      s.selectedIndex = ${key};
      s.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor(webContents, `${total} === '${expected}' && document.querySelectorAll(".daily-hit").length === 7`);
  }
  await run('document.querySelectorAll(".daily-usage figcaption button")[1].click()');
  await waitFor(webContents, `${total} === '422' && document.querySelectorAll(".daily-hit").length === 30`);
  await run('document.querySelectorAll(".daily-usage figcaption button")[3].click()');
  await waitFor(webContents, 'document.querySelector(".daily-plot rect") && !document.querySelector(".daily-plot polyline")');
  if (await run('!!document.querySelector(".usage-credential, .usage-provider-line")')) {
    throw new Error('Desktop must not ask for a provider reporting credential');
  }
  window.setContentSize(760, 640);
  await delay(80);
  const fits = await run('document.querySelector(".settings-content-scroll").scrollWidth <= document.querySelector(".settings-content-scroll").clientWidth + 1');
  return { limits, fits };
}

async function runProviderRegionScenario(window, webContents) {
  const run = (expression) => webContents.executeJavaScript(expression);
  await run('window.__settingsScreenTest.setProviderSettings({providers:{},routing:{},providerRegion:"international"})');
  await run('window.__settingsScreenTest.selectPage("custom-providers")');
  await waitFor(webContents, `Boolean(document.querySelector('[aria-label="模型区域"]'))`);
  const initial = await run('document.querySelector(\'[aria-label="模型区域"]\').value === "international"');
  await run('window.__settingsScreenTest.failNextProviderApply()');
  await run(`(() => { const select=document.querySelector('[aria-label="模型区域"]'); select.value='china_mainland'; select.dispatchEvent(new Event('change',{bubbles:true})); })()`);
  await waitFor(webContents, 'window.__settingsScreenTest.state().lastProviderSettingsPatch?.providerRegion === "china_mainland"');
  const saved = await run('window.__settingsScreenTest.state().lastProviderSettingsPatch');
  await waitFor(webContents, 'document.body.textContent.includes("Provider settings were saved but are not applied")');
  const pending = await run('document.querySelector(\'[aria-label="模型区域"]\').value === "china_mainland"');
  const folder=process.env.LINGXI_SETTINGS_SCREENSHOT_DIR;
  if(folder){window.showInactive(); await delay(350); mkdirSync(folder,{recursive:true});writeFileSync(join(folder,'provider-region.png'),(await window.capturePage()).toPNG()); window.hide();}
  await run(`[...document.querySelectorAll('button')].find(b=>b.textContent==='Retry').click()`);
  await waitFor(webContents, '!document.body.textContent.includes("Provider settings were saved but are not applied")');
  const retried = await run('JSON.stringify(window.__settingsScreenTest.state().lastProviderSettingsPatch) === "{}"');
  return {initial,saved,pending,retried};
}

async function runLayerSwitcherScenario(webContents) {
  await webContents.executeJavaScript('window.__settingsScreenTest.selectPage("permissions")');
  const permissions = await webContents.executeJavaScript('window.__settingsScreenTest.state()');
  await webContents.executeJavaScript('window.__settingsScreenTest.selectPage("diagnostics")');
  const logText = `document.querySelector('[data-testid="diagnostics-log"]')?.textContent`;
  await waitFor(webContents, `${logText}?.includes("fixture-log-")`);
  const firstLog = await webContents.executeJavaScript(logText);
  await webContents.executeJavaScript(`document.querySelector('[data-testid="diagnostics-refresh"]').click()`);
  await waitFor(webContents, `${logText}?.includes("fixture-log-") && ${logText} !== ${JSON.stringify(firstLog)}`);
  const diagnostics = await webContents.executeJavaScript('window.__settingsScreenTest.state()');
  // The pair above (编码/layered vs 高级/not-layered) cannot fail a
  // regression that reads `group === '编码'` instead of `page.layered` —
  // both pages agree on group AND layered. These three are the ones that
  // actually separate the two rules (see `nav.ts`'s own exception comments):
  // `mcp` is IN 编码 but not layered; `custom-providers` is
  // OUTSIDE 编码 and now Host-wide rather than layered.
  await webContents.executeJavaScript('window.__settingsScreenTest.selectPage("mcp")');
  const mcp = await webContents.executeJavaScript('window.__settingsScreenTest.state()');
  await webContents.executeJavaScript('window.__settingsScreenTest.selectPage("custom-providers")');
  const customProviders = await webContents.executeJavaScript('window.__settingsScreenTest.state()');
  return { permissions, diagnostics, mcp, customProviders };
}

async function runProjectTabsScenario(webContents) {
  await webContents.executeJavaScript('window.__settingsScreenTest.selectPage("permissions")');
  const withoutProject = await webContents.executeJavaScript('window.__settingsScreenTest.state()');
  await webContents.executeJavaScript('window.__settingsScreenTest.setHasProject(true)');
  const withProject = await webContents.executeJavaScript('window.__settingsScreenTest.state()');
  return { withoutProject, withProject };
}

/**
 * 层切换器旁的项目身份来自**引擎**回传的 `files_json`，而不是渲染端的
 * `bootstrap.workspace.path`。这个场景刻意让两者不一致：workspace 说
 * `/test/project`，快照里的 project 层却指向 `/test/engine-answer`。
 * 直接读 workspace 的实现会在这里报出 `project` 而不是 `engine-answer`。
 *
 * 随后选择另一个项目，检查设置请求的目标目录和当前对话的身份。
 */
async function runLayerProjectScenario(webContents) {
  const call = (expression) => webContents.executeJavaScript(expression);
  await call('window.__settingsScreenTest.setHasProject(true)');
  await call('window.__settingsScreenTest.selectPage("permissions")');

  // 先停在项目层、且快照还没到 —— 「不知道是哪个项目」必须说出来，而不是
  // 悄悄回落到界面侧的当前项目。
  await call('window.__settingsScreenTest.clickLayerTab("project")');
  const beforeSnapshot = await call('window.__settingsScreenTest.state()');

  await call(`window.__settingsScreenTest.setSettingsFiles(${JSON.stringify([
    { layer: 'user', path: '/test/home/.lingxi/settings.json', exists: true, parsed: true },
    { layer: 'project', path: '/test/engine-answer/.lingxi/settings.json', exists: true, parsed: true },
    { layer: 'local', path: '/test/engine-answer/.lingxi/settings.local.json', exists: false, parsed: true },
  ])})`);

  const onProjectLayer = await call('window.__settingsScreenTest.state()');
  await call('window.__settingsScreenTest.clickLayerTab("user")');
  const onUserLayer = await call('window.__settingsScreenTest.state()');
  await call('window.__settingsScreenTest.clickLayerTab("project")');

  await call(`window.__settingsScreenTest.setProjectList(${JSON.stringify(['/test/engine-answer', '/test/other'])}, ${JSON.stringify({
    '/test/other': {
      sessions: [
        { uuid: 'older', title: 'older', modified_rfc3339: '2026-01-01T00:00:00Z', message_count: 1, mode: 'code', path: '/test/other/older.jsonl' },
        { uuid: 'newest', title: 'newest', modified_rfc3339: '2026-06-01T00:00:00Z', message_count: 2, mode: 'code', path: '/test/other/newest.jsonl' },
      ],
    },
  })})`);
  await call('window.__settingsScreenTest.clickTestId("layer-project-switch")');
  const pickerOpen = await call('window.__settingsScreenTest.state()');

  await call('window.__settingsScreenTest.clickProjectOption("/test/other")');
  await new Promise((resolve) => setTimeout(resolve, 250));
  const afterSwitch = await call('window.__settingsScreenTest.state()');

  return { beforeSnapshot, onUserLayer, onProjectLayer, pickerOpen, afterSwitch };
}

async function runNoEngineBannerScenario(webContents) {
  await webContents.executeJavaScript(
    'window.__settingsScreenTest.setSnapshot({ model: "opus", theme: "dark" }, { model: "sonnet", theme: "dark" })',
  );
  return webContents.executeJavaScript('window.__settingsScreenTest.state()');
}

async function runMalformedSnapshotScenario(webContents) {
  await webContents.executeJavaScript('window.__settingsScreenTest.setMalformedSnapshot()');
  await waitFor(webContents, 'Boolean(document.querySelector("[data-testid=settings-snapshot-error]"))');
  const state = await webContents.executeJavaScript('window.__settingsScreenTest.state()');
  const errorTop = await webContents.executeJavaScript('document.querySelector("[data-testid=settings-snapshot-error]").getBoundingClientRect().top');
  return { state, errorTop };
}

async function runSessionLoadingGuardScenario(webContents) {
  // The initial mount (session already "ready") fires the fetch-on-ready
  // effect at least once — exactly how many is a React StrictMode artifact
  // (its dev-mode mount→cleanup→mount probe re-runs effects with no cleanup
  // function twice), not something this scenario cares about. Every
  // assertion below is relative to THIS baseline, not a hardcoded count.
  const initial = await webContents.executeJavaScript('window.__settingsScreenTest.state()');

  // Close and reopen while the session is loading: a naive `[activeSessionId]`
  // dependency would fire once here, find `command()` silently no-opping
  // (the host guard for a loading session), and never retry once loading
  // finishes — leaving the snapshot permanently null.
  await webContents.executeJavaScript('window.__settingsScreenTest.closeSettings()');
  await webContents.executeJavaScript('window.__settingsScreenTest.setSessionLoading(true)');
  await webContents.executeJavaScript('window.__settingsScreenTest.openSettings()');
  await waitFor(webContents, 'window.__settingsScreenTest.state().dialogPresent');
  const whileLoading = await webContents.executeJavaScript('window.__settingsScreenTest.state()');

  // Now the session finishes loading — the effect must retry on its own,
  // with no user action and no separate "refresh after restart" call needed.
  await webContents.executeJavaScript('window.__settingsScreenTest.setSessionLoading(false)');
  await waitFor(webContents, `window.__settingsScreenTest.state().refreshCalls > ${whileLoading.refreshCalls}`);
  const afterReady = await webContents.executeJavaScript('window.__settingsScreenTest.state()');
  return { initial, whileLoading, afterReady };
}

async function runPageContentScenario(webContents) {
  // Task 18 fix round 1, Important: the registration test in
  // `settings-coding-pages.test.ts` only asserted `nav.ts` says
  // `implemented: true` — true before this task's diff too, since `nav.ts`
  // was untouched. Nothing anywhere asserted `PAGE_CONTENT` (SettingsScreen.tsx),
  // which is what actually determines whether selecting one of these six
  // pages renders real content or the "not wired yet" placeholder. This
  // scenario selects each and reports `placeholderKind`, which is `null`
  // only when a real component is mounted.
  //
  // `voice` joined this list in Task 9 of the desktop-audio-capability
  // plan. Before that it was the one remaining `implemented: false` page —
  // a dedicated `placeholder` scenario used to select it and assert
  // `placeholderKind === 'not-implemented'` here. With `Voice.tsx` landed
  // there is no more honest `implemented: false` page left to demonstrate
  // that placeholder kind with, so that scenario was retired; `voice` now
  // gets the same positive "renders real content" check as every other
  // page in this list instead.
  const ids = ['permissions', 'tools-agent', 'skills', 'mcp', 'hooks', 'plugins', 'diagnostics', 'voice'];
  const placeholderKinds = {};
  for (const id of ids) {
    await webContents.executeJavaScript(`window.__settingsScreenTest.selectPage(${JSON.stringify(id)})`);
    const state = await webContents.executeJavaScript('window.__settingsScreenTest.state()');
    placeholderKinds[id] = state.placeholderKind;
  }

  // The Hooks shortcut must reach the diagnostics configuration files.
  await webContents.executeJavaScript('window.__settingsScreenTest.selectPage("hooks")');
  await waitFor(webContents, 'Boolean(document.querySelector(\'[data-testid="hooks-open-settings-files"]\'))');
  await webContents.executeJavaScript('document.querySelector(\'[data-testid="hooks-open-settings-files"]\').click()');
  await waitFor(webContents, 'document.querySelector(\'[data-nav-page="diagnostics"]\')?.getAttribute("aria-current") === "page" && document.body.textContent.includes("配置文件")');
  const afterHooksEscapeHatch = await webContents.executeJavaScript('window.__settingsScreenTest.state()');

  const hasFiles = await webContents.executeJavaScript('document.body.textContent.includes("配置文件")');
  await webContents.executeJavaScript(`window.__settingsScreenTest.setSettingsFiles([
    { layer: 'user', path: '/test/home/.lingxi/settings.json', exists: true, parsed: true },
    { layer: 'project', path: '/test/project/.lingxi/settings.json', exists: false, parsed: true },
    { layer: 'local', path: '/test/project/.lingxi/settings.local.json', exists: true, parsed: false, parse_error: 'Invalid JSON' }
  ])`);
  await waitFor(webContents, 'Boolean(document.querySelector(\'[data-testid="settings-file-open-user"]\'))');
  const fileActions = await webContents.executeJavaScript(`(async () => {
    const opened = [];
    window.lingxi = { openSettingsFile: async (path) => { opened.push(path); } };
    const user = document.querySelector('[data-testid="settings-file-open-user"]');
    const project = document.querySelector('[data-testid="settings-file-open-project"]');
    const local = document.querySelector('[data-testid="settings-file-open-local"]');
    user.click(); local.click();
    await new Promise(resolve => setTimeout(resolve, 20));
    const brokenShown = document.body.textContent.includes('解析失败：Invalid JSON');
    window.lingxi.openSettingsFile = async () => { throw new Error('test open failure'); };
    user.click();
    await new Promise(resolve => setTimeout(resolve, 20));
    return { opened, missingDisabled: project.disabled, brokenShown,
      error: document.querySelector('[data-testid="settings-file-error"]')?.textContent,
      rawEditor: Boolean(document.querySelector('[data-testid="raw-json-textarea"]')) };
  })()`);
  const screenshotDir = process.env.LINGXI_SETTINGS_SCREENSHOT_DIR;
  if (screenshotDir) {
    mkdirSync(screenshotDir, { recursive: true });
    writeFileSync(join(screenshotDir, 'diagnostics-files.png'), (await webContents.capturePage()).toPNG());
  }
  return { placeholderKinds, afterHooksEscapeHatch, hasFiles, fileActions };
}

async function runWindowChromeScenario(window, webContents) {
  const run = (expression) => webContents.executeJavaScript(expression);
  const theme = new URL(url).searchParams.get('theme') ?? 'light';
  const capture = async (position) => {
    const screenshotDir = process.env.LINGXI_SETTINGS_SCREENSHOT_DIR;
    if (!screenshotDir) return;
    window.showInactive();
    await delay(120);
    mkdirSync(screenshotDir, { recursive: true });
    writeFileSync(join(screenshotDir, `settings-voice-${theme}-${position}.png`), (await window.capturePage()).toPNG());
    window.hide();
  };
  const measure = () => run(`(() => {
    const dialog = document.querySelector('[role="dialog"]');
    const contentScroll = document.querySelector('.settings-content-scroll');
    const inner = document.querySelector('.settings-content-inner');
    const sidebarScroll = document.querySelector('.settings-nav-scroll');
    const sidebar = sidebarScroll.parentElement;
    const rect = (element) => element.getBoundingClientRect();
    const dialogRect = rect(dialog);
    const scrollRect = rect(contentScroll);
    const innerRect = rect(inner);
    const headerRect = rect(inner.firstElementChild);
    const backRect = rect(dialog.querySelector('.settings-back-button'));
    const lastChild = inner.lastElementChild;
    const sidebarRect = rect(sidebar);
    const sidebarScrollRect = rect(sidebarScroll);
    const sidebarStyle = getComputedStyle(sidebar);
    const style = getComputedStyle(contentScroll);
    // Padding belongs to the shared content wrapper. Nested details/card
    // margins can collapse, so their rectangle difference is clearance,
    // not a reliable way to infer the wrapper's CSS padding.
    const pixels = (value) => Math.round(value * 100) / 100;
    return {
      viewportInsets: {
        top: pixels(scrollRect.top - dialogRect.top),
        right: pixels(dialogRect.right - scrollRect.right),
        bottom: pixels(dialogRect.bottom - scrollRect.bottom),
      },
      contentInsets: {
        top: pixels(headerRect.top - innerRect.top),
        left: pixels(headerRect.left - innerRect.left),
        right: pixels(innerRect.right - headerRect.right),
        bottom: parseFloat(getComputedStyle(inner).paddingBottom),
      },
      backTop: pixels(backRect.top - dialogRect.top),
      contentBottomClearance: pixels(innerRect.bottom - rect(lastChild).bottom),
      sidebarInsets: {
        left: pixels(sidebarScrollRect.left - sidebarRect.left - parseFloat(sidebarStyle.borderLeftWidth)),
        right: pixels(sidebarRect.right - parseFloat(sidebarStyle.borderRightWidth) - sidebarScrollRect.right),
        bottom: pixels(sidebarRect.bottom - sidebarScrollRect.bottom),
      },
      scrollPaddingTop: style.paddingTop,
      scrollPaddingBottom: style.paddingBottom,
      scrollTop: contentScroll.scrollTop,
      atBottom: Math.abs(contentScroll.scrollHeight - contentScroll.clientHeight - contentScroll.scrollTop) <= 1,
      windowWidth: window.innerWidth,
      scrollbars: [contentScroll, sidebarScroll].map((element) => {
        const { scrollbarWidth, scrollbarColor } = getComputedStyle(element);
        return { width: scrollbarWidth, colors: scrollbarColor };
      }),
    };
  })()`);
  await run('window.__settingsScreenTest.selectPage("voice")');
  await waitFor(webContents, 'Boolean(document.querySelector(\'[aria-label="语音会话模式"]\'))');
  const top = await measure();
  await capture('top');
  await run('document.querySelector(".settings-content-scroll").scrollTop = document.querySelector(".settings-content-scroll").scrollHeight');
  await delay(50);
  const bottom = await measure();
  await capture('bottom');
  await run('window.__settingsScreenTest.selectPage("general")');
  await waitFor(webContents, 'document.querySelector(".settings-content-scroll").scrollTop === 0');
  const switched = await measure();
  await run('window.__settingsScreenTest.selectPage("voice")');
  await waitFor(webContents, 'Boolean(document.querySelector(\'[aria-label="语音会话模式"]\')) && document.querySelector(".settings-content-scroll").scrollTop === 0');
  const returned = await measure();
  window.setContentSize(760, 720);
  await waitFor(webContents, 'window.innerWidth === 760');
  const narrow = await measure();
  await capture('narrow');
  const chrome = await run(`(() => {
    const dragRegion = document.querySelector('.settings-window-drag-region');
    const dragStyle = dragRegion && getComputedStyle(dragRegion);
    const bounds = dragRegion.getBoundingClientRect();
    return {
      backLeft: document.querySelector('.settings-back-button').getBoundingClientRect().left,
      hasDragRegion: Boolean(dragRegion),
      dragRegionMode: dragStyle?.webkitAppRegion ?? null,
      dragRegionHeight: dragStyle?.height ?? null,
      dragRegionEdges: [bounds.top, bounds.left, window.innerWidth - bounds.right],
    };
  })()`);
  const extensionHeaders = [];
  for (const id of ['skills', 'plugins', 'mcp']) {
    await run(`window.__settingsScreenTest.selectPage(${JSON.stringify(id)})`);
    await waitFor(webContents, 'Boolean(document.querySelector(".extension-hub-main"))');
    const header = await run(`(() => {
      const rect = document.querySelector('.settings-page-header').getBoundingClientRect();
      const controls = [...document.querySelectorAll('.settings-back-button, .settings-page-header button')].map(button => {
        const bounds = button.getBoundingClientRect();
        const target = document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
        return { hit: button.contains(target), mode: getComputedStyle(button).webkitAppRegion };
      });
      const searchTop = document.querySelector('.extension-search-field').getBoundingClientRect().top;
      return {
        top: rect.top, controls, toolbarGap: searchTop - rect.bottom,
        hasIntro: Boolean(document.querySelector('.extension-hub-heading, [data-testid="layer-description"]')),
      };
    })()`);
    extensionHeaders.push({ id, ...header });
  }
  const measureTop = (selector) => run(`document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect().top`);
  await run('window.__settingsScreenTest.selectPage("computer-use")');
  await waitFor(webContents, 'Boolean(document.querySelector(".computer-use-page-heading"))');
  const computerTop = await measureTop('.computer-use-page-heading');
  await run('document.querySelector(".computer-use-manage").click()');
  await waitFor(webContents, 'Boolean(document.querySelector(".computer-browser-breadcrumb"))');
  const browserTop = await measureTop('.computer-browser-breadcrumb');
  return { ...chrome, extensionHeaders, computerTop, browserTop, layout: { top, bottom, switched, returned, narrow } };
}

async function runLayerReseedScenario(webContents) {
  // Task 18 fix round 1, Critical: `ToolsAgent`'s `enabledTools`/`outputStyle`
  // text fields and `Plugins`' per-plugin `pluginConfigs` textarea are both
  // SEEDED from the editing layer's value via `useState`'s one-time
  // initializer, and `SettingsScreen.tsx` mounts a page with no `key` — so
  // switching layers used to leave stale text sitting in the field while the
  // card claimed to be editing a different layer. This reproduces that
  // exact sequence against the real rendered page (not just the pure
  // `*FromLayer` reader functions, which were already correct in isolation)
  // and asserts the field re-seeds.
  await webContents.executeJavaScript('window.__settingsScreenTest.setHasProject(true)');
  await webContents.executeJavaScript(
    "window.__settingsScreenTest.setLayeredSnapshot({ user: { enabledTools: ['Bash'] }, project: {} })",
  );
  await webContents.executeJavaScript('window.__settingsScreenTest.selectPage("tools-agent")');
  // The pending-message controls render before the lazy ToolsAgent editor.
  await waitFor(webContents, `Boolean(document.querySelector('.tools-settings [aria-label="enabledTools"]'))`);
  await webContents.executeJavaScript('document.querySelector(\'.pending-settings input[value="next"]\').click()');
  const toolsInitial = await webContents.executeJavaScript('window.__settingsScreenTest.getFieldValue(\'[aria-label="enabledTools"]\')');
  // Dirty the field with text that belongs to NEITHER layer, so a stale
  // read-back cannot be confused with either layer's real value.
  await webContents.executeJavaScript('window.__settingsScreenTest.setFieldValue(\'[aria-label="enabledTools"]\', "Dirty,Value")');
  const toolsDirty = await webContents.executeJavaScript('window.__settingsScreenTest.getFieldValue(\'[aria-label="enabledTools"]\')');
  await webContents.executeJavaScript('window.__settingsScreenTest.clickLayerTab("project")');
  await waitFor(webContents, `Boolean(document.querySelector('[data-layer="project"][aria-pressed="true"]')
    && document.querySelector('.tools-settings [aria-label="enabledTools"]'))`);
  const toolsAfterSwitch = await webContents.executeJavaScript('window.__settingsScreenTest.getFieldValue(\'[aria-label="enabledTools"]\')');
  await waitFor(webContents, 'document.querySelector(\'.pending-settings input:checked\')?.value === "next"');

  // Same reproduction for `Plugins.tsx`'s `PluginConfigRow`, keyed by
  // PLUGIN id rather than by layer — the identical bug via a different
  // seam (React reuses the row's component instance across the layer
  // switch because the `id` key matches in both layers). Explicitly reset
  // to the `user` tab first — the tools-agent half above left the shell's
  // (page-independent) `editingLayer` state on `project`.
  await webContents.executeJavaScript('window.__settingsScreenTest.clickLayerTab("user")');
  await webContents.executeJavaScript(
    'window.__settingsScreenTest.setLayeredSnapshot({ user: { pluginConfigs: { "a@b": { from: "user" } } }, project: { pluginConfigs: { "a@b": { from: "project" } } } })',
  );
  await webContents.executeJavaScript('window.__settingsScreenTest.setSettingsFiles([{layer:"project",path:"/test/project/.lingxi/settings.json"}])');
  await webContents.executeJavaScript('window.__settingsScreenTest.selectPage("plugins")');
  await webContents.executeJavaScript(`document.querySelector('[data-catalog-tab="personal"]').click()`);
  await webContents.executeJavaScript(`(() => {
    const row = document.querySelector('.configuration-entry .extension-hub-row-open');
    if (!row) throw new Error('missing installed plugin configuration row');
    row.click();
  })()`);
  await waitFor(webContents, 'Boolean(document.querySelector(".extension-plugin-page"))');
  await webContents.executeJavaScript(`document.querySelector('.extension-plugin-configuration summary').click()`);
  const configInitial = await webContents.executeJavaScript('window.__settingsScreenTest.getFieldValue(\'[aria-label="a@b 配置"]\')');
  await webContents.executeJavaScript('window.__settingsScreenTest.setFieldValue(\'[aria-label="a@b 配置"]\', "not even json")');
  const configDirty = await webContents.executeJavaScript('window.__settingsScreenTest.getFieldValue(\'[aria-label="a@b 配置"]\')');
  await webContents.executeJavaScript(`document.querySelector('.extension-breadcrumb button').click()`);
  await waitFor(webContents, 'Boolean(document.querySelector("[data-project-path]"))');
  await webContents.executeJavaScript(`document.querySelector('[data-project-path="/test/project"]').click()`);
  await waitFor(webContents, `document.querySelector('[data-project-path="/test/project"]')?.getAttribute('aria-pressed') === 'true'`);
  await webContents.executeJavaScript(`document.querySelector('.configuration-entry .extension-hub-row-open').click()`);
  await webContents.executeJavaScript(`document.querySelector('.extension-plugin-configuration summary').click()`);
  await waitFor(webContents, 'Boolean(document.querySelector(\'[aria-label="a@b 配置"]\'))');
  const configAfterSwitch = await webContents.executeJavaScript('window.__settingsScreenTest.getFieldValue(\'[aria-label="a@b 配置"]\')');

  return {
    toolsInitial, toolsDirty, toolsAfterSwitch, configInitial, configDirty, configAfterSwitch,
  };
}

async function runPermissionRuleDispatchScenario(webContents) {
  // Task 18 fix round 1, Important: `capturePermissionEdit` existed only
  // for the pure-function test to call — `Permissions.tsx`'s handlers built
  // their `update_permission_rules` call inline, so a regression that
  // routed a rule edit through `updateEngineSettings` instead would have
  // left that test green. This drives the REAL "add an allow rule" button
  // and asserts the mock `bridge.updatePermissionRules` received exactly
  // what `capturePermissionEdit` would have produced — proving the pin is
  // load-bearing, not merely self-referential.
  await webContents.executeJavaScript('window.__settingsScreenTest.selectPage("permissions")');
  await webContents.executeJavaScript(
    'window.__settingsScreenTest.setFieldValue(\'[aria-label="新增允许 (allow)规则"]\', "Bash(ls:*)")',
  );
  await webContents.executeJavaScript(
    'document.querySelector(\'[aria-label="新增允许 (allow)规则"]\').nextElementSibling.click()',
  );
  const state = await webContents.executeJavaScript('window.__settingsScreenTest.state()');
  return { lastPermissionRuleCall: state.lastPermissionRuleCall };
}

async function runRemountOnLayerSwitchScenario(webContents) {
  // Task 18 fix round 2: pins the STRUCTURAL fix itself
  // (`key={editingLayer}` on the page component in `SettingsScreen.tsx`)
  // rather than any one page's local-state symptom. Three different local-
  // state mechanisms (a `useState` seeded once, a `useRef` that survived a
  // switch, and whatever the next page invents) have now reproduced the
  // same cross-layer-fork defect; the fix that makes the CLASS
  // unrepresentable is remounting the page on a layer change, and this is
  // the test that fails if that `key` is ever removed, independent of
  // whether any individual page also happens to carry its own
  // `useEffect([editingLayer])` belt-and-suspenders fix.
  //
  // Detects a remount via DOM NODE IDENTITY (an expando property stashed
  // directly on the element), not via focus: clicking the layer-switcher
  // tab to CAUSE the switch would itself move `document.activeElement` to
  // the tab button regardless of whether the page remounted, so a
  // focus-based check cannot tell the two apart.
  await webContents.executeJavaScript('window.__settingsScreenTest.setHasProject(true)');
  await webContents.executeJavaScript('window.__settingsScreenTest.selectPage("tools-agent")');
  // The pending-message controls render before the lazy ToolsAgent editor.
  await waitFor(webContents, `Boolean(document.querySelector('.tools-settings [aria-label="enabledTools"]'))`);
  await webContents.executeJavaScript(
    'window.__settingsScreenTest.markElement(\'[aria-label="enabledTools"]\', "sentinel-before-switch")',
  );
  const markerBeforeSwitch = await webContents.executeJavaScript(
    'window.__settingsScreenTest.readElementMarker(\'[aria-label="enabledTools"]\')',
  );
  await webContents.executeJavaScript('window.__settingsScreenTest.clickLayerTab("project")');
  await waitFor(webContents, `Boolean(document.querySelector('[data-layer="project"][aria-pressed="true"]')
    && document.querySelector('.tools-settings [aria-label="enabledTools"]'))`);
  const markerAfterSwitch = await webContents.executeJavaScript(
    'window.__settingsScreenTest.readElementMarker(\'[aria-label="enabledTools"]\')',
  );

  // Negative control, in the SAME scenario run: an ordinary re-render that
  // changes PROPS but NEITHER the page NOR `editingLayer` (a fresh settings
  // snapshot arriving while the user stays put) must NOT be mistaken for a
  // remount by this same detection mechanism — otherwise this test would
  // trivially pass for the wrong reason (a marker that never survives ANY
  // re-render, remount or not). Deliberately NOT "navigate away and back":
  // `body`'s `<Component>` element has a DIFFERENT `Component` value
  // (`ToolsAgent` vs `Diagnostics`) at the same JSX position when the PAGE
  // changes, which React treats as a type change and unmounts regardless
  // of `key` — that would remount for a reason that has nothing to do with
  // the fix under test here, producing a false "remounted" result for the
  // wrong reason.
  await webContents.executeJavaScript(
    'window.__settingsScreenTest.markElement(\'[aria-label="enabledTools"]\', "sentinel-no-layer-change")',
  );
  await webContents.executeJavaScript(
    'window.__settingsScreenTest.setLayeredSnapshot({ project: { enabledTools: ["Read"] } })',
  );
  const markerAfterUnrelatedRerender = await webContents.executeJavaScript(
    'window.__settingsScreenTest.readElementMarker(\'[aria-label="enabledTools"]\')',
  );

  return { markerBeforeSwitch, markerAfterSwitch, markerAfterUnrelatedRerender };
}

async function runBackClickScenario(webContents) {
  // Model the sidebar brand's drag region, which remains beneath settings.
  const regions = await webContents.executeJavaScript(`(() => {
    const drag = document.createElement('div');
    drag.className = 'drag-region';
    Object.assign(drag.style, { position: 'absolute', top: '38px', left: '0', width: '240px', height: '48px' });
    document.body.prepend(drag);
    const panel = document.querySelector('[role="dialog"]');
    const button = document.querySelector('[aria-label="返回应用"]');
    const rect = button.getBoundingClientRect();
    return {
      panelRegion: getComputedStyle(panel).getPropertyValue('-webkit-app-region'),
      backgroundRegion: getComputedStyle(drag).getPropertyValue('-webkit-app-region'),
      x: Math.round(rect.x + rect.width / 2),
      y: Math.round(rect.y + rect.height / 2),
    };
  })()`);
  // Input injection alone bypasses OS non-client hit testing; the region
  // assertion in the test also guards the native Electron drag exclusion.
  webContents.sendInputEvent({ type: 'mouseDown', x: regions.x, y: regions.y, button: 'left', clickCount: 1 });
  webContents.sendInputEvent({ type: 'mouseUp', x: regions.x, y: regions.y, button: 'left', clickCount: 1 });
  await delay(50);
  return { ...regions, afterClose: await webContents.executeJavaScript('window.__settingsScreenTest.state()') };
}

async function runFocusTrapScenario(webContents) {
  // Start from a controlled mount: close the default-open dialog, focus the
  // element that will stand in for "whatever opened Settings", then reopen.
  await webContents.executeJavaScript('window.__settingsScreenTest.closeSettings()');
  await webContents.executeJavaScript('window.__settingsScreenTest.focusOpener()');
  await webContents.executeJavaScript('window.__settingsScreenTest.openSettings()');
  await waitFor(webContents, 'window.__settingsScreenTest.state().dialogPresent');
  const onMount = await webContents.executeJavaScript('window.__settingsScreenTest.state()');

  // Back is now first in the left panel; Tab moves to search.
  webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' });
  await delay(50);
  const afterForwardTab = await webContents.executeJavaScript('window.__settingsScreenTest.state()');

  // Shift+Tab from search returns to Back.
  webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab', modifiers: ['shift'] });
  await delay(50);
  const afterBackwardTab = await webContents.executeJavaScript('window.__settingsScreenTest.state()');

  // Closing restores focus to whatever had it before the dialog mounted —
  // the opener here, standing in for the gear icon / model picker button in
  // the real app.
  await webContents.executeJavaScript(`document.querySelector('[aria-label="返回应用"]').click()`);
  await delay(50);
  const afterClose = await webContents.executeJavaScript('window.__settingsScreenTest.state()');
  return { onMount, afterForwardTab, afterBackwardTab, afterClose };
}

async function runVisualAdminScenario(window, webContents) {
  await webContents.executeJavaScript('window.__settingsScreenTest.setHasProject(true)');
  await webContents.executeJavaScript(`window.__settingsScreenTest.setLayeredSnapshot({
    user: {
      enabledPlugins: { "secure@acme": true },
      pluginConfigs: { "secure@acme": { options: { REGION: "us-west" }, mcpServers: {} } },
      extraKnownMarketplaces: { acme: { source: "acme/plugins" } },
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "./scripts/check.sh", timeout: 30, statusMessage: "Checking command" }] }],
        Stop: [{ hooks: [{ type: "prompt", prompt: "Review the final response", model: "haiku" }] }]
      }
    },
    project: {},
    local: {}
  })`);
  await delay(100);
  const pages = ['skills', 'mcp', 'plugins', 'hooks'];
  const layout = {};
  const screenshots = {};
  const screenshotDir = process.env.LINGXI_SETTINGS_SCREENSHOT_DIR;
  if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });
  const theme = process.env.LINGXI_SETTINGS_SCREEN_THEME === 'dark' ? 'dark' : 'light';
  for (const page of pages) {
    await webContents.executeJavaScript(`window.__settingsScreenTest.selectPage(${JSON.stringify(page)})`);
    await delay(100);
    if (page === 'mcp') {
      await webContents.executeJavaScript(`document.querySelector('[data-catalog-tab="personal"]').click()`);
      await webContents.executeJavaScript(`(() => {
        const row = document.querySelector('.configuration-entry .extension-hub-row-open');
        if (!row) throw new Error('missing MCP configuration row');
        row.click();
      })()`);
      await delay(50);
    }
    if (page === 'plugins') {
      await webContents.executeJavaScript(`document.querySelector('[data-catalog-tab="personal"]').click()`);
      await webContents.executeJavaScript(`(() => {
        const row = document.querySelector('.configuration-entry .extension-hub-row-open');
        if (!row) throw new Error('missing installed plugin configuration row');
        row.click();
      })()`);
      await waitFor(webContents, 'Boolean(document.querySelector("[aria-label=\\\"REGION option\\\"]"))');
    }
    if (page === 'hooks') {
      for (const label of ['PreToolUse', '分组 1', '处理器 1']) {
        await webContents.executeJavaScript(`(() => {
          const button = [...document.querySelectorAll('button')].find((candidate) => candidate.textContent?.includes(${JSON.stringify(label)}));
          button?.click();
        })()`);
        await delay(50);
      }
    }
    layout[page] = await webContents.executeJavaScript(`(() => {
      const dialog = document.querySelector('.extension-detail-dialog')
        ?? document.querySelector('.configuration-detail')
        ?? document.querySelector('[role="dialog"]');
      const state = window.__settingsScreenTest.state();
      return {
        ...state,
        horizontalOverflow: dialog ? dialog.scrollWidth > dialog.clientWidth + 1 : true,
        structuredHookEditor: Boolean(document.querySelector('[aria-label="执行类型"]')),
        advancedHookJson: Boolean(document.querySelector('[aria-label="当前层 hooks JSON"]')),
        structuredMcpEditor: Boolean(document.querySelector('[aria-label="MCP 传输类型"]')),
        manifestPluginEditor: Boolean(document.querySelector('[aria-label="REGION option"]')),
      };
    })()`);
    if (screenshotDir) {
      const path = join(screenshotDir, `${theme}-${page}.png`);
      writeFileSync(path, (await window.capturePage()).toPNG());
      screenshots[page] = path;
    }
  }
  return { pages, layout, screenshots };
}

async function runCustomProvidersScenario(window, webContents) {
  const run = (code) => webContents.executeJavaScript(code);
  const click = async (label) => {
    await run(`(() => { const b = [...document.querySelectorAll('button')].find(e => e.textContent.trim() === ${JSON.stringify(label)}); if (!b) throw new Error('missing button: ' + ${JSON.stringify(label)} + '\\n' + document.body.innerText); b.click(); })()`);
    await delay(35);
  };
  const fill = async (label, value) => {
    await run(`window.__settingsScreenTest.setFieldValue(${JSON.stringify(`[aria-label="${label}"]`)}, ${JSON.stringify(value)})`);
    await delay(35);
  };
  const capture = async (name) => {
    const folder = process.env.LINGXI_SETTINGS_SCREENSHOT_DIR;
    if (!folder) return;
    mkdirSync(folder, { recursive: true });
    const theme = process.env.LINGXI_SETTINGS_SCREEN_THEME === 'dark' ? 'dark' : 'light';
    writeFileSync(join(folder, `${theme}-custom-${name}.png`), (await window.capturePage()).toPNG());
  };
  await run('window.__settingsScreenTest.setHasProject(true)');
  await run('window.__settingsScreenTest.setProviderSettings({ providers: {}, routing: {} })');
  await run('window.__settingsScreenTest.selectPage("custom-providers")');
  await delay(70);
  await capture('empty');
  await click('＋ 新增 Provider');
  await fill('Profile 名称', 'customlab');
  await fill('baseUrl', 'https://example.com/v1');
  await fill('API 密钥', 'test-only-secret-1234');
  await fill('模型 ID 1', 'model-a');
  await capture('editor');
  await run('window.__settingsScreenTest.holdSettingsWrite()');
  await click('保存 Provider');
  const locked = await run('({ editorDisabled: document.querySelector("fieldset")?.disabled, noLayerSwitcher: !document.querySelector(\'[data-testid="layer-switcher"]\') })');
  await run('window.__settingsScreenTest.releaseSettingsWrite()');
  await waitFor(webContents, 'window.__settingsScreenTest.state().credentialWrites.length === 1');
  const saved = await run('window.__settingsScreenTest.state()');

  // Edit an existing entry with fields the simple editor does not expose.
  await run(`window.__settingsScreenTest.setProviderSettings({ providers: { customlab: {
    type: 'openai', baseUrl: 'https://example.com/v1', supportsWebsockets: false,
    models: [{ id: 'model-a', aliases: ['fast'], capabilities: { reasoning: true }, metadata: { display_name: 'Model A' } }, { id: 'remove-me' }],
    pricing: { 'model-a': { inputPerMtok: 1, outputPerMtok: 2 }, 'remove-me': { inputPerMtok: 3, outputPerMtok: 4 } }
  } }, routing: {} })`);
  await delay(50);
  await click('编辑');
  const fixedId = await run('document.querySelector(\'[aria-label="Profile 名称"]\').readOnly');
  await fill('baseUrl', 'https://changed.example/v1');
  await fill('模型 ID 1', 'model-renamed');
  await run('document.querySelector(\'[aria-label="移除模型 2"]\').click()');
  await delay(35);
  await click('保存 Provider');
  await waitFor(webContents, 'window.__settingsScreenTest.state().lastProviderSettingsPatch?.providers?.customlab?.baseUrl === "https://changed.example/v1"');
  const edited = await run('window.__settingsScreenTest.state()');
  await delay(50);
  await capture('list');

  await click('导入 JSON');
  await fill('JSON 配置', '{"apiKey":"test-only-secret-1234",broken');
  await click('解析并预览');
  const invalidText = await run('document.querySelector(\'[role="alert"]\')?.textContent');
  await capture('invalid-json');
  const importedJson = JSON.stringify({ provider: {
    customlab: { npm: '@ai-sdk/openai-compatible', options: { baseURL: 'https://conflict.example', apiKey: '{env:EXISTING_KEY}' }, models: { replacement: {} } },
    imported: { npm: '@ai-sdk/anthropic', options: { baseURL: 'https://api.example.com', apiKey: 'test-only-import-secret' }, models: { claude: {} } },
  } });
  await run(`(() => { const files = new DataTransfer(); files.items.add(new File([${JSON.stringify(importedJson)}], 'providers.json', {type:'application/json'})); const input = document.querySelector('input[type=file]'); input.files = files.files; input.dispatchEvent(new Event('change', {bubbles:true})); })()`);
  await waitFor(webContents, 'document.querySelector(\'[aria-label="JSON 配置"]\')?.value.includes("test-only-import-secret")');
  await click('解析并预览');
  const conflictSkipped = await run('document.querySelector(\'input[type="checkbox"]\').checked === false');
  await capture('import-preview');
  await run('window.__settingsScreenTest.failNextCredential()');
  await click('确认导入 1 个 Provider');
  await waitFor(webContents, 'document.body.textContent.includes("配置已保存，凭据保存失败")');
  const partial = await run('window.__settingsScreenTest.state()');
  await capture('credential-retry');
  await click('重试保存凭据');
  await waitFor(webContents, 'window.__settingsScreenTest.state().credentialWrites.includes("imported")');
  const retried = await run('window.__settingsScreenTest.state()');

  await click('导入 JSON');
  await fill('JSON 配置', '{"provider":{}}');
  await run('window.__settingsScreenTest.setActiveSession("session-b")');
  await delay(50);
  const clearedOnSwitch = await run('!document.querySelector(\'[aria-label="JSON 配置"]\')');
  await click('编辑');
  window.setContentSize(760, 720);
  await delay(70);
  const overflow = await run('(() => { const d = document.querySelector(\'[role="dialog"]\'); return d.scrollWidth > d.clientWidth + 1; })()');
  await capture('narrow');
  await run('document.querySelector(\'[aria-label="maxAttempts"]\').closest("details").open = true');
  await fill('maxAttempts', '1.5');
  const routingSection = `document.querySelector('[aria-label="maxAttempts"]').closest('details')`;
  await run(`[...${routingSection}.querySelectorAll('button')].find(button => button.textContent.trim() === '保存').click()`);
  await waitFor(webContents, `Boolean(${routingSection}.querySelector('[role="alert"]')?.textContent)`);
  const retryError = await run(`${routingSection}.querySelector('[role="alert"]').textContent`);
  await run(`[...document.querySelector('[aria-label="Profile 名称"]').closest('fieldset').querySelectorAll('button')].find(button => button.textContent.trim() === '取消').click()`);
  await run('window.__settingsScreenTest.setProviderSettings({ providers:{ broken:null }, routing:{} })');
  await delay(35);
  const malformedRowSurvives = await run('document.body.textContent.includes("broken") && Boolean(document.querySelector(\'[role="dialog"]\'))');
  await click('导入 JSON');
  await fill('JSON 配置', JSON.stringify({ providers: { dual: { type: 'openai', baseUrl: 'https://example.com', apiKeyEnv: 'FALLBACK_KEY', apiKey: 'test-only-explicit-key', models: [{ id: 'm' }] } } }));
  await click('解析并预览');
  const dualAuth = await run('({ keyPresent:Boolean(document.querySelector(\'[aria-label="API 密钥"]\')) })');
  await click('← 返回 Provider 列表');
  await click('导入 JSON');
  await fill('JSON 配置', JSON.stringify({ providers: { priced: {
    type: 'openai', baseUrl: 'https://example.com', apiKeyEnv: 'PRICED_KEY',
    models: [{ id: 'old' }, { id: 'other' }],
    pricing: { old: { inputPerMtok: 1, outputPerMtok: 2 }, other: { inputPerMtok: 3, outputPerMtok: 4 } },
  } } }));
  await click('解析并预览');
  await fill('模型 ID 1', 'other');
  const pricingTargetProtected = await run('document.querySelector(\'[aria-label="移除模型 2"]\').disabled && !document.querySelector(\'[aria-label="移除模型 1"]\').disabled');
  await run('document.querySelector(\'input[type="checkbox"]\').click()');
  await delay(35);
  await run('document.querySelector(\'input[type="checkbox"]\').click()');
  await delay(35);
  await fill('模型 ID 1', 'final-model');
  await click('确认导入 1 个 Provider');
  await waitFor(webContents, 'window.__settingsScreenTest.state().lastProviderSettingsPatch?.providers?.priced');
  const toggledPricing = await run('window.__settingsScreenTest.state().lastProviderSettingsPatch.providers.priced.pricing');
  return { pricingTargetProtected, toggledPricing, malformedRowSurvives, dualAuth, retryError, locked, saved, fixedId, edited, invalidText, conflictSkipped, partial, retried, clearedOnSwitch, overflow };
}

async function runProviderSessionIsolation(webContents) {
  const run = (code) => webContents.executeJavaScript(code);
  const click = async (label) => {
    await run(`(() => { const b = [...document.querySelectorAll('button')].find(e => e.textContent.trim() === ${JSON.stringify(label)}); if (!b) throw new Error('missing button'); b.click(); })()`);
    await delay(35);
  };
  const fill = async (label, value) => {
    await run(`window.__settingsScreenTest.setFieldValue(${JSON.stringify(`[aria-label="${label}"]`)}, ${JSON.stringify(value)})`);
    await delay(35);
  };
  await run('window.__settingsScreenTest.setProviderSettings({providers:{},routing:{}})');
  await run('window.__settingsScreenTest.selectPage("custom-providers")');
  await click('＋ 新增 Provider');
  await fill('Profile 名称', 'old-project-draft');
  await run('window.__settingsScreenTest.setActiveSession("session-b")');
  await delay(50);
  const draftCleared = await run('!document.querySelector(\'[aria-label="Profile 名称"]\')');
  if (!draftCleared) return { draftCleared };
  await click('＋ 新增 Provider');
  await fill('Profile 名称', 'pending-key');
  await fill('baseUrl', 'https://example.com');
  await fill('API 密钥', 'test-only-key');
  await fill('模型 ID 1', 'model');
  await run('window.__settingsScreenTest.holdSettingsWrite()');
  await click('保存 Provider');
  await run('window.__settingsScreenTest.setActiveSession("session-c")');
  await delay(50);
  await run('window.__settingsScreenTest.releaseSettingsWrite()');
  await delay(80);
  return { draftCleared, state: await run('window.__settingsScreenTest.state()') };
}

async function runConfigurationNavigation(window, webContents) {
  const run = (code) => webContents.executeJavaScript(code);
  const click = async (selector) => {
    await run(`(() => { const element = document.querySelector(${JSON.stringify(selector)}); if (!element) throw new Error('missing selector: ' + ${JSON.stringify(selector)}); element.click(); })()`);
    await delay(60);
  };
  const button = async (label) => {
    await run(`(() => { const element = Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === ${JSON.stringify(label)}); if (!element) throw new Error('missing button: ' + ${JSON.stringify(label)} + '; visible text: ' + document.body.innerText); element.click(); })()`);
    await delay(60);
  };
  const capture = async (name) => {
    const dir = process.env.LINGXI_SETTINGS_SCREENSHOT_DIR;
    if (!dir) return;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${process.env.LINGXI_SETTINGS_SCREEN_THEME || 'light'}-${name}.png`), (await window.capturePage()).toPNG());
  };
  await run('window.__settingsScreenTest.setLayeredSnapshot({user:{},project:{},local:{}})');
  const results = {};
  for (const page of ['skills', 'mcp']) {
    await run(`window.__settingsScreenTest.selectPage(${JSON.stringify(page)})`);
    await delay(80);
    await click('[data-catalog-tab="personal"]');
    const initialList = page === 'skills'
      ? await run(`Boolean(document.querySelector('.extension-hub-page')) && !document.querySelector('.extension-detail-dialog')`)
      : await run(`Boolean(document.querySelector('.configuration-list')) && !document.querySelector('.configuration-detail')`);
    const searchLabel = page === 'skills' ? '搜索 Skills' : '搜索 MCP 服务器';
    const query = page === 'skills' ? 'release-notes' : 'context7';
    await run(`window.__settingsScreenTest.setFieldValue(${JSON.stringify(`[aria-label="${searchLabel}"]`)}, ${JSON.stringify(query)})`);
    await delay(40);
    await capture(`${page}-list`);
    await click(page === 'skills' ? '.extension-hub-row-open' : '.configuration-entry .extension-hub-row-open');
    const detailOnly = page === 'skills'
      ? await run(`Boolean(document.querySelector('.extension-detail-dialog'))`)
      : await run(`Boolean(document.querySelector('.configuration-detail')) && !document.querySelector('.configuration-list')`);
    await capture(`${page}-detail`);
    await click(page === 'skills' ? '[aria-label="关闭详情"]' : '.configuration-back');
    const searchRetained = await run(`document.querySelector(${JSON.stringify(`[aria-label="${searchLabel}"]`)}).value === ${JSON.stringify(query)}`);
    await click('.extension-hub-toolbar-actions .extension-hub-primary');
    await capture(`${page}-create`);
    const nameLabel = page === 'skills' ? '称呼' : 'MCP 服务器名称';
    const createOpened = page === 'skills'
      ? await run(`Boolean(document.querySelector(${JSON.stringify(`[aria-label="${nameLabel}"]`)})) && Boolean(document.querySelector('.extension-detail-dialog'))`)
      : await run(`Boolean(document.querySelector(${JSON.stringify(`[aria-label="${nameLabel}"]`)})) && !document.querySelector('.configuration-list')`);
    await run(`window.__settingsScreenTest.setFieldValue(${JSON.stringify(`[aria-label="${nameLabel}"]`)}, 'draft-test')`);
    await delay(40);
    await click(page === 'skills' ? '[aria-label="关闭详情"]' : '.configuration-back');
    const guarded = page === 'skills'
      ? await run(`Boolean(document.querySelector('.extension-detail-dialog')) && document.body.textContent.includes('丢弃并切换')`)
      : await run(`Boolean(document.querySelector('.configuration-detail')) && document.body.textContent.includes('丢弃并切换')`);
    await button('继续编辑');
    const draftRetained = await run(`document.querySelector(${JSON.stringify(`[aria-label="${nameLabel}"]`)}).value === 'draft-test'`);
    await click(page === 'skills' ? '[aria-label="关闭详情"]' : '.configuration-back');
    await button('丢弃并切换');
    const returned = page === 'skills'
      ? await run(`Boolean(document.querySelector('.extension-hub-page')) && !document.querySelector('.extension-detail-dialog')`)
      : await run(`Boolean(document.querySelector('.configuration-list')) && !document.querySelector('.configuration-detail')`);
    results[page] = { initialList, detailOnly, searchRetained, createOpened, guarded, draftRetained, returned };
  }
  await run('window.__settingsScreenTest.selectPage("hooks")');
  await delay(80);
  const hooksList = await run(`Boolean(document.querySelector('.configuration-list')) && !document.querySelector('.hooks-editor')`);
  await capture('hooks-list');
  await button('添加');
  const hooksDetail = await run(`Boolean(document.querySelector('[aria-label="命令"]')) && !document.querySelector('.configuration-list')`);
  await run(`window.__settingsScreenTest.setFieldValue('[aria-label="命令"]', 'echo hook-test')`);
  await delay(50);
  await capture('hooks-create');
  await click('.configuration-back');
  await click('.configuration-entry');
  const hooksGuarded = await run(`document.body.textContent.includes('丢弃并切换')`);
  await button('继续编辑');
  const hooksDraftRetained = await run(`document.querySelector('[aria-label="命令"]').value === 'echo hook-test'`);
  results.hooks = { initialList: hooksList, detailOnly: hooksDetail, guarded: hooksGuarded, draftRetained: hooksDraftRetained };
  return results;
}

async function runCustomizeScenario(window, webContents) {
  window.setContentSize(1512, 982);
  const run = (code) => webContents.executeJavaScript(code);
  const click = async (selector) => {
    await run(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error('missing ' + ${JSON.stringify(selector)}); el.click(); })()`);
    await delay(40);
  };
  const button = async (text) => {
    const target = `[...document.querySelectorAll('button')].find(el => el.textContent.trim() === ${JSON.stringify(text)})`;
    await waitFor(webContents, `Boolean(${target})`);
    await run(`${target}.click()`);
    await delay(40);
  };
  const capture = async (name) => {
    const dir = process.env.LINGXI_SETTINGS_SCREENSHOT_DIR;
    if (!dir) return;
    window.showInactive();
    await delay(120);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${new URL(url).searchParams.get('theme') || 'light'}-customize-${name}.png`), (await window.capturePage()).toPNG());
  };
  const measureShell = (page) => run(`(() => {
    const dialog = document.querySelector('[role="dialog"][aria-label="设置"]');
    const scroll = document.querySelector('.settings-content-scroll');
    const inner = document.querySelector('.settings-content-inner');
    const navScroll = document.querySelector('.settings-nav-scroll');
    const title = document.querySelector('.settings-page-title');
    if (!scroll || !inner || !navScroll || !title) throw new Error('missing shared settings shell on ' + ${JSON.stringify(page)});
    const sidebar = navScroll.parentElement;
    const navLink = dialog.querySelector('[data-nav-page="' + ${JSON.stringify(page)} + '"]');
    const bounds = dialog.getBoundingClientRect();
    const viewport = scroll.getBoundingClientRect();
    const side = sidebar.getBoundingClientRect();
    const contentStyle = getComputedStyle(inner);
    const titleStyle = getComputedStyle(title);
    const pixels = (value) => Math.round(value * 100) / 100;
    const visible = (element) => Boolean(element && element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden');
    const layerSwitcher = dialog.querySelector('[data-testid="layer-switcher"]');
    return {
      page: ${JSON.stringify(page)},
      geometry: {
        sidebarWidth: pixels(side.width),
        viewportInsets: { top: pixels(viewport.top - bounds.top), right: pixels(bounds.right - viewport.right), bottom: pixels(bounds.bottom - viewport.bottom) },
        contentPadding: [contentStyle.paddingLeft, contentStyle.paddingRight, contentStyle.paddingBottom],
        titleTypography: [titleStyle.fontSize, titleStyle.fontWeight, titleStyle.letterSpacing, titleStyle.lineHeight],
        navPages: [...navScroll.querySelectorAll('[data-nav-page]')].map((element) => element.dataset.navPage),
      },
      title: title.textContent.trim(),
      navigationLabel: navLink?.textContent.trim(),
      selectedNavigation: navLink?.getAttribute('aria-current'),
      settingsSearchVisible: visible(dialog.querySelector('[aria-label="搜索设置"]')),
      backButtonCount: dialog.querySelectorAll('[aria-label="返回应用"]').length,
      contentScrollCount: dialog.querySelectorAll('.settings-content-scroll').length,
      legacyChromeCount: dialog.querySelectorAll('.extension-customize-window, .extension-customize-rail, .extension-sidebar, .extension-window-navigation').length,
      duplicateHeadingCount: dialog.querySelectorAll('.extension-hub-header h1').length,
      nestedScrollCount: [...dialog.querySelectorAll('.extension-hub-main, .extension-hub-page')].filter((element) => ['auto', 'scroll'].includes(getComputedStyle(element).overflowY)).length,
      layerControlCount: dialog.querySelectorAll('[data-testid="layer-switcher"]').length,
      layerControlsVisible: visible(layerSwitcher),
      horizontalOverflow: scroll.scrollWidth > scroll.clientWidth + 1,
    };
  })()`);
  await click('[data-nav-page="general"]');
  const baseline = await measureShell('general');
  await capture('general');
  const shell = {};
  const names = ['Accessibility', 'Agent Browser', 'Apple Design', 'Artifacts Builder', 'Code Review', 'Frontend Design', 'Release Notes', 'Project Review'];
  const descriptions = ['Audit and improve web accessibility following WCAG guidelines.', 'Browser automation for everyday tasks and testing.', 'Build clear interfaces with thoughtful motion and typography.', 'Create interactive artifacts for your workflow.', 'Review changes for correctness and maintainability.', 'Design distinctive, production-ready interfaces.', 'Turn commits into release notes for your users.', 'Review changes in the current project.'];
  const entries = names.map((name, index) => ({ id: `skill-${index}`, name, source: index === 7 ? 'project' : 'user', rootDir: '/test/skills', directory: `/test/skills/${index}`, writable: true, description: descriptions[index] }));
  const markdown = '---\ndescription: Audit and improve accessibility.\n---\nComprehensive accessibility guidelines for usable interfaces.\n\n### Principles\n\n| Principle | Description |\n| --- | --- |\n| Perceivable | Present information in ways users can perceive. |\n| Operable | Make all functionality available from a keyboard. |\n| Understandable | Use clear labels and predictable interactions. |\n| Robust | Support assistive technologies. |\n\n### Review checklist\n\n- Check keyboard navigation and visible focus.\n- Verify text contrast and meaningful labels.\n- Test reduced motion and zoom.\n\n### Conformance\n\n| Level | Requirement |\n| --- | --- |\n| A | Essential accessibility |\n| AA | Standard compliance |\n';
  const installed = [
    { id: 'secure@acme', name: 'Secure Tools', display_name: 'Secure Tools', version: '1.2.0', description: 'Project automation with secure configuration.' },
    { id: 'design@acme', name: 'Design', version: '1.0.0', description: 'Design tools for your workspace.' },
  ];
  const available = [
    { id: 'review@acme', name: 'Code Review', marketplace: 'Popular', description: 'Review pull requests and find actionable improvements.', version: '2.0.0' },
    { id: 'browser@acme', name: 'Browser Tools', marketplace: 'Popular', description: 'Navigate, test, and automate the web.' },
    { ...installed[0], marketplace: 'Popular', installed: true },
    { id: 'docs@acme', name: 'Documents', marketplace: 'Popular', description: 'Create and organize documents in your workspace.' },
    { id: 'notes@acme', name: 'Release Notes', marketplace: 'Popular', description: 'Turn your changes into clear release notes.' },
    { id: 'diagram@acme', name: 'Diagrams', marketplace: 'Popular', description: 'Explore ideas with visual diagrams.' },
    { ...installed[1], marketplace: 'New & Noteworthy', installed: true },
    { id: 'terminal@acme', name: 'Terminal Tools', marketplace: 'New & Noteworthy', description: 'Work with your local development tools.' },
  ];
  await run(`window.__settingsScreenTest.setExtensionCatalogs(${JSON.stringify({ skills: { entries, trash: [] }, document: { ...entries[0], revision: 'a'.repeat(64), markdown }, plugins: { installed, available, revisions: { user: 'a'.repeat(64), project: 'b'.repeat(64) } } })})`);
  await run('window.__settingsScreenTest.selectPage("plugins")');
  await waitFor(webContents, 'Boolean(document.querySelector(".extension-hub-list"))');
  await capture('plugins');
  shell.plugins = await measureShell('plugins');
  const publicCatalog = await run(`${JSON.stringify(available.map(({ name, marketplace }) => ({ name, marketplace })))}.every(entry => {
    const group = [...document.querySelectorAll('.extension-catalog-section')].find(section => section.querySelector('h2')?.textContent.includes(entry.marketplace));
    return [...(group?.querySelectorAll('.extension-hub-row-title') ?? [])].some(title => title.textContent.trim() === entry.name);
  })`);
  const twoColumns = await run('getComputedStyle(document.querySelector(".extension-hub-list")).gridTemplateColumns.split(" ").length === 2');
  await run(`(() => { const group = [...document.querySelectorAll('.extension-catalog-section')].find(section => section.querySelector('h2')?.textContent.includes('Popular')); const row = [...group.querySelectorAll('.extension-hub-row-open')].find(button => button.textContent.includes('Code Review')); if (!row) throw new Error('missing fixture Code Review plugin'); row.click(); })()`);
  await delay(40);
  const inlineDetail = await run('Boolean(document.querySelector(".extension-plugin-page")) && !document.querySelector(".extension-detail-dialog")');
  await capture('plugin-detail');
  await button('安装插件');
  const beforeConfirm = await run('window.__settingsScreenTest.state().extensionCalls');
  await button('确认执行');
  const afterConfirm = await run('window.__settingsScreenTest.state().extensionCalls');
  await click('.extension-breadcrumb button');
  await run('window.__settingsScreenTest.setHasProject(true)');
  await run('window.__settingsScreenTest.setSettingsFiles([{layer:"project",path:"/test/project/.lingxi/settings.json"}])');
  await click('[data-nav-page="skills"]');
  // Skills is lazy-loaded; the settings shell can switch before its catalog mounts.
  await waitFor(webContents, 'Boolean(document.querySelector(".extension-skills-installed .extension-see-more"))');
  await capture('skills');
  shell.skills = await measureShell('skills');
  const installedPreview = await run('document.querySelectorAll(".extension-skills-installed .extension-hub-row").length === 6');
  await click('.extension-skills-installed .extension-see-more');
  const expanded = await run('document.querySelectorAll(".extension-skills-installed .extension-hub-row").length === 7');
  await click('[data-project-path="/test/project"]');
  await waitFor(webContents, `document.querySelector('[data-project-path="/test/project"]')?.getAttribute('aria-pressed') === 'true'`);
  const sourceFilter = await run('document.querySelectorAll(".extension-skills-installed .extension-hub-row").length === 1 && document.querySelector(".extension-skills-installed").textContent.includes("Project Review")');
  await click('[data-catalog-tab="personal"]');
  await run('window.__settingsScreenTest.setFieldValue(\'[aria-label="搜索 Skills"]\', "contrast-missing")');
  await delay(40);
  const emptySearch = await run('document.querySelectorAll(".extension-hub-main .extension-hub-row").length === 0 && document.body.textContent.includes("没有匹配的 Skill")');
  await run('window.__settingsScreenTest.setFieldValue(\'[aria-label="搜索 Skills"]\', "")');
  await delay(40);
  await click('.extension-skills-installed .extension-hub-row');
  await capture('skill-detail');
  const renderedMarkdown = await run('Boolean(document.querySelector(".extension-skill-preview table")) && !document.querySelector(".extension-skill-preview").textContent.includes("description:") && !document.querySelector(".extension-skill-dialog textarea")');
  const modalCentered = await run('(() => {const rect=document.querySelector(".extension-skill-dialog").getBoundingClientRect();return Math.abs(rect.x + rect.width / 2 - innerWidth / 2) < 2;})()');
  await webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' });
  await webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' });
  await delay(50);
  const trappedFocus = await run('document.querySelector(".extension-skill-dialog").contains(document.activeElement)');
  await click('[aria-label="Skill 操作"]');
  await button('编辑 Skill');
  await run('window.__settingsScreenTest.setFieldValue(\'[aria-label="Accessibility 的 Markdown"]\', "# Edited instructions")');
  await delay(40);
  await click('[aria-label="关闭详情"]');
  const dirtyGuard = await run('Boolean(document.querySelector(".extension-skill-dialog")) && document.querySelector("dialog:modal")?.textContent.includes("丢弃并切换")');
  for (const type of ['keyDown', 'keyUp']) webContents.sendInputEvent({ type, keyCode: 'Escape' });
  await waitFor(webContents, '!document.querySelector("dialog:modal")');
  const retainedDraft = await run('document.querySelector(\'[aria-label="Accessibility 的 Markdown"]\').value === "# Edited instructions"');
  await click('[data-nav-page="general"]');
  const skillNavigationGuard = await run('document.querySelector("dialog:modal")?.textContent.includes("丢弃并切换") && Boolean(document.querySelector(".extension-skill-dialog")) && document.querySelector(".settings-page-title").textContent === "Skills"');
  await button('继续编辑');
  const skillNavigationRetainedDraft = await run('document.querySelector(\'[aria-label="Accessibility 的 Markdown"]\').value === "# Edited instructions"');
  await click('[aria-label="关闭详情"]');
  await button('丢弃并切换');
  await click('[data-nav-page="mcp"]');
  // The snapshot placeholder also exposes scope tabs. Wait for the MCP
  // list itself before selecting a scope on the newly mounted page.
  await waitFor(webContents, `document.querySelector('.settings-page-title')?.textContent === 'MCP 服务器'
    && Boolean(document.querySelector('.configuration-page .configuration-list'))
    && Boolean(document.querySelector('[data-catalog-tab="personal"]:enabled'))`);
  await click('[data-catalog-tab="personal"]');
  await waitFor(webContents, `Boolean(document.querySelector('[data-catalog-tab="personal"][aria-pressed="true"]'))
    && Boolean(document.querySelector('.configuration-list .configuration-entry'))`);
  await capture('tools');
  shell.mcp = await measureShell('mcp');
  const tools = await run('document.querySelector(".settings-page-title").textContent === "MCP 服务器" && Boolean(document.querySelector(".configuration-entry"))');
  await click('.extension-hub-toolbar-actions .extension-hub-primary');
  await run('window.__settingsScreenTest.setFieldValue(\'[aria-label="MCP 服务器名称"]\', "draft-mcp")');
  await delay(40);
  await click('[data-nav-page="plugins"]');
  const mcpNavigationGuard = await run('document.body.textContent.includes("丢弃并切换") && Boolean(document.querySelector(".configuration-detail")) && document.querySelector(".settings-page-title").textContent === "MCP 服务器"');
  await button('继续编辑');
  const mcpNavigationRetainedDraft = await run('document.querySelector(\'[aria-label="MCP 服务器名称"]\').value === "draft-mcp"');
  await click('[data-nav-page="general"]');
  const mcpNormalNavigationGuard = await run('document.body.textContent.includes("丢弃并切换") && document.querySelector(".settings-page-title").textContent === "MCP 服务器"');
  await button('丢弃并切换');
  const normalNavigation = await run('document.querySelector(".settings-page-title").textContent === "通用"');
  await click('[data-nav-page="plugins"]');
  await click('[data-catalog-tab="personal"]');
  await run('(() => { const row = [...document.querySelectorAll(".configuration-entry .extension-hub-row-open")].find(el => el.textContent.includes("Secure Tools")); if (!row) throw new Error("missing Personal catalog Secure Tools row"); row.click(); })()');
  await delay(60);
  const personalCatalogDetail = await run('document.querySelector(".extension-plugin-title-row h1")?.textContent === "Secure Tools"');
  await click('.extension-plugin-configuration summary');
  await run('window.__settingsScreenTest.setFieldValue(\'[aria-label="secure@acme 配置"]\', \'{"option":"draft"}\')');
  await delay(40);
  await click('[data-nav-page="general"]');
  const pluginNormalNavigationGuard = await run('document.body.textContent.includes("丢弃并切换") && Boolean(document.querySelector(".extension-plugin-page")) && document.querySelector(".settings-page-title").textContent === "插件与市场"');
  await button('继续编辑');
  const pluginNavigationRetainedDraft = await run('document.querySelector(\'[aria-label="secure@acme 配置"]\').value.includes("draft")');
  await click('[data-nav-page="skills"]');
  const pluginDraftGuard = await run('document.body.textContent.includes("丢弃并切换") && Boolean(document.querySelector(".extension-plugin-page"))');
  await button('丢弃并切换');
  window.setContentSize(760, 720);
  await delay(80);
  await capture('narrow');
  const narrow = await run('getComputedStyle(document.querySelector(".extension-hub-list")).gridTemplateColumns.split(" ").length === 1 && document.querySelector(".extension-hub-main").scrollWidth <= document.querySelector(".extension-hub-main").clientWidth + 1');
  shell.narrowSkills = await measureShell('skills');
  await click('[data-nav-page="plugins"]');
  await capture('narrow-plugins');
  shell.narrowPlugins = await measureShell('plugins');
  const narrowPlugins = await run('getComputedStyle(document.querySelector(".extension-hub-list")).gridTemplateColumns.split(" ").length === 1');
  await click('[data-nav-page="mcp"]');
  await capture('narrow-mcp');
  shell.narrowMcp = await measureShell('mcp');
  return { baseline, shell, publicCatalog, twoColumns, inlineDetail, beforeConfirm, afterConfirm, installedPreview, expanded, sourceFilter, emptySearch, renderedMarkdown, modalCentered, trappedFocus, dirtyGuard, retainedDraft, skillNavigationGuard, skillNavigationRetainedDraft, tools, mcpNavigationGuard, mcpNavigationRetainedDraft, mcpNormalNavigationGuard, normalNavigation, personalCatalogDetail, pluginNormalNavigationGuard, pluginNavigationRetainedDraft, pluginDraftGuard, narrow, narrowPlugins };
}

async function runToolsLayout(window, webContents) {
  const run = expression => webContents.executeJavaScript(expression);
  await configureFixtureWindow(window);
  await run(`localStorage.setItem('lingxi.desktop.language', 'en');
    window.dispatchEvent(new StorageEvent('storage', { key: 'lingxi.desktop.language' }));
    window.__settingsScreenTest.setHasProject(true);`);
  await waitFor(webContents, 'document.documentElement.lang === "en"');
  await run('window.__settingsScreenTest.selectPage("tools-agent")');
  await waitFor(webContents, 'document.querySelectorAll(".tools-settings [role=switch]").length === 8');
  const directory = process.env.LINGXI_SETTINGS_SCREENSHOT_DIR;
  const layouts = [];
  const deviceScaleFactor = await run('devicePixelRatio');
  for (const width of [1320, 760]) {
    // A small host display can clamp the native window below the wide breakpoint.
    window.setContentSize(width, 860);
    await webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width, height: 860, deviceScaleFactor, mobile: false });
    await waitFor(webContents, `innerWidth === ${width} && innerHeight === 860`);
    layouts.push(await run(`(() => {
      const scroll = document.querySelector('.settings-content-scroll');
      const [behavior, tools] = [...scroll.querySelectorAll('.tools-group')].map(el => el.getBoundingClientRect());
      const fields = [...scroll.querySelectorAll('.tools-editor input')];
      return {
        paired: behavior.right <= tools.left && behavior.top === tools.top,
        stacked: behavior.bottom <= tools.top && behavior.left === tools.left,
        fits: scroll.scrollWidth <= scroll.clientWidth && fields.length === 2 && fields.every(el => el.clientWidth > 100),
        fieldsVisible: fields.every(el => el.getBoundingClientRect().bottom <= scroll.getBoundingClientRect().bottom),
      };
    })()`));
    if (directory) {
      mkdirSync(directory, { recursive: true });
      window.showInactive();
      await delay(120);
      writeFileSync(join(directory, `tools-${new URL(url).searchParams.get('theme')}-${width}.png`), (await window.capturePage()).toPNG());
    }
  }
  const promptSwitch = `document.querySelector('.tools-settings [role=switch][aria-label="Prompt suggestions"]')`;
  await waitFor(webContents, `${promptSwitch}?.getAttribute("aria-checked") === "true"`);
  await run(`${promptSwitch}.labels[0].click()`);
  await waitFor(webContents, `${promptSwitch}.getAttribute("aria-checked") === "false"
    && Boolean(window.__settingsScreenTest.state().lastEngineSettingsPatch)`);
  return { layouts, write: await run('window.__settingsScreenTest.state().lastEngineSettingsPatch') };
}

async function runMacosAudit(window, webContents) {
  const run = (expression) => webContents.executeJavaScript(expression);
  const pages = await run('[...document.querySelectorAll("[data-nav-page]")].map(el => el.dataset.navPage)');
  const results = [];
  const dir = process.env.LINGXI_SETTINGS_SCREENSHOT_DIR;
  if (dir) mkdirSync(dir, { recursive: true });
  for (const width of [1000, 760]) {
    window.setContentSize(width, 720);
    for (const page of pages) {
      await run(`window.__settingsScreenTest.selectPage(${JSON.stringify(page)})`);
      await delay(100);
      const state = await run(`(() => {
        const scroll = document.querySelector('.settings-content-scroll');
        const visible = el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
        const switches = [...document.querySelectorAll('[role="switch"]')].filter(visible);
        const sidebar = document.querySelector('.settings-nav-scroll').getBoundingClientRect();
        const current = document.querySelector('[data-nav-page][aria-current="page"]').getBoundingClientRect();
        const labels = [...document.querySelectorAll('[data-nav-page] > span')];
        return {
          activePageHidden: current.top < sidebar.top - 1 || current.bottom > sidebar.bottom + 1,
          clippedLabels: labels.filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.textContent),
          overflow: scroll.scrollWidth > scroll.clientWidth + 1,
          unnamedSwitches: switches.filter(el => !el.getAttribute('aria-label') && !el.getAttribute('aria-labelledby')).length,
          title: document.querySelector('.settings-page-title')?.textContent ?? '',
          placeholder: !!document.querySelector('[data-testid="page-placeholder"]'),
          overflowElements: [...scroll.querySelectorAll('*')].filter(el => visible(el) && el.getBoundingClientRect().right > scroll.getBoundingClientRect().right + 1).slice(0, 8).map(el => el.tagName + '.' + el.className),
        };
      })()`);
      if (dir) {
        window.showInactive();
        await delay(60);
        writeFileSync(join(dir, `${new URL(url).searchParams.get('theme') || 'light'}-${width}-${page}.png`), (await window.capturePage()).toPNG());
      }
      const bottomOverflow = await run(`(() => { const scroll = document.querySelector('.settings-content-scroll'); scroll.scrollTop = scroll.scrollHeight; return scroll.scrollWidth > scroll.clientWidth + 1; })()`);
      results.push({ page, width, ...state, bottomOverflow });
      if (dir && ['voice', 'tools-agent', 'permissions', 'diagnostics', 'provider-credentials'].includes(page)) {
        await delay(40);
        writeFileSync(join(dir, `${new URL(url).searchParams.get('theme') || 'light'}-${width}-${page}-bottom.png`), (await window.capturePage()).toPNG());
      }
    }
  }
  return results;
}

async function runMacosControls(window, webContents) {
  const run = expression => webContents.executeJavaScript(expression);
  await run('document.querySelector(\'[aria-label="返回应用"]\').focus()');
  await webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' });
  await webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' });
  await waitFor(webContents, 'document.activeElement.matches(\'[aria-label="搜索设置"]\')');
  const focusedSearch = await run(`getComputedStyle(document.querySelector('.settings-search')).backgroundColor`);
  await run(`document.activeElement.blur()`);
  const searchFocus = await run(`getComputedStyle(document.querySelector('.settings-search')).backgroundColor`) !== focusedSearch;
  await run('window.__settingsScreenTest.selectPage("tools-agent")');
  const artifactSwitch = `document.querySelector('[role="switch"][aria-label="禁用 Artifact 工具"]')`;
  await waitFor(webContents, `${artifactSwitch}?.disabled === false`);
  await run('window.__settingsScreenTest.holdSettingsWrite()');
  await run(`${artifactSwitch}.click()`);
  await waitFor(webContents, `${artifactSwitch}.disabled`);
  const savingDisabled = await run(`${artifactSwitch}.disabled`);
  await run('window.__settingsScreenTest.releaseSettingsWrite()');
  await waitFor(webContents, `!${artifactSwitch}.disabled`);
  const selectedScope = await run('document.querySelector(\'[data-layer="user"]\').getAttribute("aria-pressed") === "true"');
  const scheme = await run('getComputedStyle(document.querySelector(".settings-screen")).colorScheme');
  webContents.debugger.attach('1.3');
  try {
    await webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [
      { name: 'prefers-reduced-motion', value: 'reduce' },
      { name: 'prefers-contrast', value: 'more' },
      { name: 'prefers-reduced-transparency', value: 'reduce' },
    ] });
    const accessibility = await run(`(() => {
      const toggle = document.querySelector('.settings-toggle');
      const card = document.querySelector('.settings-card');
      return {
        motion: [getComputedStyle(toggle).transitionDuration, getComputedStyle(toggle.firstElementChild).transitionDuration],
        border: getComputedStyle(card).borderTopColor,
        text: getComputedStyle(document.querySelector('.settings-screen')).color,
        selectedNavOutline: getComputedStyle(document.querySelector('[aria-current="page"]')).outlineStyle,
      };
    })()`);
    await run('window.__settingsScreenTest.selectPage("mcp")');
    await waitFor(webContents, 'Boolean(document.querySelector(".extension-hub-primary"))');
    const primaryContrast = await run(`(() => {
      const button = document.querySelector('.extension-hub-primary');
      const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
      const ctx = canvas.getContext('2d');
      const luminance = color => {
        ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1);
        const values = [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3).map(v => { v /= 255; return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; });
        return values[0] * .2126 + values[1] * .7152 + values[2] * .0722;
      };
      const style = getComputedStyle(button), a = luminance(style.color), b = luminance(style.backgroundColor);
      return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
    })()`);
    return { searchFocus, savingDisabled, selectedScope, scheme, accessibility, primaryContrast };
  } finally { webContents.debugger.detach(); }
}

async function runMacosEditors(window, webContents) {
  const run = expression => webContents.executeJavaScript(expression);
  const results = [];
  const dir = process.env.LINGXI_SETTINGS_SCREENSHOT_DIR;
  const theme = new URL(url).searchParams.get('theme') || 'light';
  window.setContentSize(760, 600);
  await run('window.__settingsScreenTest.setHasProject(true)');
  for (const page of ['custom-providers', 'provider-credentials', ...(fusionEnabled ? ['fusion'] : []), 'mcp', 'hooks', 'skills']) {
    await run(`window.__settingsScreenTest.selectPage(${JSON.stringify(page)})`);
    await delay(50);
    if (page === 'skills') await run(`document.querySelector('[data-catalog-tab="personal"]')?.click()`);
    await run(`(() => {
      const page = ${JSON.stringify(page)};
      const target = page === 'custom-providers' ? [...document.querySelectorAll('button')].find(el => el.textContent.includes('新增 Provider'))
        : page === 'provider-credentials' ? document.querySelector('.settings-provider-row')
        : page === 'fusion' ? document.querySelector('.extension-hub-primary')
        : page === 'mcp' ? document.querySelector('.extension-collection-card footer button')
        : page === 'skills' ? document.querySelector('.extension-skills-installed .extension-hub-row')
        : [...document.querySelectorAll('button')].find(el => el.textContent.trim() === '添加');
      if (!target) throw new Error('missing editor ' + page);
      target.click();
    })()`);
    await delay(80);
    await run(`document.querySelectorAll('.settings-content-inner details:not(.extension-hub-menu)').forEach(el => { el.open = true; })`);
    const state = await run(`(() => {
      const scroll = document.querySelector('.settings-content-scroll');
      const dialog = document.querySelector('.extension-detail-dialog');
      return { overflow: scroll.scrollWidth > scroll.clientWidth + 1,
        dialogFits: !dialog || (dialog.getBoundingClientRect().left >= 0 && dialog.getBoundingClientRect().right <= innerWidth && dialog.getBoundingClientRect().bottom <= innerHeight),
        editor: !!document.querySelector('.configuration-detail, .extension-detail-dialog, .settings-provider-back, [aria-label="Profile 名称"]'),
        fieldHeights: [...document.querySelectorAll('input[type="password"], input[aria-label="enabledTools"]')].map(el => el.getBoundingClientRect().height),
      };
    })()`);
    results.push({ page, ...state });
    if (dir) {
      mkdirSync(dir, { recursive: true }); window.showInactive(); await delay(60);
      writeFileSync(join(dir, `${theme}-editor-${page}.png`), (await window.capturePage()).toPNG());
    }
    if (page === 'custom-providers') {
      // Leave the newly opened draft through its own Cancel action so the next
      // page audit still exercises the real unsaved-draft navigation guard.
      await run(`[...document.querySelectorAll('.settings-content-inner button')].find(button => button.textContent.trim() === '取消').click()`);
      await waitFor(webContents, `!document.querySelector('[aria-label="Profile 名称"]')`);
    } else if (page === 'skills') {
      await run('document.querySelector(\'[aria-label="关闭详情"]\').click()');
    }
  }
  return results;
}

async function runLocalizationScenario(window, webContents) {
  const run = expression => webContents.executeJavaScript(expression);
  const openLanguageSettings = async () => {
    await run('window.__settingsScreenTest.selectPage("general")');
    await waitFor(webContents, 'Boolean(document.querySelector(".settings-content-inner select"))');
  };
  await openLanguageSettings();
  await waitFor(webContents, '!document.querySelector(".pending-settings")');
  await run('window.__settingsScreenTest.selectPage("tools-agent")');
  await run('window.__settingsScreenTest.setConnected(false)');
  await waitFor(webContents, '!document.querySelector(".tools-settings")');
  const checked = 'document.querySelector(\'.settings-content-inner [role="radiogroup"] input:checked\')';
  await waitFor(webContents, `${checked}?.value === 'later'`);
  const options = await run(`[...document.querySelectorAll('.settings-content-inner input[type="radio"]')]
    .filter(el => el.labels[0]?.getClientRects().length && el.labels[0].textContent.trim().length > el.value.length)
    .map(el => el.value)`);
  await run(`document.querySelector('.settings-content-inner input[value="now"]').labels[0].click()`);
  await waitFor(webContents, `${checked}?.value === 'now'`);
  await run(`${checked}.focus()`);
  for (const value of ['next', 'later', 'now', 'next']) {
    for (const type of ['keyDown', 'keyUp']) webContents.sendInputEvent({ type, keyCode: 'Right' });
    await waitFor(webContents, `${checked}?.value === '${value}' && document.activeElement === ${checked}`);
  }
  await run('window.__settingsScreenTest.setConnected(true)');
  await waitFor(webContents, 'Boolean(document.querySelector(".tools-settings"))');
  await waitFor(webContents, `${checked}?.value === 'next'`);
  const directory = process.env.LINGXI_SETTINGS_SCREENSHOT_DIR;
  if (directory) {
    mkdirSync(directory, { recursive: true });
    window.showInactive();
    for (const width of [1000, 760]) {
      window.setContentSize(width, 720);
      await delay(80);
      writeFileSync(join(directory, `${new URL(url).searchParams.get('theme')}-${width}-tools-agent.png`), (await window.capturePage()).toPNG());
    }
  }
  await openLanguageSettings();
  const destinations = [];
  const linkCount = await run('document.querySelectorAll(".general-link").length');
  for (let i = 0; i < linkCount; i++) {
    await run(`document.querySelectorAll('.general-link')[${i}].click()`);
    await waitFor(webContents, `Boolean(document.querySelector('[data-nav-page]:not([data-nav-page="general"])[aria-current="page"]'))`);
    destinations.push(await run(`document.querySelector('[data-nav-page][aria-current="page"]').dataset.navPage`));
    await openLanguageSettings();
    await waitFor(webContents, '!document.querySelector(".pending-settings")');
  }
  const rows = [];
  const generalLabels = { en: 'General', ja: '一般', ko: '일반', 'zh-Hant': '一般', 'zh-Hans': '通用' };
  window.setContentSize(760, 600);
  for (const locale of ['en', 'ja', 'ko', 'zh-Hant', 'zh-Hans']) {
    await run(`(() => { const select = document.querySelector('.settings-content-inner select'); window.__localeSelect = select; select.value = ${JSON.stringify(locale)}; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await waitFor(webContents, `document.documentElement.lang === ${JSON.stringify(locale)}`);
    await waitFor(webContents, `document.querySelector('[data-nav-page="general"]')?.textContent.trim() === ${JSON.stringify(generalLabels[locale])}`);
    await waitFor(webContents, '!document.querySelector(".pending-settings")');
    const dir = process.env.LINGXI_SETTINGS_SCREENSHOT_DIR;
    if (dir) {
      mkdirSync(dir, { recursive: true });
      window.showInactive();
      await delay(60);
      writeFileSync(join(dir, `${new URL(url).searchParams.get('theme')}-general-${locale}.png`), (await window.capturePage()).toPNG());
    }
    rows.push(await run(`(() => {
      const content = document.querySelector('.settings-content-scroll');
      const select = content.querySelector('select');
      return {
        locale: document.documentElement.lang,
        navigation: document.querySelector('[data-nav-page="general"]').textContent.trim(),
        search: document.querySelector('.settings-search input').placeholder,
        sameSelect: window.__localeSelect === select,
        selected: select.value,
        overflow: content.scrollWidth > content.clientWidth + 1 ||
          content.querySelector('.general-settings').getBoundingClientRect().bottom > content.getBoundingClientRect().bottom + 1,
      };
    })()`));
  }
  await run(`(() => { const search = document.querySelector('.settings-search input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, '音声'); search.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await run(`(() => { const select = document.querySelector('.settings-content-inner select'); select.value = 'en'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await waitFor(webContents, 'document.documentElement.lang === "en"');
  const beforeSearch = await run(`Boolean(document.querySelector('[data-nav-page="voice"]'))`);
  await run(`(() => { const select = document.querySelector('.settings-content-inner select'); select.value = 'ja'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await waitFor(webContents, `Boolean(document.querySelector('[data-nav-page="voice"]'))`);
  const localizedSearch = await run(`({ before: ${beforeSearch}, after: Boolean(document.querySelector('[data-nav-page="voice"]')), query: document.querySelector('.settings-search input').value })`);
  await run(`(() => { const search = document.querySelector('.settings-search input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, ''); search.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await run(`(() => { const select = document.querySelector('.settings-content-inner select'); select.value = 'en'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await waitFor(webContents, 'document.documentElement.lang === "en"');
  await webContents.loadURL(url);
  await waitFor(webContents, 'Boolean(window.__settingsScreenTest?.state().settingsSnapshotReady && document.documentElement.lang === "en")');
  await openLanguageSettings();
  const restored = await run(`document.querySelector('.settings-content-inner select').value`);
  await run(`(() => { const select = document.querySelector('.settings-content-inner select'); Object.defineProperty(navigator, 'languages', { configurable: true, value: ['fr-FR', 'ja-JP'] }); select.value = ''; select.dispatchEvent(new Event('change', { bubbles: true })); window.dispatchEvent(new Event('languagechange')); })()`);
  await waitFor(webContents, 'document.documentElement.lang === "ja"');
  const system = await run(`(() => {
    const select = document.querySelector('.settings-content-inner select');
    return { lang: document.documentElement.lang, preference: select.value, showsLanguage: select.selectedOptions[0].textContent.includes('日本語') };
  })()`);
  await run(`localStorage.setItem('lingxi.desktop.language', 'ko'); window.dispatchEvent(new StorageEvent('storage', { key: 'lingxi.desktop.language' }));`);
  await waitFor(webContents, 'document.documentElement.lang === "ko"');
  return { options, destinations, rows, localizedSearch, restored, system, synced: await run('document.documentElement.lang') };
}

async function runSkillsDiscardScenario(window, webContents) {
  const run = expression => webContents.executeJavaScript(expression);
  const click = selector => run(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const wait = expression => waitFor(webContents, expression);
  const dialog = 'dialog[role=alertdialog]:modal';
  const visible = `document.querySelector('${dialog}')`;
  const dirty = 'document.querySelector("#skills-preferences [role=switch]")?.getAttribute("aria-checked") === "true"';
  const startDraft = async () => {
    await run('window.__settingsScreenTest.selectPage("skills")');
    await click('.skills-preferences-button');
    await wait('document.querySelector("#skills-preferences [role=switch]")?.disabled === false');
    await click('#skills-preferences [role=switch]');
    await wait(dirty);
  };
  const openDialog = async selector => {
    await run(`(() => { const el = document.querySelector('${selector}'); el.focus(); el.click(); })()`);
    await wait(`Boolean(${visible})`);
    return run(`(() => {
      const modal = ${visible};
      const rect = modal.getBoundingClientRect();
      return {
        centered: Math.abs(rect.x + rect.width / 2 - innerWidth / 2) < 1 && Math.abs(rect.y + rect.height / 2 - innerHeight / 2) < 1,
        focus: document.activeElement.textContent.trim(), discard: modal.querySelector('button').textContent.trim(),
      };
    })()`);
  };
  await startDraft();
  const back = await openDialog('.settings-back-button');
  const dir = process.env.LINGXI_SETTINGS_SCREENSHOT_DIR;
  if (dir) {
    mkdirSync(dir, { recursive: true });
    window.showInactive();
    await delay(100);
    writeFileSync(join(dir, `${new URL(url).searchParams.get('theme')}-skills-discard.png`), (await window.capturePage()).toPNG());
  }
  for (const type of ['keyDown', 'keyUp']) webContents.sendInputEvent({ type, keyCode: 'Escape' });
  await wait(`!${visible} && ${dirty}`);
  const restored = await run('document.activeElement.matches(".settings-back-button")');
  const change = await openDialog('[data-nav-page=general]');
  await click(dialog + ' button:last-child');
  await wait(`!${visible} && ${dirty}`);
  await openDialog('[data-nav-page=general]');
  await click(dialog + ' button:first-child');
  await wait('document.querySelector("[data-nav-page=general]").getAttribute("aria-current") === "page"');
  await startDraft();
  await openDialog('.settings-back-button');
  await click(dialog + ' button:first-child');
  await wait('!document.querySelector(".settings-screen") && window.__settingsScreenTest.state().closeCalls === 1');
  return { back, restored, change, patch: await run('window.__settingsScreenTest.state().lastEngineSettingsPatch') };
}

async function runSkillsSettingsScenario(window, webContents) {
  const run = expression => webContents.executeJavaScript(expression);
  const click = selector => run(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const wait = expression => waitFor(webContents, expression);
  const capture = async name => {
    const dir = process.env.LINGXI_SETTINGS_SCREENSHOT_DIR;
    if (!dir) return;
    mkdirSync(dir, { recursive: true });
    window.showInactive();
    await delay(100);
    writeFileSync(join(dir, `${new URL(url).searchParams.get('theme')}-skills-${name}.png`), (await window.capturePage()).toPNG());
  };
  const entries = [
    { name: 'review', source: 'bundled', description: 'Review the current changes and suggest improvements.' },
    { name: 'release-notes', source: 'user', description: 'Turn commits into release notes for your users.' },
    { name: 'design', source: 'plugin', description: 'Check spacing, typography and contrast across layouts.' },
    { name: 'workflow', source: 'user', parseError: 'Invalid frontmatter' },
    { name: 'project-guide', source: 'project', description: 'Explain the selected project.' },
  ].map(entry => ({ ...entry, id: entry.name, directory: '/skills/' + entry.name, writable: entry.source === 'user' }));
  await run('window.__settingsScreenTest.setHasProject(true)');
  await run('window.__settingsScreenTest.setLayeredSnapshot({user:{},project:{}})');
  const projectFiles = () => run('window.__settingsScreenTest.setSettingsFiles([{layer:"project",path:"/test/project/.lingxi/settings.json"}])');
  await projectFiles();
  const skills = { entries };
  await run(`window.__settingsScreenTest.setExtensionCatalogs(${JSON.stringify({ skills })})`);
  await run('window.__settingsScreenTest.selectPage("skills")');
  await wait('Boolean(document.querySelector(".extension-skills-installed .extension-hub-row"))');
  const catalog = await run(`({
    names: [...document.querySelectorAll('.extension-hub-row-title')].map(el => el.textContent),
    sources: [...document.querySelectorAll('.skill-origin')].map(el => el.textContent),
    neutral: !document.querySelector('.extension-hub-page').textContent.includes('Claude'),
    error: document.querySelector('.skill-row-error')?.textContent,
  })`);
  await capture('library');
  await run(`(() => {
    const select = document.querySelector('.skills-filters select');
    select.value = 'user';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await wait('document.querySelectorAll(".extension-skills-installed .extension-hub-row").length === 2');
  await run('window.__settingsScreenTest.setFieldValue(".extension-search-field input", "review")');
  await wait('Boolean(document.querySelector(".skills-empty"))');
  await click('.skills-empty button');
  await wait('document.querySelectorAll(".extension-skills-installed .extension-hub-row").length === 4');

  const toggle = '#skills-preferences [role=switch]';
  const save = '.skills-save-row .extension-hub-primary';
  const checked = 'document.querySelector("#skills-preferences [role=switch]")?.getAttribute("aria-checked")';
  const patch = 'window.__settingsScreenTest.state().lastEngineSettingsPatch';
  await click('[aria-label="Skill 设置"]');
  await wait(`${checked} === "false" && document.querySelector('${toggle}').disabled === false`);
  const explanation = await run(`document.querySelector('${toggle}').getAttribute('aria-describedby')
    .split(' ').map(id => document.getElementById(id).textContent).join(' ')`);
  await capture('preference');
  await click(toggle);
  await wait('document.querySelector(".extension-scope-tabs button").disabled');
  await click('.skills-save-row .extension-hub-icon-text');
  await wait(`${checked} === "false" && !document.querySelector(".extension-scope-tabs button").disabled`);
  const afterCancel = await run(patch);
  await click(toggle);
  await click('[aria-label="Skill 设置"]');
  await wait('Boolean(document.querySelector(".skills-unsaved"))');
  await click('.skills-unsaved');
  await wait(`${checked} === "true"`);
  await click(save);
  await wait('document.querySelector(".account-skill-new")?.disabled === false');
  await click('.account-skill-new');
  for (const [name, value] of [['name','weekly-report'], ['description','每周整理项目进度'], ['body', '整理本周的进展和待办。']]) {
    await run(`window.__settingsScreenTest.setFieldValue('.account-skill-form [name="${name}"]', ${JSON.stringify(value)})`);
  }
  await wait('document.querySelector(".account-skill-form [type=submit]")?.disabled === false');
  await click('.account-skill-form [type=submit]');
  await wait('Boolean(document.querySelector(".account-skill-row"))');
  await capture('account');
  const user = await run('document.querySelector(".account-skill-row span").textContent');

  await projectFiles();
  await wait('Boolean(document.querySelector("[data-catalog-tab=project]"))');
  await click('[data-catalog-tab=project]');
  await wait('document.querySelector(".extension-skills-installed .extension-hub-row-title")?.textContent === "project-guide"');
  await click('[aria-label="Skill 设置"]');
  await wait(`${checked} === "true"`);
  window.setContentSize(760, 600);
  await wait('innerWidth === 760');
  await capture('project');
  const projectTarget = await run('document.querySelector("#skills-save-target").textContent');
  const fits = await run(`[...document.querySelectorAll('.settings-content-scroll, .skills-controls, .skills-save-row, .skills-list')]
    .every(el => el.scrollWidth <= el.clientWidth + 1)`);
  await click(toggle);
  await click(save);
  await wait(`${checked} === "false" && !document.querySelector(".account-skill-new")`);
  const state = await run('window.__settingsScreenTest.state()');
  return { catalog, explanation, afterCancel, user, projectTarget, fits, project: state.lastEngineSettingsPatch,
    providers: state.lastProviderSettingsPatch, calls: state.navCalls, actions: state.extensionCalls.map(({command}) => command.action) };
}

async function showRecommendedSkills(webContents) {
  const run = expression => webContents.executeJavaScript(expression);
  await run('window.__settingsScreenTest.selectPage("skills")');
  await waitFor(webContents, `Boolean(document.querySelector('.extension-hub-toolbar-actions [aria-label="Skill 设置"]'))`);
  await run(`document.querySelector('[data-catalog-tab="public"]').click()`);
}

async function runExtensionProjectTabs(window, webContents) {
  const run = expression => webContents.executeJavaScript(expression);
  const paths = ['/work/LingXi', '/work/Breeze', '/work/client/demo', '/work/tools/demo'];
  const [a, b] = paths;
  const projectFiles = path => run(`window.__settingsScreenTest.setSettingsFiles(${JSON.stringify([
    { layer: 'project', path: path + '/.lingxi/settings.json' },
  ])})`);
  const go = async page => {
    await run(`window.__settingsScreenTest.selectPage(${JSON.stringify(page)})`);
    await waitFor(webContents, 'Boolean(document.querySelector(".extension-scope-tabs"))');
  };
  const click = selector => run(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const project = path => `[data-project-path="${path}"]`;
  const waitSelected = selector => waitFor(webContents, `document.querySelector(${JSON.stringify(selector)})?.getAttribute('aria-pressed') === 'true'`);
  const nav = () => run(`[...document.querySelectorAll('.extension-scope-tabs button')].map(button => button.textContent.trim())`);
  const names = () => run(`[...document.querySelectorAll('.extension-skills-installed .extension-hub-row-title, .configuration-entry .extension-hub-row-title')].map(title => title.textContent)`);
  const capture = async name => {
    const dir = process.env.LINGXI_SETTINGS_SCREENSHOT_DIR;
    if (!dir) return;
    mkdirSync(dir, { recursive: true });
    window.showInactive();
    await delay(80);
    writeFileSync(join(dir, `${new URL(url).searchParams.get('theme')}-extension-scopes-${name}.png`), (await window.capturePage()).toPNG());
  };
  await go('skills');
  const withoutProjects = await nav();
  await run('window.__settingsScreenTest.setHasProject(true)');
  await run(`window.__settingsScreenTest.setProjectList(${JSON.stringify(paths)}, {})`);
  await run('window.__settingsScreenTest.setLayeredSnapshot({user:{enabledPlugins:{"User plugin":true}},project:{enabledPlugins:{"Project plugin":true}}})');
  await projectFiles(a);
  const skills = { entries: ['user', 'project'].map(source => ({ id: source, name: source + ' skill', source, directory: '/skills/' + source, writable: true })) };
  const plugins = { installed: [{ id: 'Project plugin' }, { id: 'Other project only' }], enabled_json: '{}', revisions: { user: 'u', project: 'p' } };
  const mcp = { scopes: ['user', 'project', 'local'].map(scope => ({ scope, path: '/settings', revision_sha256: scope, raw_json: JSON.stringify({ mcpServers: { [scope + ' server']: { url: 'https://example.org/mcp' } } }) })) };
  await run(`window.__settingsScreenTest.setExtensionCatalogs(${JSON.stringify({ skills, plugins, mcp })})`);
  const all = {};
  for (const page of ['skills', 'plugins', 'mcp']) {
    await go(page);
    await click('[data-catalog-tab="personal"]');
    await waitSelected('[data-catalog-tab="personal"]');
    const userItems = await names();
    await click(project(a));
    await waitSelected(project(a));
    const projectItems = await names();
    all[page] = { labels: await nav(), userItems, projectItems };
    await click('[data-catalog-tab="public"]');
    await waitSelected('[data-catalog-tab="public"]');
    if (page === 'skills') await capture('recommended');
  }
  const geometry = () => run(`(() => {
    const y = selector => document.querySelector(selector)?.getBoundingClientRect().top ?? null;
    return { toolbar: y('.extension-hub-toolbar'), tabs: y('.extension-scope-tabs'),
      list: y('.configuration-list .extension-hub-list'), empty: !!document.querySelector('.extension-hub-empty'),
      selected: document.querySelector('.extension-scope-tabs [aria-pressed=true]')?.textContent.trim(),
      rows: [...document.querySelectorAll('.configuration-entry .extension-hub-row-title')].map(el => el.textContent),
      reads: window.__settingsScreenTest.state().projectReads };
  })()`);
  await click(project(a));
  await waitSelected(project(a));
  await run('window.__settingsScreenTest.setExtensionCatalogs({mcp:{scopes:[]}})');
  await waitFor(webContents, 'document.querySelector(".extension-hub-empty")?.textContent.includes("当前没有已配置的 MCP 服务器")');
  await run(`window.__settingsScreenTest.setExtensionCatalogs(${JSON.stringify({ mcp })})`);
  await waitFor(webContents, 'document.querySelectorAll(".configuration-entry").length === 2');
  const before = await run('window.__settingsScreenTest.state()');
  const initialLayout = await geometry();
  await capture('mcp-initial');
  await run(`window.__settingsScreenTest.holdProjectRead(${JSON.stringify(b)})`);
  await click(project(b));
  await waitFor(webContents, `window.__settingsScreenTest.state().projectReads.includes(${JSON.stringify(b + ':mcp_admin')})`);
  const pendingLayout = await geometry();
  await capture('mcp-pending');
  const waiting = await run('Boolean(document.querySelector(".mcp-server-list[aria-busy=true] [role=status]")) && !document.querySelector(".configuration-entry, .extension-hub-runtime")');
  // A slow response for B may arrive after the user has already selected C.
  await click(project(paths[2]));
  await waitFor(webContents, 'document.querySelector(".configuration-entry .extension-hub-row-title")?.textContent === "demo-only"');
  await run('window.__settingsScreenTest.releaseProjectRead()');
  await waitSelected(project(paths[2]));
  const staleIsolated = (await names()).includes('demo-only');
  const resolvedLayout = await geometry();
  const layouts = { initialLayout, pendingLayout, resolvedLayout };
  await capture('mcp-resolved');
  const dir = process.env.LINGXI_SETTINGS_SCREENSHOT_DIR;
  if (dir) writeFileSync(join(dir, `${new URL(url).searchParams.get('theme')}-project-layout.json`), JSON.stringify(layouts, null, 2));
  await run('window.__settingsScreenTest.failNextProjectMcp()');
  await click(project(b));
  await waitFor(webContents, 'Boolean(document.querySelector(".mcp-read-error button"))');
  const readFailed = await run('!document.querySelector(".configuration-entry, .mcp-loading, .extension-hub-empty")');
  await click('.mcp-read-error button');
  await waitFor(webContents, 'document.querySelector(".configuration-entry .extension-hub-row-title")?.textContent === "Breeze-only"');
  await waitSelected(project(b));
  const after = await run('window.__settingsScreenTest.state()');
  await click('.extension-hub-toolbar-actions .extension-hub-primary');
  const createScope = await run('document.querySelector(".mcp-editor select[aria-label=作用域]")?.value ?? document.querySelector(".mcp-editor select")?.value');
  await click('.configuration-back');
  window.setContentSize(760, 640);
  await waitFor(webContents, 'window.innerWidth === 760');
  const fits = await run('document.querySelector(".settings-content-scroll").scrollWidth <= document.querySelector(".settings-content-scroll").clientWidth + 1');
  await capture('project');
  await run('window.__settingsScreenTest.setActiveSession("")');
  await run('window.__settingsScreenTest.setConnected(false)');
  await click(project(paths[3]));
  await waitFor(webContents, 'document.querySelector(".configuration-entry .extension-hub-row-title")?.textContent === "demo-only"');
  const chatless = await run('window.__settingsScreenTest.state()');
  await run('window.__settingsScreenTest.selectPage("projects")');
  await run(`(() => {
    const row = [...document.querySelectorAll('.settings-row')].find(el => el.textContent.includes('/work/Breeze'));
    row.querySelector('button').click();
  })()`);
  await go('mcp');
  await waitFor(webContents, 'document.querySelector(".configuration-entry .extension-hub-row-title")?.textContent === "Breeze-only"');
  const projectManager = await run('window.__settingsScreenTest.state()');
  // Both catalogs can load independently. Plugins still needs the settings layers.
  await go('skills');
  await waitFor(webContents, `window.__settingsScreenTest.state().projectReads.includes(${JSON.stringify(b + ':skill_admin')})`);
  await go('plugins');
  await waitFor(webContents, `window.__settingsScreenTest.state().projectReads.includes(${JSON.stringify(b + ':refresh_listings')})`);
  return { withoutProjects, all, layouts, waiting, readFailed, createScope, fits, staleIsolated, before, after, chatless, projectManager };
}

async function runExtensionRecommendationsScenario(window, webContents) {
  const run = expression => webContents.executeJavaScript(expression);
  const clickButton = async text => {
    await run(`(() => { const button = [...document.querySelectorAll('button')].find(el => el.textContent.trim() === ${JSON.stringify(text)}); if (!button) throw new Error('missing button ' + ${JSON.stringify(text)}); button.click(); })()`);
  };
  const capture = async name => {
    const dir = process.env.LINGXI_SETTINGS_SCREENSHOT_DIR;
    if (!dir) return;
    mkdirSync(dir, { recursive: true });
    window.showInactive();
    await delay(100);
    writeFileSync(join(dir, `${new URL(url).searchParams.get('theme') || 'light'}-recommendations-${name}.png`), (await window.capturePage()).toPNG());
  };
  await showRecommendedSkills(webContents);
  await waitFor(webContents, 'document.querySelectorAll(".extension-skills-recommended article").length > 0 && [...document.querySelectorAll(".extension-collection-heading img")].every(img => img.complete && img.naturalWidth > 0)');
  await capture('skills');
  const initial = await run('({groups: [...document.querySelectorAll(".extension-skills-recommended [data-category]")].map(group => [group.dataset.category, group.querySelectorAll("article").length]), overflow: document.querySelector(".settings-content-scroll").scrollWidth > document.querySelector(".settings-content-scroll").clientWidth + 1})');
  await run(`(() => { const select = document.querySelector('.extension-category-filter select'); select.value = 'graphics'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await waitFor(webContents, 'document.querySelectorAll(".extension-collection").length === 1 && document.querySelector(".extension-collection").dataset.category === "graphics"');
  await capture('graphics');
  await run(`[...document.querySelectorAll('[data-category="graphics"] .extension-card-open')].find(button => button.textContent.includes('PixelFX')).click()`);
  await waitFor(webContents, 'document.querySelector(".extension-overview h1")?.textContent === "PixelFX"');
  const pixelGallery = await run('document.querySelector(".extension-overview-actions a")?.href');
  await capture('pixelfx');
  await run('document.querySelector(".extension-breadcrumb button").click()');
  await waitFor(webContents, 'Boolean(document.querySelector(".extension-search-field input"))');
  await waitFor(webContents, 'document.querySelector(".extension-category-filter select")?.value === "graphics"');
  await run(`(() => { const select = document.querySelector('.extension-category-filter select'); select.value = 'all'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await run('window.__settingsScreenTest.setFieldValue(".extension-search-field input", "xlsx")');
  await waitFor(webContents, 'document.querySelectorAll(".extension-skills-recommended article").length === 1');
  const search = await run('document.querySelector(".extension-skills-recommended article").textContent.includes("Document Skills")');
  await run('document.querySelector(".extension-skills-recommended article .extension-hub-row-open").click()');
  await waitFor(webContents, 'document.querySelector(".extension-overview h1")?.textContent === "Document Skills"');
  const details = await run('({examples: document.querySelectorAll(".extension-overview-example").length, skills: document.querySelectorAll(".extension-overview-component").length, noMutations: window.__settingsScreenTest.state().extensionCalls.every(({command}) => command.action === "get_catalog")})');
  await capture('details');
  await run('window.lingxi = { ...window.lingxi, copyText: async (text) => { window.__copiedExample = text; } }; document.querySelector(".extension-overview-example").click()');
  await waitFor(webContents, 'Boolean(window.__copiedExample) && document.querySelector(".extension-overview-copy-status").textContent.includes("已复制")');
  const copied = await run('document.querySelector(".extension-overview-copy-status").textContent.includes("已复制")');
  await run('document.querySelector(".extension-breadcrumb button").click()');
  await waitFor(webContents, 'Boolean(document.querySelector(".extension-skills-recommended article .extension-hub-primary"))');
  await run('document.querySelector(".extension-skills-recommended article .extension-hub-primary").click()');
  await waitFor(webContents, 'Boolean([...document.querySelectorAll(".extension-detail-dialog input")].find(el => el.value === "anthropics/skills"))');
  await capture('source');
  const beforePreview = await run('window.__settingsScreenTest.state().extensionCalls');
  const sourceFocused = await run('document.activeElement === document.querySelector(".marketplace-add-dialog input")');
  await webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
  await webContents.sendInputEvent({ type: 'char', keyCode: 'Enter' });
  await webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
  await waitFor(webContents, 'Boolean(document.querySelector(".marketplace-add-review"))');
  const review = await run(`(() => {
    const dialog = document.querySelector('.marketplace-add-dialog');
    const card = dialog.querySelector('.marketplace-add-review');
    return { focused: document.activeElement === card, source: card.querySelector('dd').textContent,
      leakedJson: dialog.textContent.includes('requiresConfirmation'), hasInput: Boolean(dialog.querySelector('input')) };
  })()`);
  await capture('source-review');
  await clickButton('编辑来源');
  await waitFor(webContents, 'document.querySelector(".marketplace-add-dialog input")?.value === "anthropics/skills"');
  await run('document.querySelector(".marketplace-add-actions button[type=submit]").click()');
  await waitFor(webContents, 'Boolean(document.querySelector(".marketplace-add-review"))');
  const beforeConfirmation = await run('window.__settingsScreenTest.state().extensionCalls');
  await run('document.querySelector(".marketplace-add-actions .extension-hub-primary").click()');
  await waitFor(webContents, 'window.__settingsScreenTest.state().extensionCalls.some(({command}) => command.action === "apply_operation")');
  const available = [{ id: 'document-skills@anthropic-agent-skills', name: 'document-skills', marketplace: 'anthropic-agent-skills', description: 'Word, Excel, PowerPoint and PDF skills.', installed: false }];
  const catalog = { installed: [], available, marketplaces: [{ name: 'anthropic-agent-skills', source_json: JSON.stringify({ source: 'github', repo: 'anthropics/skills' }) }], revisions: { user: 'b'.repeat(64), project: 'c'.repeat(64) } };
  await run(`window.__settingsScreenTest.setExtensionCatalogs({plugins:${JSON.stringify(catalog)}})`);
  await waitFor(webContents, 'document.querySelector(".extension-plugin-title-row h1")?.textContent === "document-skills"');
  const selectedPackage = await run('window.__settingsScreenTest.state().extensionCalls');
  await capture('package');
  await clickButton('安装插件');
  await waitFor(webContents, 'window.__settingsScreenTest.state().extensionCalls.some(({command}) => command.action === "preview_operation" && JSON.parse(command.payload_json).action === "install")');
  await clickButton('确认执行');
  await waitFor(webContents, 'window.__settingsScreenTest.state().extensionCalls.filter(({command}) => command.action === "apply_operation").length === 2');
  const completed = await run('window.__settingsScreenTest.state().extensionCalls');
  await run(`window.__settingsScreenTest.setExtensionCatalogs({plugins:${JSON.stringify({...catalog,installed:[{id:available[0].id,name:'document-skills'}]})}})`);
  await showRecommendedSkills(webContents);
  await waitFor(webContents, 'Boolean(document.querySelector(".extension-skills-recommended"))');
  const installed = await run('[...document.querySelectorAll(".extension-skills-recommended article")].find(el => el.textContent.includes("Document Skills"))?.querySelector(".extension-hub-danger")?.textContent.includes("卸载")');
  await run('[...document.querySelectorAll(".extension-skills-recommended article")].find(el => el.textContent.includes("Document Skills")).querySelector(".extension-hub-danger").click()');
  await waitFor(webContents, 'Boolean(document.querySelector(".extension-overview")) && [...document.querySelectorAll("button")].some(el => el.textContent.trim() === "确认执行")');
  await capture('uninstall-confirmation');
  const beforeUninstall = await run('window.__settingsScreenTest.state().extensionCalls.filter(({command}) => command.action === "apply_operation").length');
  await clickButton('取消');
  const cancelUninstall = await run('window.__settingsScreenTest.state().extensionCalls.filter(({command}) => command.action === "apply_operation").length === 2');
  await clickButton('卸载');
  await waitFor(webContents, '[...document.querySelectorAll("button")].some(el => el.textContent.trim() === "确认执行")');
  await clickButton('确认执行');
  await waitFor(webContents, 'window.__settingsScreenTest.state().extensionCalls.filter(({command}) => command.action === "apply_operation").length === 3');
  const uninstall = await run('window.__settingsScreenTest.state().extensionCalls.filter(({command}) => command.action === "apply_operation").at(-1).command');
  const credentialCleanup = await run('window.__settingsScreenTest.state().extensionCalls.some(({domain,command}) => domain === "credential" && command.pluginId === "document-skills@anthropic-agent-skills")');
  await run(`window.__settingsScreenTest.setExtensionCatalogs({plugins:${JSON.stringify(catalog)}})`);
  await waitFor(webContents, 'Boolean(document.querySelector(".extension-overview-actions .extension-hub-primary")) && !document.querySelector(".extension-overview-status")?.textContent.includes("已安装")');
  window.setContentSize(760, 600);
  await capture('narrow');
  const narrow = await run('document.querySelector(".settings-content-scroll").scrollWidth <= document.querySelector(".settings-content-scroll").clientWidth + 1');
  await run('window.__settingsScreenTest.selectPage("mcp")');
  await waitFor(webContents, 'Boolean([...document.querySelectorAll(".extension-hub-row-title")].find(el => el.textContent === "Notion"))');
  await run('[...document.querySelectorAll(".extension-hub-row-title")].find(el => el.textContent === "Notion").closest(".extension-hub-row").querySelector("button").click()');
  await waitFor(webContents, 'document.querySelector(".extension-overview h1")?.textContent === "Notion"');
  await capture('mcp-details');
  await run('document.querySelector(".extension-overview-actions .extension-hub-primary").click()');
  await waitFor(webContents, 'Boolean([...document.querySelectorAll("input")].find(el => el.value === "https://mcp.notion.com/mcp"))');
  const mcpTemplate = await run('[...document.querySelectorAll("input")].some(el => el.value === "notion")');
  const mcpScopeOptions = await run('[...document.querySelectorAll(`[data-testid="mcp-storage-scope"] option`)].map(option => option.value)');
  await capture('mcp');
  await run('document.querySelector(".configuration-back").click()');
  const mcpSnapshot = { scopes: [
    {scope:'user',revision_sha256:'u'.repeat(64),raw_json:JSON.stringify({mcpServers:{notion:{type:'http',url:'https://different.example/mcp'}}})},
    {scope:'project',revision_sha256:'p'.repeat(64),raw_json:JSON.stringify({mcpServers:{notion:{type:'http',url:'https://mcp.notion.com/mcp'}}})},
  ] };
  await run(`window.__settingsScreenTest.setExtensionCatalogs({mcp:${JSON.stringify(mcpSnapshot)}})`);
  await waitFor(webContents, 'Boolean(document.querySelector(".extension-hub-row-title"))');
  await run('[...document.querySelectorAll(".extension-hub-row-title")].find(el => el.textContent === "Notion").closest(".extension-hub-row").querySelector("button").click()');
  await waitFor(webContents, 'Boolean(document.querySelector(".extension-overview-actions .extension-hub-danger"))');
  await run('document.querySelector(".extension-overview-actions .extension-hub-danger").click()');
  await waitFor(webContents, 'Boolean(document.querySelector("[role=alertdialog]"))');
  await run('document.querySelector("[role=alertdialog] [data-dialog-initial-focus]").click()');
  const cancelMcp = await run('!window.__settingsScreenTest.state().extensionCalls.some(({command}) => command.action === "remove_server")');
  await run('document.querySelector(".extension-overview-actions .extension-hub-danger").click()');
  await waitFor(webContents, 'Boolean(document.querySelector("[role=alertdialog]"))');
  await run('document.querySelector("[role=alertdialog] .extension-hub-danger").click()');
  await waitFor(webContents, 'window.__settingsScreenTest.state().extensionCalls.some(({command}) => command.action === "remove_server")');
  const removeMcp = await run('window.__settingsScreenTest.state().extensionCalls.find(({command}) => command.action === "remove_server").command');
  return { initial, pixelGallery, search, details, copied, sourceFocused, review, beforePreview, beforeConfirmation, selectedPackage, completed, installed, narrow, mcpTemplate, mcpScopeOptions, beforeUninstall, cancelUninstall, uninstall, credentialCleanup, cancelMcp, removeMcp };
}

async function runPluginInstallCountsScenario(webContents) {
  const run = expression => webContents.executeJavaScript(expression);
  const catalog = {
    installed: [],
    available: [
      { id: 'frontend-design@official-alias', name: 'Official Design', marketplace: 'official-alias' },
      { id: 'unlisted@official-alias', name: 'Unlisted Plugin', marketplace: 'official-alias' },
      { id: 'frontend-design@other-market', name: 'Other Design', marketplace: 'other-market' },
    ],
    marketplaces: [
      { name: 'official-alias', source_json: JSON.stringify({ source: 'github', repo: 'anthropics/claude-plugins-official' }) },
      { name: 'other-market', source_json: JSON.stringify({ source: 'github', repo: 'other/market' }) },
    ],
  };
  await run(`window.lingxi = { ...window.lingxi, pluginInstallCounts: async () => ({ 'frontend-design': 1234567 }) };
    window.__settingsScreenTest.setExtensionCatalogs({plugins:${JSON.stringify(catalog)}});
    window.__settingsScreenTest.selectPage('plugins');`);
  await waitFor(webContents, 'document.querySelector(".extension-catalog-section .plugin-install-count")?.textContent.includes("1,234,567")');
  const result = await run(`(() => {
    const row = name => [...document.querySelectorAll('.extension-catalog-section .extension-hub-row')]
      .find(el => el.querySelector('.extension-hub-row-title').textContent === name);
    const marker = '.plugin-install-count';
    const recommended = Boolean(document.querySelector('#extension-card-frontend-design')?.closest('article')?.querySelector(marker));
    const alias = row('Official Design')?.querySelector(marker)?.textContent.includes('1,234,567');
    const customHidden = Boolean(row('Other Design')) && !row('Other Design').querySelector(marker);
    const missingHidden = Boolean(row('Unlisted Plugin')) && !row('Unlisted Plugin').querySelector(marker);
    row('Official Design').querySelector('.extension-hub-row-open').click();
    return { recommended, alias, customHidden, missingHidden };
  })()`);
  await waitFor(webContents, 'Boolean(document.querySelector(".extension-plugin-hero .plugin-install-count"))');
  const detail = await run('document.querySelector(".extension-plugin-hero .plugin-install-count").textContent.includes("1,234,567")');
  return { ...result, detail };
}

async function runRecommendationCatalogSafetyScenario(window, webContents) {
  const run = expression => webContents.executeJavaScript(expression);
  const aliasCatalog = {
    marketplaces: [{ name: 'my-skills', source_json: JSON.stringify({ source: 'github', repo: 'anthropics/skills' }) }],
    installed: [{ id: 'document-skills@my-skills', name: 'document-skills' }], available: [], revisions: { user: 'a'.repeat(64) },
  };
  await run(`window.__settingsScreenTest.setExtensionCatalogs({plugins:${JSON.stringify(aliasCatalog)}})`);
  await showRecommendedSkills(webContents);
  await waitFor(webContents, 'Boolean(document.querySelector(".extension-skills-recommended"))');
  const installed = '[...document.querySelectorAll(".extension-skills-recommended article")].find(el => el.textContent.includes("Document Skills"))?.querySelector(".extension-hub-danger")?.textContent.includes("卸载")';
  await waitFor(webContents, installed);
  const aliasInstalled = await run(installed);
  const refreshed = await run('window.__settingsScreenTest.state().extensionCalls.some(call => call.domain === "plugin" && call.command.action === "get_catalog")');
  const conflict = { ...aliasCatalog, marketplaces: [{ name: 'anthropic-agent-skills', source_json: JSON.stringify({ source: 'github', repo: 'other/skills' }) }], installed: [{ id: 'document-skills@anthropic-agent-skills', name: 'document-skills' }] };
  await run(`window.__settingsScreenTest.setExtensionCatalogs({plugins:${JSON.stringify(conflict)}})`);
  await waitFor(webContents, `!(${installed})`);
  const differentSourceNotInstalled = await run(`!(${installed})`);
  await run('window.__settingsScreenTest.setExtensionCatalogs({plugins:null})');
  await waitFor(webContents, '!window.__settingsScreenTest.state().pluginCatalogReady');
  await run('[...document.querySelectorAll(".extension-skills-recommended article")].find(el => el.textContent.includes("Document Skills")).querySelector(".extension-hub-primary").click()');
  await waitFor(webContents, 'Boolean(document.querySelector(".extension-hub-toolbar-actions details"))');
  await run('document.querySelector(".extension-hub-toolbar-actions details summary").click()');
  await run('[...document.querySelectorAll(".extension-hub-toolbar-actions details button")].at(-1).click()');
  await waitFor(webContents, 'Boolean(document.querySelector(".extension-detail-dialog input"))');
  await run('window.__settingsScreenTest.setFieldValue(".extension-detail-dialog input", "my/own-plugins")');
  await run('window.__settingsScreenTest.setExtensionCatalogs({plugins:{installed:[],available:[],marketplaces:[],revisions:{user:"a".repeat(64)}}})');
  await waitFor(webContents, 'window.__settingsScreenTest.state().pluginCatalogReady');
  const retainedManualDraft = await run('document.querySelector(".extension-detail-dialog input")?.value === "my/own-plugins"');
  const setSource = (source) => run(`window.__settingsScreenTest.setFieldValue('.marketplace-add-dialog input', ${JSON.stringify(source)})`);
  const preview = () => run('document.querySelector(".marketplace-add-dialog form").requestSubmit()');
  await setSource('denied/marketplace');
  await preview();
  await waitFor(webContents, 'document.querySelector(".marketplace-add-dialog [role=alert]")?.textContent.includes("Marketplace source is blocked.")');
  const errorKeptSource = await run('document.querySelector(".marketplace-add-dialog input")?.value === "denied/marketplace"');

  window.setContentSize(360, 420);
  const longSource = `https://example.com/${'long-segment'.repeat(32)}/marketplace.json`;
  await setSource(longSource);
  await preview();
  await waitFor(webContents, 'Boolean(document.querySelector(".marketplace-add-review"))');
  const longSourceFits = await run(`(() => {
    const dialog = document.querySelector('.marketplace-add-dialog');
    const source = dialog.querySelector('dd');
    return dialog.matches(':modal') && source.textContent === ${JSON.stringify(longSource)}
      && source.scrollWidth <= source.clientWidth + 1 && dialog.scrollWidth <= dialog.clientWidth + 1;
  })()`);
  await webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  await webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  await waitFor(webContents, 'Boolean(document.querySelector(".marketplace-add-discard"))');
  const keepEditingFocused = await run('document.activeElement === document.querySelector(".marketplace-add-actions .extension-hub-primary")');
  await run('document.querySelector(".marketplace-add-actions .extension-hub-danger").click()');
  await waitFor(webContents, '!document.querySelector(".marketplace-add-dialog")');
  const restoredFocus = await run('document.activeElement === document.querySelector(".extension-hub-menu summary")');
  const noApplyOnCancel = await run('window.__settingsScreenTest.state().extensionCalls.every(({command}) => command.action !== "apply_operation")');
  await run(`window.__settingsScreenTest.setExtensionCatalogs({plugins:${JSON.stringify(aliasCatalog)}})`);
  await waitFor(webContents, 'Boolean(document.querySelector(".plugin-marketplace-list summary"))');
  await run('document.querySelector(".plugin-marketplace-list summary").click(); document.querySelector(".plugin-marketplace-list button").click()');
  const clickDialogButton = label => run(`(() => { const button = [...document.querySelectorAll('.extension-detail-dialog button')].find(el => el.textContent.trim() === ${JSON.stringify(label)}); if (!button) throw new Error('Marketplace button not found'); button.click(); })()`);
  await clickDialogButton('预检移除');
  await waitFor(webContents, 'document.querySelector(".extension-detail-dialog strong")?.textContent.includes("my-skills")');
  await clickDialogButton('移除市场');
  await waitFor(webContents, '!document.querySelector(".extension-detail-dialog")');
  const removed = await run('JSON.parse(window.__settingsScreenTest.state().extensionCalls.find(({command}) => command.action === "apply_operation").command.payload_json)');
  return { aliasInstalled, refreshed, differentSourceNotInstalled, retainedManualDraft, errorKeptSource, longSourceFits, keepEditingFocused, restoredFocus, noApplyOnCancel, removed };
}

async function main() {
  await app.whenReady();
  const scenario = process.env.LINGXI_SETTINGS_SCREEN_SCENARIO ?? 'layer-switcher';
  const withNativeTitlebar = ['window-chrome', 'tools-layout', 'extension-recommendations', 'extension-project-tabs', 'back-click'].includes(scenario);
  const window = new BrowserWindow({
    show: false, useContentSize: true, width: 1000, height: 720, webPreferences: { sandbox: true, backgroundThrottling: false },
    ...(withNativeTitlebar && process.platform === 'darwin' && {
      titleBarStyle: 'hiddenInset', titleBarOverlay: true, trafficLightPosition: { x: 14, y: 14 },
    }),
  });
  try {
    await window.loadURL(url);
    const { webContents } = window;
    if (scenario === 'customize' || scenario === 'skills-discard' || scenario === 'localization') await configureFixtureWindow(window);
    webContents.focus();
    // loadURL can resolve before the cold Vite renderer mounts. Give startup
    // its own budget without extending any settings or interaction checks.
    await waitFor(webContents, 'Boolean(window.__settingsScreenTest)', 30_000);
    // The fixture starts in zh-Hans. Its settings snapshot may precede the locale chunk.
    await waitFor(webContents, 'Boolean(window.__settingsScreenTest?.state().settingsSnapshotReady && document.querySelector(\'[role="dialog"][aria-label="设置"]\'))');
    if (withNativeTitlebar) await webContents.executeJavaScript(
      `window.lingxi = { ...window.lingxi, platform: ${JSON.stringify(process.platform)} }; void 0`,
    );
    const result = scenario === 'skills-discard' ? await runSkillsDiscardScenario(window, webContents)
      : scenario === 'skills-settings' ? await runSkillsSettingsScenario(window, webContents)
      : scenario === 'plugin-install-counts' ? await runPluginInstallCountsScenario(webContents)
      : scenario === 'recommendation-catalog-safety' ? await runRecommendationCatalogSafetyScenario(window, webContents)
      : scenario === 'extension-project-tabs' ? await runExtensionProjectTabs(window, webContents)
      : scenario === 'extension-recommendations' ? await runExtensionRecommendationsScenario(window, webContents)
      : scenario === 'localization' ? await runLocalizationScenario(window, webContents)
      : scenario === 'macos-editors' ? await runMacosEditors(window, webContents)
      : scenario === 'macos-controls' ? await runMacosControls(window, webContents)
      : scenario === 'tools-layout' ? await runToolsLayout(window, webContents)
      : scenario === 'macos-audit' ? await runMacosAudit(window, webContents)
      : scenario === 'connect-picker' ? await runConnectPicker(window, webContents)
      : scenario === 'usage' ? await runUsageScenario(window, webContents)
      : scenario === 'provider-region' ? await runProviderRegionScenario(window, webContents)
      : scenario === 'customize' ? await runCustomizeScenario(window, webContents)
      : scenario === 'configuration-navigation' ? await runConfigurationNavigation(window, webContents)
      : scenario === 'provider-session-isolation' ? await runProviderSessionIsolation(webContents)
      : scenario === 'custom-providers' ? await runCustomProvidersScenario(window, webContents)
      : scenario === 'visual-admin' ? await runVisualAdminScenario(window, webContents)
      : scenario === 'project-tabs' ? await runProjectTabsScenario(webContents)
      : scenario === 'layer-project' ? await runLayerProjectScenario(webContents)
      : scenario === 'no-engine-banner' ? await runNoEngineBannerScenario(webContents)
      : scenario === 'malformed-snapshot' ? await runMalformedSnapshotScenario(webContents)
      : scenario === 'session-loading-guard' ? await runSessionLoadingGuardScenario(webContents)
      : scenario === 'focus-trap' ? await runFocusTrapScenario(webContents)
      : scenario === 'back-click' ? await runBackClickScenario(webContents)
      : scenario === 'page-content' ? await runPageContentScenario(webContents)
      : scenario === 'window-chrome' ? await runWindowChromeScenario(window, webContents)
      : scenario === 'layer-reseed' ? await runLayerReseedScenario(webContents)
      : scenario === 'permission-rule-dispatch' ? await runPermissionRuleDispatchScenario(webContents)
      : scenario === 'remount-on-layer-switch' ? await runRemountOnLayerSwitchScenario(webContents)
      : await runLayerSwitcherScenario(webContents);
    return result;
  } finally {
    if (!window.isDestroyed()) {
      if (window.webContents.debugger.isAttached()) window.webContents.debugger.detach();
      window.destroy();
    }
  }
}

runSettingsFixture(app, main);
