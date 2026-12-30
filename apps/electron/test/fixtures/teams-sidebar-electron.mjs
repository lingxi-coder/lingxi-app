import { runSettingsFixture } from './settings-screen-process.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { app, BrowserWindow } from 'electron';
import { configureFixtureWindow } from './electron-test-environment.mjs';

const url = process.argv.find(arg => arg.startsWith('http://'));
const fixtureUrl = new URL(url);
assert.equal(fixtureUrl.hostname, '127.0.0.1');
assert.equal(fixtureUrl.pathname, '/teams-sidebar-fixture.html');
// Opt-in: a directory to leave screenshots of the window in, for looking at the result (light and dark, Teams and Bots).
const screenshots = process.env.TEAMS_E2E_SCREENSHOTS;
app.setPath('userData', process.env.LINGXI_TEST_USER_DATA);
async function main() {
await app.whenReady();
const win = new BrowserWindow({ show: false, width: 1280, height: 850, webPreferences: { sandbox: true, backgroundThrottling: false } });
const errors = [];
win.webContents.on('console-message', details => { if (details.level === 'error' || details.level === 3) errors.push(details.message); });
const run = script => {
  const current = new URL(win.webContents.getURL());
  assert.equal(current.origin + current.pathname, fixtureUrl.origin + fixtureUrl.pathname);
  return win.webContents.executeJavaScript(script);
};
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function wait(expression, tries = 300) {
  for (let i = 0; i < tries; i++) { if (await run(expression)) return; await delay(20); }
  throw new Error(`Timed out: ${expression}\n${await run('document.body.innerText')}`);
}
// The host display can clamp a hidden native window below the wide breakpoint.
// Fix the renderer viewport so both responsive layouts are tested on CI too.
async function setViewport(width, height) {
  win.setSize(width, height);
  await win.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await wait(`innerWidth === ${width} && innerHeight === ${height}`);
}
// A fresh renderer: the Teams commands a window keeps in IndexedDB (a message sent, say) must not follow it into the next one.
async function load(query = '') {
  // Stop the old renderer before clearing its stores. Otherwise its pending
  // sign-out and IndexedDB writes can race the fresh window's first read.
  if (win.webContents.getURL()) await win.loadURL('about:blank');
  await win.webContents.session.clearStorageData({ storages: ['indexdb', 'localstorage'] });
  await win.loadURL(`${url}${query}`);
}
const click = selector => run(`document.querySelector(${JSON.stringify(selector)}).click()`);
const press = selector => run(`(() => { const button = document.querySelector(${JSON.stringify(selector)}); button.focus(); button.click(); })()`);
async function clickAt(x, y) {
  const mouse = { x, y, button: 'left', clickCount: 1 };
  await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', ...mouse });
  await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', ...mouse });
}
const rail = name => `.desktop-nav-rail [aria-label="${name}"]`;
const railTeams = '.desktop-nav-rail .desktop-rail-teams';
const sidebar = '.teams-sidebar';
const row = id => `${sidebar} [data-row="${id}"]`;
const settingsDialog = 'dialog.tw-settings-dialog[open]';
const channelSettingsButton = '.teams-page .tw-channel-tools > button[aria-haspopup="dialog"]';
const detailsButton = '.desktop-window-toolbar .tw-head-actions [data-conversation-details]';
const drawer = '.teams-page aside.tw-drawer';
async function pickSettingsSection(page, title) {
  const match = `Array.from(document.querySelectorAll(${JSON.stringify(page + ' .tw-settings-nav button')})).find(button => button.textContent.trim() === ${JSON.stringify(title)} && button.getClientRects().length)`;
  await wait(match);
  await run(match + '.click()');
  await wait(match + '?.getAttribute("aria-current") === "page"');
}
const settingsPane = `${settingsDialog} .tw-settings-dialog-pane:not([hidden])`;
const teamSettings = `${settingsPane} [aria-label="Team settings"].tw-panel-settings:has(.tw-settings-nav)`;
const channelSettings = `${settingsPane} [aria-label="Channel settings"].tw-panel-settings:has(.tw-settings-nav)`;
const closeSettings = `${settingsDialog} > .tw-dialog-panel > .tw-dialog-heading button[aria-label="Close"]`;
const settingsSections = page => run(`Array.from(document.querySelectorAll(${JSON.stringify(page + ' .tw-settings-nav button')}), button => button.textContent.trim())`);
async function openTeamSettings() {
  await click(`${sidebar} .tw-switcher`);
  await wait(`document.querySelector('${sidebar} [role="menu"]')`);
  await run(`Array.from(document.querySelectorAll('${sidebar} [role="menuitem"]')).find(item => item.textContent.trim() === 'Team members & settings').click()`);
  await wait(`document.querySelector(${JSON.stringify(teamSettings)})`);
}
async function openChannelSettings() {
  await wait(`document.querySelector('${detailsButton}')`);
  assert.equal(await shown('.desktop-window-toolbar .tw-link-share, .desktop-window-toolbar [aria-label="Channel settings"]'), false);
  await press(detailsButton);
  await wait(`document.querySelector('${channelSettingsButton}')`);
  assert.equal(await shown(`${drawer} .tw-link-share`), true);
  await press(channelSettingsButton);
  await wait(`document.querySelector(${JSON.stringify(channelSettings)})`);
}
async function openChannelRowSettings() {
  assert.equal(await shown(`${row('chan-general')} + .tw-row-more`), false);
  await run(`document.querySelector('${row('chan-general')}').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))`);
  const menuItem = `Array.from(document.querySelectorAll('${sidebar} [role="menuitem"]')).find(item => item.textContent.trim() === 'Channel settings')`;
  await wait(menuItem);
  await run(menuItem + '.click()');
  await wait(`document.querySelector(${JSON.stringify(channelSettings)})`);
  assert.equal(await shown(drawer), false);
}
// The marked buttons of the rail; the Teams button is named with its unread count, which these checks are not about.
const marked = () => run(`Array.from(document.querySelectorAll('.desktop-nav-rail button[data-active]')).map(button => button.getAttribute('aria-label').replace(/^Teams, \\d+ unread$/, 'Teams'))`);
const shown = selector => run(`document.querySelector(${JSON.stringify(selector)})?.getClientRects().length > 0`);
const calls = () => run('window.fixtureCalls');
const writes = async () => (await calls()).filter(call => call[0] === 'updateSettings');
const menuAction = action => run(`window.applicationMenuAction(${JSON.stringify(action)})`);
const rows = () => run(`Array.from(document.querySelectorAll('${sidebar} [data-row]')).map(button => button.getAttribute('data-row'))`);
const setValue = (selector, value) => run(`(() => { const element = document.querySelector(${JSON.stringify(selector)}); Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value').set.call(element, ${JSON.stringify(value)}); element.dispatchEvent(new Event('input', { bubbles: true })); })()`);
const setEditor = (selector, value) => run(`(() => {
  const editor = document.querySelector(${JSON.stringify(selector)});
  editor.focus();
  editor.textContent = ${JSON.stringify(value)};
  editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
})()`);
async function checkDictation(selector) {
  const mic = '.tw-composer .tw-dictate';
  await wait(`document.querySelector('${mic}')`);
  await setEditor(selector, 'Before OLD after');
  await run(`(() => {
    const node = document.querySelector('${selector}').firstChild;
    getSelection().setBaseAndExtent(node, 7, node, 10);
  })()`);
  await click(mic);
  await wait(`document.querySelector('.tw-dictation canvas') && !document.querySelector('.tw-composer .tw-send')`);
  if (screenshots) {
    mkdirSync(screenshots, { recursive: true });
    await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    writeFileSync(join(screenshots, selector.includes('friends') ? 'dm-dictation.png' : 'channel-dictation.png'), (await win.webContents.capturePage()).toPNG());
  }
  await click('.tw-dictation button:last-child');
  await wait(`document.querySelector('${selector}').textContent === 'Before dictated after' && document.querySelector('${mic}')`);
  await click(mic);
  await wait(`document.querySelector('.tw-dictation canvas')`);
  await click('.tw-dictation button:first-child');
  await wait(`document.querySelector('${mic}')`);
  assert.equal(await run(`document.querySelector('${selector}').textContent`), 'Before dictated after');
  assert.ok(await shown('.tw-composer .tw-voice-composer button'), 'voice file recording remains accessible');
  await setEditor(selector, '');
}
async function assertDialogCentered(selector = 'dialog.tw-dialog[open]') {
  await wait(`document.querySelector(${JSON.stringify(selector)})?.getAnimations().every(animation => animation.playState === 'finished')`);
  const geometry = await run(`(() => {
    const dialog = document.querySelector(${JSON.stringify(selector)}), box = dialog.getBoundingClientRect();
    return { x: Math.abs(box.left + box.width / 2 - innerWidth / 2), y: Math.abs(box.top + box.height / 2 - innerHeight / 2),
      left: box.left, top: box.top, right: innerWidth - box.right, bottom: innerHeight - box.bottom,
      focusInside: dialog.contains(document.activeElement) };
  })()`);
  assert.ok(geometry.x <= 1 && geometry.y <= 1, `dialog must be centered in the window: ${JSON.stringify(geometry)}`);
  assert.ok(geometry.left >= 15 && geometry.right >= 15 && geometry.top >= 15 && geometry.bottom >= 15,
    `dialog must keep viewport margins: ${JSON.stringify(geometry)}`);
  assert.equal(geometry.focusInside, true, 'keyboard focus stays inside the modal');
}
const result = {};
try {
  if (process.env.LINGXI_TEST_TEAM_PICTURES === '1') {
    const bytes = readFileSync(new URL('../../../../assets/brand/lingxi-app-icon-source.png', import.meta.url));
    const png = JSON.stringify(bytes.toString('base64'));
    const sha = createHash('sha256').update(bytes).digest('hex');
    const snap = async name => {
      if (!screenshots) return;
      mkdirSync(screenshots, { recursive: true });
      writeFileSync(join(screenshots, name + '.png'), (await win.webContents.capturePage()).toPNG());
    };
    const header = () => run(`(() => {
      const box = selector => {
        const { x, y, width, height } = document.querySelector('.teams-sidebar ' + selector).getBoundingClientRect();
        return [x, y, width, height];
      };
      return { header: box('.tw-sidebar-head'), button: box('.tw-switcher'), name: box('.tw-switcher-name'),
        mark: box('.tw-team-mark'), glyph: document.querySelector('.tw-switcher .tw-team-mark > :is(svg, img)')
          ? box('.tw-team-mark > :is(svg, img)') : box('.tw-team-mark') };
    })()`);
    const picture = () => run(`(() => {
      const box = selector => {
        const rect = document.querySelector('.teams-conversation ' + selector)?.getBoundingClientRect();
        return rect ? [rect.width, rect.height] : null;
      };
      return { row: box('.tw-file, .tw-post-gallery'), frame: box('.tw-file-picture'), message: box('.tw-msg-main, .tw-post-main') };
    })()`);
    await load('?saved=teams&loading&theme=light&profileDelay&pictures');
    await configureFixtureWindow(win);
    await setViewport(1320, 860);
    await wait(`document.querySelector('.teams-sidebar .tw-team-placeholder')`);
    const initial = await header();
    await snap('team-initial');
    await run('window.finishTeams()');
    await wait(`document.querySelector('.tw-switcher-name')?.textContent.startsWith('LingXi')`);
    const initials = await header();
    assert.deepEqual(initials, initial);
    assert.equal(await run(`(() => { const name = document.querySelector('.tw-switcher-name'); return name.scrollWidth > name.clientWidth && name.title === name.textContent; })()`), true);
    await snap('team-initials');
    await run(`window.finishProfile(${png})`);
    await wait(`document.querySelector('.tw-switcher .tw-team-mark img')?.naturalWidth`);
    const loaded = await header();
    await run('window.finishConversations()');
    await wait(`document.querySelector('${row('chan-general')}')`);
    const readings = { initial, initials, loaded, images: [] };
    const dialogSize = () => run(`(() => {
      const { width, height } = document.querySelector('.tw-picture-dialog[open]').getBoundingClientRect();
      return [width, height];
    })()`);
    for (const [index, post] of [false, false, true, false].entries()) {
      const caption = index === 3 ? 'The new icon' : '';
      if (caption) await setViewport(640, 620);
      await run(`window.preparePicture(${bytes.length}, '${sha}', ${post}, '${caption}')`);
      await click(row('chan-general'));
      await wait(`window.finishPicture && document.querySelector('.tw-file, .tw-post-gallery')`);
      const pending = await picture();
      assert.equal(await shown('.tw-file-placeholder [role="status"]'), true);
      assert.equal(await shown('.tw-file-placeholder svg, .tw-file-picture [role="alert"], .tw-file-picture img'), false);
      assert.ok(pending.frame?.[0] > 100 && pending.frame[1] > 80);
      assert.equal(await shown('.tw-msg-bubble .tw-file-picture, .tw-msg-agent .tw-file-picture'), false);
      assert.equal(await shown('.tw-msg-bubble'), !!caption);
      assert.equal(await run(`document.querySelector('.tw-stream').scrollWidth === document.querySelector('.tw-stream').clientWidth`), true);
      await snap('picture-loading-' + index);
      let expanded;
      if (index === 1 || post) {
        await press('.tw-file-picture');
        await wait(`document.querySelector('.tw-picture-dialog[open] .tw-picture-view [role="status"]')`);
        expanded = await dialogSize();
      }
      await run(`window.finishPicture(${png})`);
      await wait(`document.querySelector('.tw-file-picture img')?.naturalWidth === 1024`);
      if (expanded) {
        await wait(`document.querySelector('.tw-picture-view img')?.naturalWidth === 1024`);
        assert.deepEqual(await dialogSize(), expanded);
        assert.deepEqual(await picture(), pending);
        await click('.tw-picture-dialog :is([aria-label="Close"], [data-autofocus])');
        await wait(`!document.querySelector('.tw-picture-dialog')`);
      }
      const decoded = await picture();
      await snap('picture-loaded-' + index);
      readings.images.push({ pending, decoded, expanded });
      if (!index) {
        await press(detailsButton);
        await wait(`document.querySelector('${drawer} .tw-channel-members')`);
        await snap('channel-sidebar');
        assert.deepEqual(await picture(), decoded);
        await press(detailsButton);
        await wait(`!document.querySelector('${drawer}')`);
      }
      await click(row('lunch-group'));
      await wait(`document.querySelector('${row('lunch-group')}[aria-current="page"]')`);
      assert.equal(await shown(`${row('lunch-group')} + .tw-row-more`), false);
      await wait(`!document.querySelector('.tw-file-picture') && document.querySelector('.tw-msg')`);
    }
    if (screenshots) writeFileSync(join(screenshots, 'dimensions.json'), JSON.stringify(readings, null, 2));
    assert.deepEqual(loaded, initial);
    assert.deepEqual(readings.images[0].decoded.frame, [320, 240]);
    assert.deepEqual(readings.images[0].decoded, readings.images[1].pending);
    for (const { pending, decoded } of readings.images) assert.deepEqual(decoded, pending);
    assert.deepEqual(errors, []);
    return { pictures: true };
  }
  if (process.env.LINGXI_TEST_TEAM_LOADING === '1') {
    const geometry = () => run(`(() => {
      const rect = selector => document.querySelector('.teams-sidebar ' + selector).getBoundingClientRect();
      return { footerGap: innerHeight - rect('.tw-sections').bottom, name: rect('.tw-switcher-name').left,
        teamHeight: rect('.tw-sidebar-head').height, switcher: rect('.tw-switcher').height,
        mark: ['x', 'y', 'width', 'height'].map(field => rect('.tw-team-mark')[field]),
        heading: rect('.tw-section-head').top, avatar: rect('.tw-row-lead').top,
        rowHeight: rect('.tw-row').height, nextHeading: rect('.tw-section:nth-child(2) .tw-section-head').top,
        rowWidth: rect('.tw-row').width };
    })()`);
    for (const theme of ['light', 'dark']) {
      await load(`?saved=teams&loading&theme=${theme}`);
      await configureFixtureWindow(win);
      await setViewport(1320, 860);
      await wait(`document.querySelector('.teams-conversation .tw-loading')?.textContent === 'Loading teams…'`);
      assert.equal(await run(`document.querySelectorAll('.teams-sidebar [role=status], .teams-page [role=status]').length`), 1);
      assert.deepEqual(await rows(), []);
      assert.equal(await run(`document.querySelector('.teams-sidebar').innerText.includes('Loading')`), false);
      if (theme === 'dark') {
        await run(`document.querySelector('.sidebar-resize-handle').dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))`);
        await wait(`document.querySelector('.sidebar-resize-handle').getAttribute('aria-valuenow') === '200'`);
      }
      const initial = await geometry();
      assert.ok(initial.footerGap >= 0 && initial.footerGap < 32, 'the list fills the sidebar');
      assert.equal(await shown('.tw-sidebar-services'), false);
      assert.equal(initial.teamHeight, 58);
      assert.deepEqual(initial.mark.slice(2), [24, 24]);
      assert.notEqual(await run(`getComputedStyle(document.querySelector('.tw-loading svg')).animationName`), 'none');
      if (screenshots) {
        mkdirSync(screenshots, { recursive: true });
        await run('document.fonts.ready.then(() => true)');
        await delay(200);
        writeFileSync(join(screenshots, `teams-loading-${theme}.png`), (await win.webContents.capturePage()).toPNG());
      }
      await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
      });
      assert.equal(await run(`getComputedStyle(document.querySelector('.tw-loading svg')).animationName`), 'none');
      await setViewport(760, 520);
      const compact = await geometry();
      assert.ok(compact.footerGap >= 0 && compact.footerGap < 32);
      assert.equal(await run(`document.querySelector('.tw-sections').scrollWidth === document.querySelector('.tw-sections').clientWidth`), true);
      await setViewport(1320, 860);
      await run('window.finishTeams()');
      await wait(`document.querySelector('.teams-conversation .tw-loading')?.textContent === 'Loading conversations…'`);
      assert.equal(await run(`document.querySelector('.tw-switcher-name').textContent`), 'Acme');
      assert.equal(await shown('.tw-top-connection[data-kind="connecting"]'), false);
      assert.deepEqual(await geometry(), initial);
      if (screenshots && theme === 'light') {
        writeFileSync(join(screenshots, 'teams-loading-conversations.png'), (await win.webContents.capturePage()).toPNG());
      }
      await run('window.finishConversations()');
      await wait(`document.querySelector('${row('chan-general')}')`);
      assert.equal(await shown('.tw-loading, .tw-placeholder'), false);
      assert.equal(await run(`document.querySelector('.teams-sidebar').textContent.includes('Bot services')`), false);
      assert.deepEqual(await geometry(), initial);
      await press(row('chan-general'));
      await wait(`document.querySelector('${row('chan-general')}')?.getAttribute('aria-current') === 'page'`);
      assert.deepEqual(await geometry(), initial);
    }
    // Keep the same origin and storage. The new renderer's list is blocked until finishTeams().
    await click(`${sidebar} .tw-switcher`);
    await wait(`document.querySelector('${sidebar} [role="menuitemradio"]')`);
    await run(`Array.from(document.querySelectorAll('${sidebar} [role="menuitemradio"]')).find(item => item.textContent.trim() === 'Beta').click()`);
    await wait(`document.querySelector('${row('chan-b')}')`);
    await win.loadURL(`${url}?saved=teams&theme=light&loading&warm`);
    await wait(`document.querySelector('.tw-switcher-name')?.textContent === 'Beta'
      && document.querySelector('.desktop-chat-topbar-slot h2')?.textContent === 'Beta'`);
    assert.deepEqual(await run('window.fixtureWatchedTeams()'), ['team-bbbb'], 'only the cached team starts its membership-gated listener');
    await run('window.finishConversations()');
    await wait(`document.querySelector('${row('chan-b')}')`);
    const preview = await geometry();
    assert.equal(await shown('.tw-section-head button'), false);
    await click(`${sidebar} .tw-switcher`);
    await wait(`document.querySelectorAll('${sidebar} [role="menuitemradio"]').length === 2`);
    assert.equal(await run(`document.querySelector('${sidebar} [role="menu"]').textContent.includes('Team members & settings')`), false);
    if (screenshots) {
      await delay(200);
      writeFileSync(join(screenshots, 'teams-loading-cached.png'), (await win.webContents.capturePage()).toPNG());
    }
    await run('window.finishTeams()');
    await wait(`document.querySelector('.teams-sidebar .tw-section-head button')`);
    await wait(`document.querySelector('${row('chan-b')}')`);
    assert.deepEqual(await geometry(), preview);
    assert.deepEqual(await run('window.fixtureWatchedTeams()'), ['team-bbbb']);
    await win.loadURL(`${url}?saved=teams&signedOut=1`);
    await wait(`document.querySelector('.teams-sidebar .workspace-sign-in') && !localStorage.getItem('teams.switcher.v1.demo-team-loading')`);
    assert.deepEqual(errors, []);
    return { teamLoading: true };
  }
  if (process.env.LINGXI_TEST_TOPBAR_DRAG === '1') {
    await load('?saved=teams');
    await configureFixtureWindow(win);
    await setViewport(1280, 850);
    await wait(`document.querySelector('${row('chan-general')}')`);
    await click(row('chan-general'));
    await wait(`document.querySelector('.desktop-chat-topbar-slot .tw-conv-identity-button') && document.querySelector('.desktop-chat-topbar-slot [data-conversation-details]')`);
    const topbarRegions = () => run(`(() => {
      const topbar = document.querySelector('.desktop-chat-topbar-slot');
      const title = topbar.querySelector('.tw-conv-identity-button').getBoundingClientRect();
      const actions = topbar.querySelector('.tw-head-actions').getBoundingClientRect();
      const region = element => getComputedStyle(element).getPropertyValue('-webkit-app-region');
      return {
        toolbar: region(topbar.closest('.desktop-window-toolbar')),
        slot: region(topbar),
        gap: actions.left - title.right,
        controls: Array.from(topbar.querySelectorAll('button, summary'), region),
      };
    })()`);
    const { toolbar, slot, gap, controls } = await topbarRegions();
    assert.equal(toolbar, 'drag');
    assert.notEqual(slot, 'no-drag', 'the content slot must not cancel the native toolbar drag region');
    assert.ok(gap >= 24, 'the title button must leave room to grab the topbar');
    assert.ok(controls.every(region => region === 'no-drag'), 'topbar controls must receive pointer input');
    await setViewport(900, 700);
    await run(`document.querySelector('.desktop-chat-topbar-slot .tw-conv-title h2').textContent = 'Project coordination and weekly delivery updates across teams'; void 0`);
    assert.ok((await topbarRegions()).gap >= 24, 'a long title in a narrow window must still leave a drag area');
    return { topbarDrag: true };
  }

  if (process.env.LINGXI_TEST_COLLABORATION_ROUTING === '1') {
    await load('?inbox=1&friends=1&collaborationRouting=1');
    await configureFixtureWindow(win);
    const home = '.desktop-rail-chats';
    const invite = 'dialog.tw-dialog[open]';
    const inboxRow = '[data-row-key="team:team-aaaa:chan-general"]';
    await wait(`window.deliverLink && document.querySelector('.desktop-inbox-panel') && !document.querySelector('.friends-sidebar')`);
    await run(`window.deliverLink('friend/add', { code: ${JSON.stringify('a'.repeat(32))} })`);
    await wait(`document.querySelector('.friends-sidebar ${invite}')?.textContent.includes('Morgan')`);
    await click(`${invite} [data-autofocus]`);
    assert.equal((await calls()).some(([kind, command]) => kind === 'friends' && command.action === 'redeem'), false);
    await click(home);
    await wait(`!document.querySelector('.friends-sidebar')`);
    await run(`window.deliverLink('friend/requests', {})`);
    await wait(`document.querySelector('.friends-sidebar [aria-labelledby="tw-friends-requests"]')?.textContent.includes('Casey')`);

    await click(home);
    await wait("document.querySelector('.desktop-inbox-panel')");
    assert.equal(await shown(inboxRow), false, 'a Team channel stays out of Private chats');
    assert.equal(await shown('[data-row-key="team:team-retired:chan-general"]'), false);
    await click(railTeams);
    await wait(`document.querySelector('${row('chan-general')}')`);
    await click(row('chan-general'));
    await wait(`document.querySelector('${row('chan-general')}[aria-current="page"]')`);
    assert.equal((await rows()).includes('older-team-chat'), false, 'the ordinary membership window omits this older room');
    await run(`window.deliverLink('team/chat', { team: 'team-aaaa', conversation: 'older-team-chat' })`);
    await wait(`document.querySelector('.teams-page') && document.querySelector('.desktop-window-toolbar')?.textContent.includes('Earlier planning')`);
    assert.deepEqual(errors, []);
    return { collaborationRouting: true };
  }
  if (process.env.LINGXI_TEST_TEAM_INVITE_INBOX === '1') {
    await load('?inbox=1');
    await configureFixtureWindow(win);
    await wait('window.deliverLink && !document.querySelector(".teams-sidebar")');
    const field = 'document.querySelector("dialog.tw-dialog[open] input")';
    for (const code of ['B'.repeat(32), 'C'.repeat(32)]) {
      await run(`window.deliverLink('team/join', { code: ${JSON.stringify(code)} })`);
      await wait(`${field}?.value === ${JSON.stringify(code)}`);
    }
    assert.ok(await run(`Boolean(document.querySelector(${JSON.stringify(sidebar)}))`), 'the Team link explicitly shows the Teams sidebar');
    assert.deepEqual((await calls()).filter(call => call[0] === 'execute' && call[1].action === 'join'), []);
    await click('dialog.tw-dialog[open] .tw-dialog-actions button[type="button"]');
    await wait('!document.querySelector("dialog.tw-dialog[open]")');
    await click('.desktop-rail-chats');
    for (const [conversation, code, title] of [['chan-general', 'D'.repeat(32), 'general'], ['chan-design', 'E'.repeat(32), 'design']]) {
      const target = { team: 'team-aaaa', conversation, code };
      await run(`window.deliverLink('team/join-channel', ${JSON.stringify(target)})`);
      await wait(`document.querySelector('dialog.tw-dialog[open] .tw-dialog-title')?.textContent === ${JSON.stringify(title)}`);
    }
    assert.deepEqual((await calls()).filter(([method, command]) => method === 'messages' && command.action === 'channelSettings' && command.request.op === 'join'), []);
    assert.deepEqual(errors, []);
    return { unifiedInboxTeamInvite: true };
  }
  if (process.env.LINGXI_TEST_TEAM_SETTINGS === '1') {
    await load('?saved=teams&theme=light&groupDm=1');
    await configureFixtureWindow(win);
    await setViewport(1280, 850);
    await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    const switcher = `${sidebar} .tw-switcher`;
    const nav = `${teamSettings} .tw-settings-nav`;
    const layout = `${teamSettings} .tw-settings-layout`;
    const inviteMember = `${teamSettings} .tw-team-invite-member`;
    const field = `${teamSettings} input[maxlength="80"]`;
    const editor = '.teams-conversation .tw-message-editor';
    await wait(`document.querySelector('${row('chan-general')}')`);
    const groupLead = `${row('dm-group')} .tw-row-lead .tw-avatar`;
    await wait(`document.querySelector('${groupLead}')`);
    assert.equal(await run(`document.querySelectorAll('${groupLead}').length`), 1);
    assert.equal(await run(`document.querySelector('${groupLead}').textContent`), 'DR');
    assert.equal(await run(`getComputedStyle(document.querySelector('${groupLead}')).borderRadius`), '50%');
    assert.equal(await run(`document.querySelector('${groupLead}').getBoundingClientRect().width`), 36);
    const sidebarWidth = () => run(`document.querySelector('${sidebar}').clientWidth`);
    const initialWidth = await sidebarWidth();
    await openTeamSettings();
    await wait(`document.querySelector(${JSON.stringify(settingsDialog)})?.matches(':modal')`);
    await assertDialogCentered(settingsDialog);
    assert.deepEqual(await settingsSections(teamSettings), ['General', 'Members & roles', 'Team channel directory', 'Invites', 'Assign channel duties', 'Data providers', 'Data settings', 'Bots']);
    assert.equal(await sidebarWidth(), initialWidth);
    await pickSettingsSection(teamSettings, 'Data settings');
    await wait(`document.querySelector('${teamSettings} .tw-team-data')?.textContent.includes('No datasets yet')`);
    await pickSettingsSection(teamSettings, 'Data providers');
    const addSource = `${teamSettings} .tw-team-data .tw-primary:enabled`;
    await wait(`document.querySelector('${addSource}')`);
    await press(addSource);
    const providerForm = '.tw-dsw-dialog[open] .tw-dp-form[data-adding]';
    await wait(`document.querySelector('${providerForm} input[type="password"]')`);
    for (const [width, height] of [[1280, 850], [480, 445]]) {
      await setViewport(width, height);
      await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      const result = await run(`(() => {
        const form = document.querySelector('${providerForm}');
        const scroller = form.querySelector('.tw-provider-scroll');
        const save = form.querySelector('button[type=submit]');
        const top = save.getBoundingClientRect().top;
        scroller.scrollTop = scroller.scrollHeight;
        return { fits: scroller.scrollWidth <= scroller.clientWidth + 1, pinned: top === save.getBoundingClientRect().top && top + save.offsetHeight <= innerHeight,
          scrolls: scroller.scrollTop > 0, radio: form.querySelectorAll('input[type=radio]').length };
      })()`);
      assert.ok(result.fits && result.pinned && result.radio === 2 && (height > 500 || result.scrolls), JSON.stringify(result));
      if (screenshots) { mkdirSync(screenshots, { recursive: true }); writeFileSync(join(screenshots, 'add-source-' + width + '.png'), (await win.webContents.capturePage()).toPNG()); }
    }
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    await wait(`!document.querySelector('${providerForm}') && document.querySelector('${teamSettings}')`);
    await setViewport(1280, 850);
    await pickSettingsSection(teamSettings, 'General');
    const columns = () => run(`getComputedStyle(document.querySelector('${layout}')).gridTemplateColumns.split(' ').length`);
    assert.equal(await columns(), 2);
    await run(`(() => {
      const field = document.querySelector(${JSON.stringify(field)});
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, 'Fieldwork Studio');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await pickSettingsSection(teamSettings, 'Members & roles');
    assert.equal(await run(`document.querySelector('${teamSettings} .tw-people .tw-settings-role').textContent`), 'Owner');
    if (screenshots) {
      mkdirSync(screenshots, { recursive: true });
      await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))');
      writeFileSync(join(screenshots, 'team-members-light.png'), (await win.webContents.capturePage()).toPNG());
    }
    await click(inviteMember);
    await wait(`document.querySelector(${JSON.stringify(nav + ' [aria-current=page]')})?.textContent === 'Invites'`);
    assert.equal(await run(`document.querySelector('${teamSettings} .tw-invites button[type="submit"]:enabled').textContent`), 'Create invite link');
    if (screenshots) writeFileSync(join(screenshots, 'team-invites.png'), (await win.webContents.capturePage()).toPNG());
    await pickSettingsSection(teamSettings, 'General');
    assert.equal(await run(`document.querySelector(${JSON.stringify(field)}).value`), 'Fieldwork Studio');
    await click(`${teamSettings} button[type="submit"]`);
    await wait(`document.querySelector('${sidebar} .tw-switcher-name')?.textContent === 'Fieldwork Studio'`);
    await wait(`document.querySelector(${JSON.stringify(teamSettings)})?.textContent.includes('Team settings saved.')`);
    if (screenshots) {
      mkdirSync(screenshots, { recursive: true });
      writeFileSync(join(screenshots, 'team-settings-desktop.png'), (await win.webContents.capturePage()).toPNG());
    }
    await click(closeSettings);
    await wait(`document.activeElement === document.querySelector('${switcher}')`);
    await openTeamSettings();
    await pickSettingsSection(teamSettings, 'Assign channel duties');
    await wait(`Boolean(document.querySelector('${teamSettings} .tw-settings-section select'))`);
    await pickSettingsSection(teamSettings, 'Team channel directory');
    const openChannel = `${teamSettings} button[aria-label="Open channel · general"]`;
    await wait(`document.querySelector(${JSON.stringify(openChannel)})`);
    await click(openChannel);
    await wait(`!document.querySelector('${settingsDialog}') && document.activeElement?.matches('${editor}')`);
    await run(`(() => {
      const node = document.querySelector('${editor}');
      node.focus();
      node.textContent = 'Draft from Electron';
      node.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
      window.settingsTestEditor = node;
    })()`);
    await openTeamSettings();
    assert.equal(await shown(detailsButton), true, 'the conversation toolbar remains visible behind the settings');
    assert.equal(await run(`(() => { document.querySelector('${editor}').focus(); return document.activeElement.closest('dialog')?.matches(':modal'); })()`), true);
    assert.equal(await run(`document.querySelector(${JSON.stringify(nav + ' [aria-current=page]')}).textContent`), 'General');
    await setViewport(600, 575);
    assert.equal(await columns(), 2);
    await assertDialogCentered(settingsDialog);
    assert.equal(await run(`(() => {
      const popup = document.querySelector('${settingsDialog}');
      const title = popup.querySelector('h1').getBoundingClientRect();
      const close = popup.querySelector('button[aria-label="Close"]').getBoundingClientRect();
      return close.right < title.left && getComputedStyle(popup.querySelector('.tw-dialog-panel')).transitionDuration === '0s';
    })()`), true, 'the close control leads the title and reduced motion skips the opening fade');
    await pickSettingsSection(teamSettings, 'Bots');
    await wait(`(() => {
      const rail = document.querySelector(${JSON.stringify(nav)});
      const item = rail.querySelector('[aria-current="page"]').getBoundingClientRect();
      const bounds = rail.getBoundingClientRect();
      return item.top >= bounds.top - 1 && item.bottom <= bounds.bottom + 1 && bounds.right <= document.querySelector('${teamSettings} .tw-settings-section').getBoundingClientRect().left + 1;
    })()`);
    await setViewport(1280, 850);
    await click(closeSettings);
    await wait(`document.activeElement === document.querySelector('${sidebar} .tw-switcher')`);
    assert.equal(await run(`document.querySelector('${editor}') === window.settingsTestEditor`), true);
    assert.equal(await run(`document.querySelector('${editor}').textContent`), 'Draft from Electron');
    await openChannelSettings();
    await assertDialogCentered(settingsDialog);
    assert.deepEqual(await settingsSections(channelSettings), ['General', 'Members', 'Edit duties', 'Visibility and join requests', 'Invite links', 'Posting', 'Bots']);
    assert.equal(await shown(teamSettings), false);
    assert.equal(await run(`document.querySelector(${JSON.stringify(channelSettings + ' h2')}).textContent`), 'General');
    for (const [section, field] of [
      ['Members', '.tw-channel-roster'], ['Visibility and join requests', 'input[type=radio]'],
      ['Invite links', 'form button[type=submit]'], ['Posting', 'select'], ['Bots', '.tw-channel-roster'],
    ]) {
      await pickSettingsSection(channelSettings, section);
      await wait(`Boolean(document.querySelector('${channelSettings} .tw-settings-section ${field}'))`);
      assert.equal(await run(`document.querySelector('${channelSettings} .tw-settings-heading h2').textContent`), section);
    }
    await pickSettingsSection(channelSettings, 'Edit duties');
    const roster = `${channelSettings} .tw-channel-roster`;
    const editBob = `${roster} [aria-label="Edit duties · Bob"]`;
    await wait(`document.querySelector(${JSON.stringify(editBob)})`);
    const toggleDuty = `${channelSettings} input[name="manageInvites"]`;
    const saveDuty = `${channelSettings} form button[type=submit]`;
    await click(editBob);
    await click(toggleDuty);
    await click(saveDuty);
    await wait(`document.querySelector(${JSON.stringify(editBob)})?.closest('li').querySelector('.tw-settings-role').textContent === 'Channel admin'`);
    if (screenshots) {
      await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      writeFileSync(join(screenshots, 'channel-roles-desktop.png'), (await win.webContents.capturePage()).toPNG());
    }
    await setViewport(600, 575);
    assert.equal(await run(`document.querySelector(${JSON.stringify(channelSettings)}).scrollWidth === document.querySelector(${JSON.stringify(channelSettings)}).clientWidth`), true);
    await click(editBob);
    assert.equal(await run(`document.querySelector(${JSON.stringify(toggleDuty)}).checked`), true);
    await click(toggleDuty);
    await click(saveDuty);
    await wait(`document.querySelector(${JSON.stringify(editBob)})?.closest('li').querySelector('.tw-settings-role').textContent === 'Member'`);
    await run(`document.querySelector(${JSON.stringify(editBob)}).focus()`);
    await win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    await wait(`!document.querySelector(${JSON.stringify(channelSettings)}) && document.activeElement === document.querySelector(${JSON.stringify(channelSettingsButton)})`);
    await load('?saved=teams&theme=light&channelAdmin=1&inbox=1');
    await wait(`document.querySelector(${JSON.stringify(row('chan-general'))})`);
    await click(row('chan-general'));
    await openChannelSettings();
    await assertDialogCentered(settingsDialog);
    const notifications = `${channelSettings} .tw-channel-field select`;
    await wait(`document.querySelector(${JSON.stringify(notifications)})?.value === 'all'`);
    await run(`(() => {
      const select = document.querySelector(${JSON.stringify(notifications)});
      select.value = 'none'; select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await wait(`window.fixtureCalls.some(([type, command]) => type === 'inbox' && command.action === 'preferences' && command.patch.notificationMode === 'none')`);
    assert.match(await run(`document.querySelector(${JSON.stringify(channelSettings)}).innerText`), /Leave channel/);
    assert.deepEqual(await settingsSections(channelSettings), ['General', 'Members', 'Posting', 'Bots']);
    await pickSettingsSection(channelSettings, 'Members');
    await wait(`document.querySelector(${JSON.stringify(channelSettings + ' .tw-channel-roster')})?.textContent.includes('Channel admin')`);
    await pickSettingsSection(channelSettings, 'Posting');
    const postingFields = `document.querySelector(${JSON.stringify(channelSettings + ' fieldset')})`;
    await wait(`${postingFields}?.disabled === false`);
    assert.equal(await run(`${postingFields}.disabled`), false);
    assert.doesNotMatch(await run(`document.querySelector(${JSON.stringify(channelSettings)}).innerText`), /Edit duties|Invite links/);

    await load('?saved=teams&theme=dark&friends=1');
    await wait(`document.querySelector('${row('chan-general')}')`);
    await openTeamSettings();
    await pickSettingsSection(teamSettings, 'Data providers');
    await wait(`document.querySelector('${addSource}')`);
    await press(addSource);
    await wait(`document.querySelector('${providerForm} input[type="password"]')`);
    await click(providerForm + ' input[type=radio]:not(:checked)');
    await wait(`document.querySelector('${providerForm} .tw-dp-plane p').textContent.includes('TLS')`);
    if (screenshots) {
      await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      writeFileSync(join(screenshots, 'add-source-dark.png'), (await win.webContents.capturePage()).toPNG());
    }
    await click(providerForm + ' .tw-dialog-actions button[type=button]');
    await pickSettingsSection(teamSettings, 'Members & roles');
    await wait(`document.querySelector('${inviteMember}:enabled')`);
    await setViewport(600, 700);
    assert.equal(await columns(), 2, 'the settings list stays on the left in a narrow window');
    assert.equal(await run(`document.querySelector('${layout}').scrollWidth <= document.querySelector('${layout}').clientWidth`), true);
    if (screenshots) {
      await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))');
      writeFileSync(join(screenshots, 'team-members-dark-narrow.png'), (await win.webContents.capturePage()).toPNG());
    }
    await run(`document.querySelector('${inviteMember}').focus()`);
    await click(inviteMember);
    const inviteDialog = 'dialog.tw-friend-dialog[open]';
    await wait(`document.querySelector('${inviteDialog} .tw-invite-picker li button')`);
    assert.equal(await run(`document.activeElement.matches('${inviteDialog} input[type=search]')`), true);
    assert.deepEqual(await run(`Array.from(document.querySelectorAll('${inviteDialog} .tw-invite-picker li b'), name => name.textContent)`), ['Dana']);
    await click(`${inviteDialog} .tw-invite-picker li button`);
    await wait(`document.querySelector('${inviteDialog} .tw-invite-picker li button')?.textContent === 'Invited'`);
    assert.deepEqual((await calls()).filter(([type]) => type === 'friends').map(([, { action, teamId, friendUid }]) => [action, teamId, friendUid]),
      [['offerTeam', 'team-aaaa', 'dana']]);
    await click(`${inviteDialog} .tw-dialog-actions button`);
    await wait(`document.activeElement?.matches('${inviteMember}')`);
    await run(`window.deliverLink('team/bot', { team: 'team-bbbb', bot: 'assistant-fixture' })`);
    await wait(`document.querySelector('${sidebar} .tw-switcher-name')?.textContent === 'Beta' &&
      document.querySelector(${JSON.stringify(nav + ' [aria-current=page]')})?.textContent === 'Bots'`);
    await menuAction('team-details');
    assert.equal(await shown(teamSettings), true, 'the details shortcut leaves the team settings window open');
    assert.deepEqual(await settingsSections(teamSettings), ['General', 'Members & roles', 'Team channel directory', 'Bots']);
    await click(closeSettings);
    await openTeamSettings();
    assert.deepEqual(await settingsSections(teamSettings), ['General', 'Members & roles', 'Team channel directory', 'Bots']);
    assert.equal(await shown(`${teamSettings} input[readonly]`), true);
    assert.deepEqual(errors, []);
    return { teamSettings: true };
  }

  if (process.env.LINGXI_TEST_BOT_PANEL === '1') {
    const head = '.desktop-window-toolbar .tw-conv-head';
    const editor = '.teams-conversation .tw-message-editor';
    const panel = drawer + ' .tw-bot-chat-panel';
    const capture = async name => {
      if (!screenshots) return;
      mkdirSync(screenshots, { recursive: true });
      await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      writeFileSync(join(screenshots, name + '.png'), (await win.webContents.capturePage()).toPNG());
    };
    for (const theme of ['light', 'dark']) {
      await load('?saved=teams&teamBotUi=1&botPanel=1&theme=' + theme);
      await configureFixtureWindow(win);
      await setViewport(1280, 850);
      await wait(`document.querySelector('${row('bot-chat')}')`);
      await click(row('bot-chat'));
      await wait(`document.querySelector('${head}')?.innerText.includes('Ready') && document.querySelector('.tw-stream')?.innerText.includes('Two design reviews')`);
      assert.equal(await run(`document.querySelectorAll('${head} button').length`), 1);
      assert.equal(await run(`document.querySelectorAll('${head} svg').length`), 1);
      assert.doesNotMatch(await run("document.querySelector('.tw-composer').innerText"), /Ready|Write operations|Wait and resume|remaining requests|delegation|Calendar/);
      assert.doesNotMatch(await run("document.querySelector('.tw-stream').innerText"), /Completed|Usage unavailable/);
      assert.equal(await shown('.tw-banner[role="alert"]'), false);
      await capture('bot-chat-' + theme);
      await setEditor(editor, 'Draft');
      await press(detailsButton);
      await wait(`document.querySelector('${panel} .tw-bot-prompts button')`);
      const contents = await run(`document.querySelector('${panel}').innerText`);
      for (const text of ['Wait for a reply', 'Not supported', 'Calendar', 'Schedules', 'Share link', 'Conversation settings']) assert.ok(contents.includes(text), text);
      assert.equal(await run(`document.querySelector('${detailsButton}').getAttribute('aria-expanded')`), 'true');
      await capture('bot-panel-' + theme);
      await run("Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async link => { window.copiedBotLink = link; } } })");
      await click(panel + ' .tw-link-share button');
      await wait("window.copiedBotLink && document.querySelector('.tw-link-share-status')?.textContent.includes('copied')");
      await click(panel + ' .tw-bot-chat-tools > button:first-child');
      await wait("document.querySelector('dialog[open] .tw-dialog-title')?.textContent === 'Schedules'");
      await click('dialog[open] .tw-dialog-heading button[aria-label="Close"]');
      await click(panel + ' button[aria-label="What Bots can use in this chat"]');
      await wait("document.querySelector('dialog[open] .tw-dialog-title')?.textContent === 'What Bots can use in this chat'");
      await run("Array.from(document.querySelectorAll('dialog[open] button')).find(button => button.textContent === 'Close').click()");
      await click(panel + ' button[aria-label="Conversation settings"]');
      await wait(`document.querySelector('${settingsDialog}')`);
      await click(closeSettings);
      await wait(`!document.querySelector('${settingsDialog}')`);
      await press(detailsButton);
      await wait(`!document.querySelector('${panel}')`);
      assert.equal(await run(`document.querySelector('${editor}').textContent`), 'Draft');
      await setViewport(600, 700);
      await press(detailsButton);
      await wait(`document.querySelector('${panel}') && document.querySelector('.tw-settings-underlay').inert`);
      await capture('bot-overlay-' + theme);
      await click(panel + ' .tw-bot-chat-tools > button:first-child');
      await wait("document.querySelector('dialog[open] .tw-dialog-title')?.textContent === 'Schedules'");
      await click('dialog[open] .tw-dialog-heading button[aria-label="Close"]');
      await wait(`document.querySelector('${panel}') && !document.querySelector('dialog[open]')`);
      await click(panel + ' .tw-bot-prompts button');
      await wait(`!document.querySelector('${panel}') && document.querySelector('${editor}').innerText.includes('Summarize the open questions')`);
      assert.match(await run(`document.querySelector('${editor}').innerText`), /^Draft/);
      assert.equal(await run("window.fixtureCalls.some(call => call[0] === 'messages' && call[1].operation === 'create')"), false);
    }
    assert.deepEqual(errors, []);
    return { botPanel: true };
  }
  if (process.env.LINGXI_TEST_BOT_DICTATION === '1') {
    const guide = '[data-testid="audio-setup-guide"]';
    const mic = '.tw-composer .tw-dictate';
    const audioCalls = async () => (await calls()).filter(([type]) => type === 'audio');
    for (const microphone of ['prompt', 'denied']) {
      await load(`?saved=teams&theme=light&microphone=${microphone}`);
      await configureFixtureWindow(win);
      await wait(`document.querySelector('${row('bot-chat')}')`);
      await click(row('bot-chat'));
      await wait(`document.querySelector('${mic}')`);
      assert.deepEqual(await audioCalls(), []);
      if (microphone === 'denied') {
        await click(mic);
        await wait(`document.querySelector('${guide}')`);
        assert.deepEqual(await audioCalls(), []);
        await run(`window.grantMicrophone(); window.dispatchEvent(new Event('focus'))`);
        await wait(`!document.querySelector('${guide}')`);
        assert.deepEqual(await audioCalls(), [], 'returning to the window must not start capture');
      }
      await checkDictation('.teams-conversation .tw-message-editor');
      assert.deepEqual(await audioCalls(), [['audio', 'listen'], ['audio', 'listen']]);
      assert.equal(await shown(guide), false);
    }
    assert.deepEqual(errors, []);
    return { dictation: true };
  }
  if (process.env.LINGXI_TEST_TEAM_BOT_UI === '1') {
    await load('?saved=teams&theme=light&teamBotUi=1');
    await configureFixtureWindow(win);
    await setViewport(1280, 850);
    await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await wait(`document.querySelector('${row('chan-general')}')`);
    const botChat = row('bot-chat');
    const cardAvatar = selector => run(`document.querySelector('${selector} img[data-agent-avatar]')?.dataset.agentAvatar`);
    const cardRadius = selector => run(`getComputedStyle(document.querySelector('${selector}')).borderTopLeftRadius`);
    await wait(`document.querySelector('${botChat} img[data-agent-avatar]')`);
    const sharedAvatar = await cardAvatar(botChat);
    assert.ok(sharedAvatar, 'the Bot chat uses the published Bot avatar');
    await click(row('chan-general'));
    const composerFocusInput = '.teams-conversation .tw-message-editor';
    await wait(`document.querySelector('${composerFocusInput}')`);
    await run(`document.querySelector('${row('chan-general')}').focus()`);
    const editorBackground = () => run(`(() => {
      const style = getComputedStyle(document.querySelector('${composerFocusInput}'));
      return [style.backgroundColor, style.backgroundImage];
    })()`);
    const idleBackground = await editorBackground();
    const idleSurface = await run(`getComputedStyle(document.querySelector('.tw-compose-box')).getPropertyValue('--composer-surface')`);
    await run(`document.querySelector('${composerFocusInput}').focus()`);
    assert.equal(await run(`document.querySelector('${composerFocusInput}').matches(':focus-visible')`), true);
    assert.deepEqual(await editorBackground(), idleBackground, 'focusing the composer adds no background');
    assert.notEqual(await run(`getComputedStyle(document.querySelector('.tw-compose-box')).getPropertyValue('--composer-surface')`), idleSurface, 'the composer surface indicates focus');
    await openTeamSettings();
    await pickSettingsSection(teamSettings, 'Bots');
    const botRow = `${teamSettings} .tw-team-bot-row[aria-label="Fixture Bot"]`;
    const botDetails = `${settingsDialog} dialog.tw-dialog[open]`;
    const botPanel = `${teamSettings} .tw-team-bot-settings`;
    await wait(`document.querySelector('${botRow}')`);
    assert.equal(await run(`document.querySelectorAll('${botPanel} .team-bot-grid .tw-team-bot-row').length`), 3, 'each Bot opens its details');
    assert.equal(await run(`document.querySelectorAll('${botPanel} .tw-add-local-bot').length`), 1, 'adding a local Bot is separate from opening a published Bot');
    assert.doesNotMatch(await run(`document.querySelector('${botPanel}').innerText`), /Studio Mac|Design Mac mini|Maintainer|Message Bot|Publish a Desktop Bot|Find Bots|This Mac/);
    assert.equal(await run(`document.querySelectorAll('${botPanel} .tw-team-bot-remove:disabled').length`), 2);
    const addBot = `${botPanel} .tw-add-local-bot`, wizard = `${botPanel} dialog.tw-add-bot-dialog[open]`;
    await run(`document.querySelector('${addBot}').focus()`);
    await click(addBot);
    await wait(`document.querySelector('${wizard} select option[value="local-trip"]')`);
    await assertDialogCentered(wizard);
    assert.equal(await run(`document.querySelector('${wizard}').matches(':modal')`), true);
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    await wait(`!document.querySelector('${wizard}') && document.activeElement?.matches('${addBot}')`);
    await click(addBot);
    await wait(`document.querySelector('${wizard} select option[value="local-trip"]')`);
    await run(`(() => { const field = document.querySelector('${wizard} select'); field.value = 'local-trip'; field.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await wait(`document.querySelector('${wizard} textarea')`);
    await setValue(`${wizard} textarea`, 'Plan trips');
    await click(`${wizard} fieldset .team-party input`);
    await click(`${wizard} form > .tw-primary`);
    const review = `${botPanel} dialog[open]:not(.tw-add-bot-dialog)`;
    await wait(`document.querySelector('${review} .tw-primary:disabled')`);
    assert.equal((await calls()).some(call => call[0] === 'publishLocalBot'), false);
    await click(`${review} .team-party input`);
    await click(`${review} .tw-primary`);
    const trip = `${botPanel} .tw-team-bot-row[aria-label="Trip planner"]`;
    await wait(`document.querySelector('${trip}') && !document.querySelector('${wizard}')`);
    assert.equal((await calls()).find(call => call[0] === 'publishLocalBot')[1].role, 'Plan trips');
    assert.equal(await cardAvatar(botRow), sharedAvatar, 'settings uses the same Bot avatar as the Bot chat');
    const sharedRadius = await cardRadius(`${teamSettings} .team-bot-grid`);
    await run(`document.querySelector('${botRow}').focus()`);
    const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
    await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { ...enter, type: 'keyDown', text: '\r' });
    await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { ...enter, type: 'keyUp' });
    await wait(`document.querySelector('${botDetails}')`);
    await assertDialogCentered(botDetails);
    assert.match(await run(`document.querySelector('${botDetails}').innerText`), /Fixture Bot[\s\S]*Studio Mac · macOS[\s\S]*Message Bot/);
    assert.equal(await run('document.activeElement?.getAttribute("aria-label")'), 'Close');
    if (screenshots) {
      mkdirSync(screenshots, { recursive: true });
      writeFileSync(join(screenshots, 'team-bot-details.png'), (await win.webContents.capturePage()).toPNG());
    }
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    await wait(`!document.querySelector('${botDetails}') && document.activeElement?.matches('${botRow}')`);
    await click(`${teamSettings} .tw-team-bot-row[aria-label="Design review"]`);
    await wait(`document.querySelector('${botDetails} .tw-dialog-title')?.textContent === 'Design review'`);
    assert.match(await run(`document.querySelector('${botDetails}').innerText`), /Design Mac mini · macOS/);
    assert.equal(await shown(`${botDetails} .tw-bot-delete`), false);
    await click(`${botDetails} button[aria-label="Close"]`);

    if (screenshots) {
      mkdirSync(screenshots, { recursive: true });
      await run(`document.querySelector('${composerFocusInput}').focus()`);
      await run(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))`);
      writeFileSync(join(screenshots, 'team-bot-settings.png'), (await win.webContents.capturePage()).toPNG());
    }
    await setViewport(600, 700);
    await wait(`getComputedStyle(document.querySelector('${teamSettings} .tw-settings-layout')).gridTemplateColumns.split(' ').length === 2`);
    assert.equal(await run(`document.querySelector('${botRow}').scrollWidth <= document.querySelector('${botRow}').clientWidth`), true, 'the Bot row fits the narrow settings page');
    await click(botRow);
    await wait(`document.querySelector('${botDetails}')`);
    const botConfirmation = `${settingsDialog} dialog[open][role="alertdialog"]`;
    await click(`${botDetails} .tw-bot-delete`);
    await wait(`document.activeElement?.textContent === 'Cancel'`);
    await click(`${botConfirmation} [data-autofocus]`);
    assert.equal((await calls()).some(call => call[1]?.action === 'deleteSharedBot'), false);
    await click(`${botDetails} button[aria-label="Close"]`);
    await click(`${botRow} + .tw-team-bot-remove`);
    await wait(`document.activeElement?.textContent === 'Cancel'`);
    await click(`${botConfirmation} .tw-danger-btn`);
    await wait(`!document.querySelector('${botRow}') && document.querySelectorAll('${botPanel} .tw-team-bot-row').length === 3 && !document.querySelector('${botDetails}')`);
    assert.deepEqual((await calls()).find(call => call[1]?.action === 'deleteSharedBot')[1].payload,
      { sharedBotId: 'assistant-fixture', expectedRevision: 1 });
    await click(closeSettings);
    await setViewport(1280, 850);
    await click(rail('Bots'));
    const personalCard = '.bots-page .bots-card';
    await wait(`document.querySelector('${personalCard} .bot-card-name')`);
    assert.ok(await cardAvatar(personalCard), 'personal cards use the same avatar tile with local art');
    assert.equal(await cardRadius(personalCard), sharedRadius, 'personal and shared Bots use the same card radius');
    if (screenshots) {
      await run(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))`);
      writeFileSync(join(screenshots, 'personal-bots.png'), (await win.webContents.capturePage()).toPNG());
    }
    await click(personalCard);
    await wait(`document.querySelector('.bots-settings-dialog[open] .tw-dialog-heading-text p')`);
    assert.deepEqual(errors, []);
    return { teamBotUi: true };
  }

  if (process.env.LINGXI_TEST_FRIEND_SETTINGS === '1') {
    await load('?saved=teams&theme=dark&friends=1');
    await configureFixtureWindow(win);
    await setViewport(1150, 760);
    const capture = async (name, selector) => {
      await assertDialogCentered(selector);
      if (screenshots) {
        mkdirSync(screenshots, { recursive: true });
        await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
        writeFileSync(join(screenshots, name), (await win.webContents.capturePage()).toPNG());
      }
    };
    const groupRow = row('lunch-group');
    await wait(`document.querySelector(${JSON.stringify(groupRow)})`);
    await click(groupRow);
    await wait(`document.querySelector('${groupRow}[aria-current="page"]')`);
    assert.equal(await shown('.desktop-window-toolbar .tw-link-share, .desktop-window-toolbar [aria-label="Conversation settings"]'), false);
    assert.equal(await shown(`${groupRow} + .tw-row-more`), false);
    await wait(`document.querySelector('${detailsButton}')`);
    await press(detailsButton);
    await wait(`document.querySelector('${drawer} .tw-link-share')`);
    assert.equal(await shown(`${drawer} .tw-channel-tools button[aria-haspopup="dialog"]`), true);
    // Move to the row in the same task as dismissal, before the drawer's
    // deferred focus restoration can run. A later frame must respect the move.
    await run(`(() => {
      const trigger = document.querySelector('${detailsButton}');
      trigger.focus();
      trigger.click();
      document.querySelector(${JSON.stringify(groupRow)}).focus();
    })()`);
    await wait(`!document.querySelector('${drawer}')`);
    await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    assert.equal(await run(`document.activeElement?.matches(${JSON.stringify(groupRow)})`), true, 'closing details must not steal focus back from the conversation row');
    await run(`document.activeElement.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))`);
    await wait(`document.querySelector('${sidebar} [role="menuitem"]')`);
    assert.equal(await run(`document.querySelector('${sidebar} [role="menuitem"]').textContent.trim()`), 'Conversation settings');
    await click(`${sidebar} [role="menuitem"]`);
    await capture('team-group-settings-dark.png', settingsDialog);
    assert.equal(await run(`document.querySelector('${settingsDialog} .tw-dialog-heading-text p').textContent`), 'Lunch group');
    assert.match(await run(`document.querySelector('${settingsDialog} .tw-people').textContent`), /Bob/);
    assert.equal(await shown(teamSettings), false);
    assert.equal(await shown(`${settingsDialog} [role="tablist"]`), false);
    await click(closeSettings);
    await wait(`document.activeElement?.matches(${JSON.stringify(groupRow)})`);
    await openTeamSettings();
    assert.equal(await run(`document.querySelector('${settingsDialog} .tw-dialog-title').textContent`), 'Team settings');
    assert.equal(await shown(`${settingsDialog} [role="tablist"]`), false, 'the Team dialog stays scoped when a group is selected');
    assert.equal(await shown(`${settingsDialog} .tw-settings-dialog-members`), false);
    await click(closeSettings);

    await click(rail('Friends'));
    const friend = '.friends-sidebar [data-row="bob"]';
    await wait(`document.querySelector(${JSON.stringify(friend)})`);
    await click(friend);
    const editor = '.friends-page .tw-message-editor';
    await wait(`document.querySelector('${editor}')`);
    await checkDictation(editor);
    await setEditor(editor, 'Draft for the review');
    const settings = '.desktop-window-toolbar button[aria-label="Conversation settings"][aria-haspopup="dialog"]';
    const dialog = 'dialog.tw-friend-dialog[open]';
    await press(settings);
    await capture('friend-dm-settings-dark.png', dialog);
    const block = await run(`(() => {
      const button = Array.from(document.querySelectorAll('${dialog} .tw-friend-settings-actions button')).find(button => button.textContent.trim() === 'Block');
      const box = button.getBoundingClientRect();
      return [box.x + box.width / 2, box.y + box.height / 2];
    })()`);
    await clickAt(...block);
    await wait(`document.querySelector('dialog[role="alertdialog"][open]')`);
    assert.equal(await run('document.activeElement.textContent'), 'Cancel');
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    await wait(`!document.querySelector('dialog[role="alertdialog"][open]') && document.querySelector('${dialog}')`);
    await click(`${dialog} button[aria-label="Close"]`);
    await wait(`document.activeElement?.matches(${JSON.stringify(settings)})`);

    const add = '.friends-sidebar .tw-sidebar-head button.tw-primary';
    const search = `${dialog} input[type="search"]`;
    await press(add);
    await wait(`document.activeElement?.matches(${JSON.stringify(search)})`);
    assert.equal(await run(`document.querySelector('${editor}').textContent`), 'Draft for the review');
    await run(`Promise.all(document.querySelector('${dialog} .tw-dialog-panel').getAnimations().map(animation => animation.finished)).then(() => true)`);
    await capture('add-friend-empty-dark.png', dialog);
    const fieldTop = () => run(`document.querySelector('${search}').getBoundingClientRect().top`);
    const initialTop = await fieldTop();
    await setValue(search, 'ca');
    await wait(`document.querySelector('${dialog} .tw-friend-search-hint')`);
    assert.equal(await fieldTop(), initialTop);
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    await wait(`document.activeElement?.matches('${search}') && !document.activeElement.value`);
    await setValue(search, 'casey');
    await wait(`document.querySelector('${dialog} .tw-friend-results')?.textContent.includes('@casey_design')`);
    const searchLayout = await run(`(() => {
      const popup = document.querySelector('${dialog}');
      const result = popup.querySelector('.tw-friend-results button');
      const bounds = popup.getBoundingClientRect();
      const row = result.getBoundingClientRect();
      return { height: bounds.height, bottom: bounds.bottom, rowBottom: row.bottom, rowHeight: row.height,
        centerOffset: Math.abs(bounds.left + bounds.width / 2 - innerWidth / 2), bottomMargin: innerHeight - bounds.bottom };
    })()`);
    assert.ok(searchLayout.height < 320 && searchLayout.rowBottom <= searchLayout.bottom && searchLayout.rowHeight >= 44,
      `a single result fits in the compact discovery window: ${JSON.stringify(searchLayout)}`);
    assert.ok(searchLayout.centerOffset <= 1 && searchLayout.bottomMargin >= 15);
    assert.ok(await run(`document.activeElement.matches('${search}')`));
    assert.equal(await fieldTop(), initialTop, 'results grow below the focused search field');
    if (screenshots) writeFileSync(join(screenshots, 'add-friend-results-dark.png'), (await win.webContents.capturePage()).toPNG());
    await click(`${dialog} .tw-friend-results button`);
    await setValue(`${dialog} textarea`, 'See you at the review');
    await click(`${dialog} .tw-lookup-actions button.tw-primary`);
    const toast = '.friend-request-notice[role="status"] .friend-request-toast';
    await wait(`document.querySelector('${toast}')?.textContent.includes('Friend request sent to Casey')`);
    assert.ok(await shown(toast));
    if (screenshots) {
      await run(`Promise.all(document.querySelector('${toast}').getAnimations().map(animation => animation.finished)).then(() => true)`);
      writeFileSync(join(screenshots, 'friend-request-toast-dark.png'), (await win.webContents.capturePage()).toPNG());
    }
    assert.ok((await calls()).some(([type, command]) => type === 'friends' && command.action === 'request' && command.note === 'See you at the review'));
    await wait(`!document.querySelector('${dialog}') && document.activeElement?.matches(${JSON.stringify(add)})`);
    await wait(`!document.querySelector('${toast}')`);
    assert.equal(await run(`document.querySelector('${editor}').textContent`), 'Draft for the review');
    assert.deepEqual(errors, []);
    return { friendSettings: true };
  }

  if (process.env.LINGXI_TEST_TEAMS_RESTORE === '1') {
    const query = '?saved=teams';
    await load(query);
    const empty = '.teams-page .tw-conv-empty h2';
    const memberHome = '.teams-page .tw-member-home';
    const key = 'lingxi.teams.last-conversation.v1:demo-team-loading:alice';
    const expectEmpty = async title => {
      await wait(`document.querySelector('${empty}')?.textContent === '${title}'`);
      assert.equal(await shown(memberHome), false);
    };
    const expectConversation = async id => {
      await wait(`document.querySelector('${row(id)}[aria-current="page"]') && document.querySelector('.teams-page .tw-message-editor')`);
      assert.equal(await shown(memberHome), false);
    };
    await expectEmpty('Choose a conversation');
    for (const id of ['chan-general', 'lunch-group', 'bot-chat']) {
      await click(row(id));
      await expectConversation(id);
      await wait(`JSON.parse(localStorage.getItem('${key}'))?.conversationId === '${id}'`);
      await win.loadURL(`${url}${query}`);
      await expectConversation(id);
    }
    await click(`${sidebar} .tw-switcher`);
    await click(`${sidebar} [role="menuitemradio"][aria-checked="false"]`);
    await expectEmpty('Choose a conversation');
    await click(row('chan-b'));
    await expectConversation('chan-b');
    await wait(`JSON.parse(localStorage.getItem('${key}'))?.teamId === 'team-bbbb'`);
    await win.loadURL(`${url}${query}`);
    await expectConversation('chan-b');
    for (const [generation, conversationId] of [[2, 'removed-channel'], [1, 'chan-b'], [2, 'bad/id']]) {
      const saved = JSON.stringify({ teamId: 'team-bbbb', generation, conversationId });
      await run(`localStorage.setItem('${key}', ${JSON.stringify(saved)})`);
      await win.loadURL(`${url}${query}`);
      await expectEmpty('Choose a conversation');
      assert.equal(await shown(`${sidebar} [data-row][aria-current="page"]`), false);
    }
    await win.loadURL(`${url}${query}&signedOut=1`);
    await wait(`document.querySelector('.teams-sidebar .workspace-sign-in') && !localStorage.getItem('${key}')`);
    assert.deepEqual(errors, []);
    return { teamsRestore: true };
  }

  // This is a first visit with no saved data. Keep the sign-out and restore
  // checks above on the same profile, then start this case in its own process.
  if (process.env.LINGXI_TEST_TEAMS_EMPTY === '1') {
    await load('?saved=teams&emptyConversations=1');
    await wait(`document.querySelector('.teams-page .tw-conv-empty h2')?.textContent === 'No conversations yet'`);
    assert.equal(await shown('.teams-page .tw-member-home'), false);
    assert.deepEqual(await rows(), []);
    assert.deepEqual(errors, []);
    return { teamsEmpty: true };
  }

  // This fixture has no Inbox preload. The Teams rail reports the selected team's unread directory.
  // The unified Inbox fixture covers the account-wide Chats badge across sources.
  await load();
  await configureFixtureWindow(win);
  await setViewport(1280, 850);
  await wait(`document.querySelector('${railTeams}[aria-label="Teams, 4 unread"]')`);
  assert.equal(await run(`document.querySelector('${railTeams} .desktop-rail-count').textContent`), '4');
  assert.deepEqual(await run('window.fixtureWatchedTeams()'), ['team-aaaa'], 'no directory listener for the unselected team');
  assert.equal(await run(`document.querySelector('${railTeams} .desktop-rail-count').getAttribute('aria-hidden')`), 'true', 'the digits are not read out as well');
  assert.equal(await run(`document.querySelector('${railTeams}').title`), 'Teams, 4 unread');
  assert.deepEqual(await run(`Array.from(document.querySelectorAll('.desktop-nav-rail button:not(.sidebar-account-menu button)')).map(button => button.getAttribute('aria-label'))`),
    ['Private chats', 'AI', 'Bots', 'Teams, 4 unread', 'Friends', 'Apps', 'Datasets', 'Scheduled tasks', 'Review changes', 'Alice']);
  assert.equal(await run(`Array.from(document.querySelectorAll('.sidebar-account-menu button'))
    .some(button => button.textContent.trim().startsWith('Settings'))`), true, 'Settings is available under the account');
  assert.deepEqual(await run(`Array.from(document.querySelectorAll('.desktop-window-toolbar button'))
    .map(button => button.textContent.trim()).filter(label => label === 'Datasets' || label === 'Data sources')`), []);
  result.railBadge = true;

  // Teams mode: the workspace's own sidebar, the Teams page beside it, and the mode saved.
  await click(railTeams);
  await wait(`document.querySelectorAll('${sidebar} [data-row]').length === 4`);
  await wait(`document.querySelector('.teams-conversation .tw-conv-empty h2')?.textContent === 'Choose a conversation'`);
  assert.equal(await run(`document.querySelectorAll('.tw-member-home, ${sidebar} .tw-home, .desktop-window-toolbar [data-team-settings-home]').length`), 0);
  assert.equal(await shown('.desktop-window-toolbar .tw-team-home-heading .tw-team-mark'), true);
  assert.deepEqual(await marked(), ['Teams']);
  assert.equal(await run(`document.querySelector('${sidebar} .tw-switcher-name').textContent`), 'Acme');
  assert.deepEqual(await run(`Array.from(document.querySelectorAll('${sidebar} h3')).map(heading => heading.textContent)`), ['Channels', 'Group chats', 'Bot chats']);
  const addButtons = `${sidebar} .tw-section-head button`;
  const visibleAdds = () => run(`Array.from(document.querySelectorAll('${addButtons}'), button => getComputedStyle(button).opacity)`);
  const movePointer = (x, y) => win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  const hoverOnly = await run("matchMedia('(hover: hover) and (pointer: fine) and (not (any-pointer: coarse))').matches");
  const idleAdds = Array(3).fill(hoverOnly ? '0' : '1');
  await movePointer(900, 400);
  assert.deepEqual(await visibleAdds(), idleAdds);
  for (const index of [0, 1, 2]) {
    const expected = [...idleAdds];
    expected[index] = '1';
    const heading = `document.querySelectorAll('${sidebar} .tw-section-head')[${index}]`;
    if (hoverOnly) {
      const { x, y } = await run(`${heading}.getBoundingClientRect().toJSON()`);
      await movePointer(x + 12, y + 16);
      await wait(`${heading}.matches(':hover')`);
      assert.deepEqual(await visibleAdds(), expected);
      await movePointer(900, 400);
      await wait(`!${heading}.matches(':hover')`);
      assert.deepEqual(await visibleAdds(), idleAdds);
    }
    await run(`${heading}.querySelector('button').focus()`);
    assert.deepEqual(await visibleAdds(), expected);
    const title = await run('document.activeElement.title');
    await run('document.activeElement.click()');
    await wait(`document.querySelector('dialog.tw-dialog[open] .tw-dialog-title')?.textContent === ${JSON.stringify(title)}`);
    await run("document.querySelector('dialog.tw-dialog[open]').requestClose()");
    await wait(`!document.querySelector('dialog.tw-dialog[open]')`);
    await run('document.activeElement.blur()');
  }
  assert.deepEqual(await visibleAdds(), idleAdds);
  assert.deepEqual(await rows(), ['chan-general', 'chan-design', 'lunch-group', 'bot-chat']);
  assert.deepEqual(await run(`Array.from(document.querySelectorAll('${sidebar} .tw-row-excerpt'), excerpt =>
    [excerpt.querySelector('.tw-row-byline')?.textContent, excerpt.querySelector('.tw-row-preview').textContent])`),
    [['Bob', 'Ship it'], ['Bob', 'Mockups are in the folder'], ['You', 'Lunch?'], [undefined, 'Done: the summary is ready']]);
  assert.equal(await run(`Boolean(document.querySelector('${row('chan-general')}').closest('.tw-row').querySelector('[role="img"][aria-label="4 unread"]'))`), true, 'the unread count of the row');
  assert.equal(await run(`Boolean(document.querySelector('${row('bot-chat')} .tw-avatar-custom img'))`), true, 'a Bot wears its avatar');
  await run("document.documentElement.style.fontSize = '32px'");
  await wait(`(() => {
    const item = document.querySelector('${row('chan-general')}');
    const title = item.querySelector('strong').getBoundingClientRect();
    const time = item.querySelector('time').getBoundingClientRect();
    return title.width > 100 && time.top >= title.bottom - 1 && item.scrollWidth === item.clientWidth;
  })()`);
  await run("document.documentElement.style.fontSize = ''");
  assert.equal(await run(`Boolean(document.querySelector('.sidebar-new-chat'))`), false, 'the projects belong to their own view');
  assert.deepEqual((await writes()).at(-1), ['updateSettings', { sidebar: { mode: 'teams' } }]);
  const homeDetails = '.desktop-window-toolbar button[aria-label="Team details"]';
  assert.equal(await shown('.desktop-window-toolbar .tw-top-connection'), false);
  await click(homeDetails);
  await wait(`document.querySelector('${drawer} .tw-profile-content') && document.querySelector('${drawer} h2')?.textContent === 'Acme'`);
  await menuAction('team-details');
  await wait(`!document.querySelector('${drawer}')`);
  assert.equal(await shown('.teams-page .tw-conv-head'), false);
  assert.equal(await shown('.teams-sidebar .tw-conn'), false);
  await openTeamSettings();
  await wait(`!document.querySelector('${sidebar} [role="menu"]')`);
  await click(closeSettings);
  await wait(`!document.querySelector(${JSON.stringify(teamSettings)})`);
  result.teamsMode = true;

  // The sidebar's search box narrows the conversations.
  await click('.sidebar-header-icon[aria-label="Search chats"]');
  await wait(`document.querySelector('.sidebar-search input')`);
  await setValue('.sidebar-search input', 'lunch');
  await wait(`document.querySelectorAll('${sidebar} [data-row]').length === 1`);
  assert.deepEqual(await rows(), ['lunch-group']);
  await setValue('.sidebar-search input', 'nothing says this');
  await wait(`document.querySelector('${sidebar} .tw-empty-line')?.textContent === 'No matching conversations.'`);
  await setValue('.sidebar-search input', '');
  await wait(`document.querySelectorAll('${sidebar} [data-row]').length === 4`);
  await click('.sidebar-search button[aria-label="Close search"]');
  result.search = true;

  // A conversation opens in the page: the stream with its day and unread dividers and its grouped runs.
  await click(row('chan-general'));
  await wait(`document.querySelectorAll('.teams-conversation .tw-msg').length === 7`);
  assert.equal(await run(`document.querySelector('${row('chan-general')}').getAttribute('aria-current')`), 'page');
  assert.equal(await run(`document.querySelector('.desktop-window-toolbar .tw-conv-head h2').textContent`), 'general');
  assert.equal(await run(`document.querySelector('.desktop-window-toolbar .tw-conv-head').textContent.split('#').length - 1`), 1, 'one #, the tile\'s: the title does not repeat it');
  assert.equal(await run(`document.querySelector('.desktop-window-toolbar .tw-conv-head .tw-chan').textContent`), '#');
  assert.equal(await run(`document.querySelectorAll('.teams-conversation [data-unread-divider]').length`), 1);
  assert.equal(await run(`document.querySelectorAll('.teams-conversation .tw-msg[data-grouped="true"]').length`), 2);
  assert.equal(await shown('.beta-rich-prompt'), false, 'the chat is not on screen');
  const streamLayout = () => run(`(() => {
    const stream = document.querySelector('.teams-conversation .tw-stream');
    const box = (id, selector) => stream.querySelector('[data-message-id="' + id + '"] ' + selector).getBoundingClientRect();
    const incoming = box('message-1', '.tw-msg-bubble');
    const grouped = box('message-2', '.tw-msg-bubble');
    const outgoing = box('message-4', '.tw-msg-bubble');
    const agent = box('message-6', '.tw-msg-agent');
    const outgoingRow = stream.querySelector('[data-message-id="message-4"]').getBoundingClientRect();
    return {
      separateSides: outgoing.left > incoming.left && outgoing.right === outgoingRow.right && incoming.left === grouped.left,
      agentUsesColumn: agent.left === incoming.left && agent.width > outgoing.width,
      clocks: stream.querySelectorAll('.tw-msg-meta time').length,
      fits: stream.scrollWidth === stream.clientWidth,
    };
  })()`);
  assert.deepEqual(await streamLayout(), { separateSides: true, agentUsesColumn: true, clocks: 7, fits: true });
  await setViewport(760, 700);
  assert.deepEqual(await streamLayout(), { separateSides: true, agentUsesColumn: true, clocks: 7, fits: true });
  await setViewport(1280, 850);
  if (screenshots) {
    mkdirSync(screenshots, { recursive: true });
    writeFileSync(join(screenshots, 'chat-message-list.png'), (await win.webContents.capturePage()).toPNG());
  }
  if (process.env.LINGXI_TEST_TEAMS_CHAT_CHROME === '1') {
    const add = '.tw-compose-leading .tw-compose-add';
    // Target this renderer even when another Xvfb window has native focus.
    const pressComposerKey = async (key, windowsVirtualKeyCode) => {
      const event = { key, code: key, windowsVirtualKeyCode };
      await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { ...event, type: 'keyDown' });
      await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { ...event, type: 'keyUp' });
    };
    const openComposerDialog = async label => {
      const trigger = `document.querySelector(${JSON.stringify(add)})`;
      // Let the responsive layout finish replacing controls before keyboard focus.
      await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      await run(`${trigger}.focus()`);
      assert.equal(await run(`document.activeElement === ${trigger}`), true, 'composer add button has focus');
      await pressComposerKey('ArrowDown', 40);
      const action = `Array.from(document.querySelectorAll('.tw-compose-menu [role="menuitem"]')).find(button => button.textContent.trim() === ${JSON.stringify(label)})`;
      await wait(`Boolean(${action}) && document.activeElement.matches('.tw-compose-menu [role="menuitem"]')`);
      await run(`${action}.click()`);
      await wait(`document.querySelector('dialog.tw-data-record[open] h2')?.textContent === ${JSON.stringify(label)}`);
    };
    const closeComposerDialog = async () => {
      await pressComposerKey('Escape', 27);
      await wait(`!document.querySelector('dialog.tw-data-record[open]') && document.activeElement.matches(${JSON.stringify(add)})`);
    };
    assert.doesNotMatch(await run(`document.querySelector('.desktop-window-toolbar .tw-conv-head').innerText`), /Add visualization/);
    await openComposerDialog('Add visualization');
    await closeComposerDialog();
    await setViewport(1280, 570);
    const thread = '.teams-conversation .tw-stream';
    const threadWidth = await run(`document.querySelector('${thread}').clientWidth`);
    await openChannelRowSettings();
    await assertDialogCentered(settingsDialog);
    assert.equal(await run(`document.querySelector('${thread}').clientWidth`), threadWidth);
    assert.equal(await run(`getComputedStyle(document.querySelector('${thread}')).scrollbarWidth`), 'thin');
    await wait(`(() => { const stream = document.querySelector('.teams-conversation .tw-stream'); return stream.scrollHeight > stream.clientHeight; })()`);
    if (screenshots) writeFileSync(join(screenshots, 'channel-settings-short-window.png'), (await win.webContents.capturePage()).toPNG());
    await click(closeSettings);
    await click(row('lunch-group'));
    await wait(`document.querySelector('${row('lunch-group')}[aria-current="page"]')`);
    assert.doesNotMatch(await run(`document.querySelector('.desktop-window-toolbar .tw-conv-head').innerText`), /Add data|Platform readable/);
    await openComposerDialog('Add data');
    await wait(`window.fixtureCalls.some(([method, request]) => method === 'datasets' && request.command?.action === 'discover')`);
    await closeComposerDialog();
    assert.deepEqual(errors, []);
    return { chatChrome: true };
  }
  const reply = '.tw-msg[data-message-id="message-2"] button[aria-label="Reply"]';
  // Let the responsive layout finish replacing controls before keyboard focus.
  await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  await run(`document.querySelector(${JSON.stringify(reply)}).focus({ preventScroll: true })`);
  await wait(`getComputedStyle(document.querySelector(${JSON.stringify(reply)}).parentElement).opacity === '1'`);
  assert.equal(await run(`getComputedStyle(document.querySelector(${JSON.stringify(reply)}).parentElement).boxShadow`), 'none');
  await click(reply);
  await wait(`document.querySelector('.tw-composer .tw-context-text')?.textContent.includes('Standup in five') && document.activeElement === document.querySelector('.tw-composer .tw-message-editor')`);
  await click('.tw-composer .tw-context button');
  await wait(`!document.querySelector('.tw-composer .tw-context')`);
  // Cached data is silent. A listener failure offers recovery without occupying the toolbar.
  await run('window.cacheOnlyTeams()');
  await wait(`document.querySelector('.tw-head-action[disabled]') || !document.querySelector('.tw-head-action')`);
  assert.equal(await shown('.desktop-window-toolbar .tw-top-connection, .tw-connection-notice'), false);
  await run('window.failTeams()');
  await wait(`document.querySelector('.tw-connection-notice[role="alert"] .tw-link')?.textContent === 'Reconnect'`);
  await click('.tw-connection-notice .tw-link');
  await wait(`!document.querySelector('.tw-connection-notice')`);
  result.stream = true;

  // The shared input card keeps the chat's editor, keyboard behavior and send command.
  const composerInput = '.teams-conversation .tw-message-editor';
  const editorHeight = () => run(`document.querySelector(${JSON.stringify(composerInput)}).getBoundingClientRect().height`);
  await checkDictation(composerInput);
  const initialHeight = await editorHeight();
  await setEditor(composerInput, Array.from({ length: 8 }, () => 'Draft line').join('\n'));
  await wait(`document.querySelector(${JSON.stringify(composerInput)}).getBoundingClientRect().height > ${initialHeight}`);
  await setEditor(composerInput, 'Hello team');
  await wait(`document.querySelector(${JSON.stringify(composerInput)}).getBoundingClientRect().height === ${initialHeight}`);
  await run(`document.querySelector(${JSON.stringify(composerInput)}).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }))`);
  assert.equal(await run(`window.fixtureCalls.some(call => call[0] === 'messages' && call[1].operation === 'create')`), false);
  await click('.teams-conversation .composer-toolbar .tw-send');
  await wait(`window.fixtureCalls.some(call => call[0] === 'messages' && call[1].operation === 'create' && call[1].text === 'Hello team' && call[1].conversationId === 'chan-general')`);
  await wait(`document.querySelector('.teams-conversation [role="log"]').textContent.includes('Hello team')`);
  assert.equal(await run(`document.querySelector('${composerInput}').textContent`), '', 'and the box is empty again');
  result.sends = true;

  assert.equal(await shown(settingsDialog), false);
  const conversationWidth = await run(`document.querySelector('.teams-conversation').clientWidth`);
  const identityOpener = '.desktop-window-toolbar .tw-conv-identity-button';
  await press(identityOpener);
  await wait(`document.querySelector('${drawer} .tw-people') && document.querySelector('.tw-settings-surface')?.dataset.panelMode === 'docked'`);
  assert.equal(await shown(settingsDialog), false);
  assert.match(await run(`document.querySelector('${drawer} [data-channel-group="members"]').textContent`), /Bob/);
  assert.match(await run(`document.querySelector('${drawer} [data-channel-group="owner"]').textContent`), /Alice/);
  assert.match(await run(`document.querySelector('${drawer} [data-channel-group="bots"]').textContent`), /Fixture Bot/);
  assert.equal(await run(`document.querySelector('${detailsButton}').getAttribute('aria-controls')`), await run(`document.querySelector('${drawer}').id`));
  const dockedWidth = await run(`document.querySelector('.teams-conversation').clientWidth`);
  assert.ok(dockedWidth < conversationWidth);
  await press(channelSettingsButton);
  await assertDialogCentered(settingsDialog);
  assert.equal(await run(`document.querySelector('${settingsDialog} .tw-dialog-title').textContent`), 'Channel settings');
  assert.equal(await run(`document.querySelector('${settingsDialog} .tw-dialog-heading-text p').textContent`), '#general');
  assert.equal(await run(`document.querySelector('.teams-conversation').clientWidth`), dockedWidth);
  assert.doesNotMatch(await run(`document.querySelector('.desktop-window-toolbar .tw-conv-head').innerText`), /Add data|Platform readable/);
  assert.equal(await shown(channelSettings), true);
  assert.equal(await shown(teamSettings), false);
  assert.equal(await shown(`${settingsDialog} [role="tablist"]`), false);
  await click(closeSettings);
  await wait(`document.activeElement?.matches(${JSON.stringify(channelSettingsButton)})`);
  assert.equal(await shown(drawer), true, 'closing settings leaves the docked details visible');
  result.settingsPopup = true;

  await click(row('chan-design'));
  await wait(`document.querySelector('${drawer} h2')?.textContent === 'design'`);
  await click(row('chan-general'));
  await wait(`document.querySelector('${drawer} h2')?.textContent === 'general'`);
  await menuAction('team-details');
  await wait(`!document.querySelector('${drawer}')`);
  await menuAction('team-details');
  await wait(`document.querySelector('${drawer} h2')?.textContent === 'general'`);
  await menuAction('team-details');
  await wait(`!document.querySelector('${drawer}')`);
  // The Team switcher opens team management directly.
  assert.equal(await run(`document.querySelectorAll('${sidebar} .tw-sidebar-head button').length`), 1);
  assert.equal(await run(`Boolean(document.querySelector('${sidebar} [aria-label="Team members & settings"]'))`), false);
  await openTeamSettings();
  assert.equal(await run(`document.querySelector('${teamSettings} h2').textContent`), 'General');
  await pickSettingsSection(teamSettings, 'Members & roles');
  const memberActions = `${teamSettings} .tw-member-actions`;
  const memberRowHeight = () => run(`document.querySelector('${memberActions}').getBoundingClientRect().height`);
  const collapsedHeight = await memberRowHeight();
  assert.equal(await run(`document.querySelector('${memberActions}').open`), false);
  await click(`${memberActions} summary`);
  await wait(`document.querySelector('${memberActions}').open`);
  assert.ok(await memberRowHeight() > collapsedHeight, 'actions expand in place below the member');
  await click(`${memberActions} summary`);
  await click(closeSettings);
  await wait(`!document.querySelector(${JSON.stringify(teamSettings)})`);
  // Off the Teams page the menu item does nothing: it must not have opened the panel behind the chat.
  await click(rail('Private chats'));
  await wait(`!document.querySelector('${sidebar}') && document.querySelector('.sidebar-new-chat')`);
  await menuAction('team-details');
  await delay(150);
  await click(railTeams);
  await wait(`document.querySelector('.teams-conversation .tw-msg')`);
  assert.equal(await shown(drawer), false, 'the item was ignored on Private chats');
  result.settingsMenu = true;

  // Apps owns a separate workspace; Teams restores the selected conversation.
  await click(rail('Apps'));
  await wait(`document.querySelector('.local-apps-sidebar')`);
  assert.deepEqual(await marked(), ['Apps']);
  assert.equal(await shown(sidebar), false);
  await click(railTeams);
  await wait(`document.querySelector('.teams-conversation .tw-msg')`);
  result.appsWorkspace = true;

  // Cron replaces the sidebar with its task list; the Teams rail button returns to the Teams page.
  await click(rail('Scheduled tasks'));
  await wait(`document.querySelector('.desktop-sidebar .scheduled-master')`);
  assert.deepEqual(await marked(), ['Scheduled tasks']);
  assert.equal(await shown(sidebar), false);
  assert.equal(await shown('.teams-page'), false);
  await click(railTeams);
  await wait(`document.querySelector('${row('lunch-group')}') && document.querySelector('.teams-page')?.getClientRects().length > 0`);
  assert.deepEqual(await marked(), ['Teams']);
  assert.equal(await run(`Boolean(document.querySelector('.desktop-sidebar .scheduled-master'))`), false);
  result.pageForward = true;

  // Reading Acme's only unread conversation clears the selected team's count.
  await click(row('chan-general'));
  await wait(`document.querySelector('${row('chan-general')}[aria-current="page"]')`);
  const read = await run(`document.querySelector('.desktop-window-toolbar button[aria-label="Mark as read"]')?.disabled === false`);
  if (read) await run(`document.querySelector('.desktop-window-toolbar button[aria-label="Mark as read"]').click()`);
  await wait(`document.querySelector('${railTeams}').getAttribute('aria-label') === 'Teams'`);
  assert.equal(await run(`Boolean(document.querySelector('${railTeams} .desktop-rail-count'))`), false);
  result.badgeFollowsReading = true;

  // A late transcript must never cross conversations, or replace an existing draft.
  await setEditor(composerInput, 'Keep this draft');
  await click('.tw-composer .tw-dictate');
  await wait(`document.querySelector('.tw-dictation canvas')`);
  await click(row('lunch-group'));
  await wait(`document.querySelector('${row('lunch-group')}[aria-current="page"]') && !document.querySelector('.tw-dictation canvas')`);
  assert.doesNotMatch(await run(`document.querySelector('${composerInput}').textContent`), /late cancelled/);
  await click(row('chan-general'));
  await wait(`document.querySelector('${composerInput}')?.textContent === 'Keep this draft'`);
  await setEditor(composerInput, '');

  // The View menu's Teams (the key ⌘3) takes the keyboard to the open conversation in the sidebar, and leaves it where it is when it is in Teams already.
  await click(row('lunch-group'));
  await wait(`document.querySelector('${row('lunch-group')}[aria-current="page"]')`);
  await menuAction('home');
  await wait(`!document.querySelector('${sidebar}') && document.querySelector('.sidebar-new-chat')`);
  await menuAction('teams');
  await wait(`document.activeElement === document.querySelector('${row('lunch-group')}')`);
  await run(`document.querySelector('.teams-conversation .tw-message-editor').focus()`);
  await menuAction('teams');
  await delay(300);
  assert.equal(await run(`document.activeElement === document.querySelector('.teams-conversation .tw-message-editor')`), true, 'the composer keeps the keyboard');
  result.focus = true;

  // A team invitation from a link opens in Teams mode even when the sidebar is hidden, reviewed in the join dialog and not joined.
  await menuAction('home');
  await wait(`!document.querySelector('${sidebar}') && document.querySelector('.sidebar-new-chat')`);
  await menuAction('toggle-sidebar');
  await wait(`document.querySelector('.desktop-navigation')?.getAttribute('data-collapsed') === 'true'`);
  const code = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345';
  await run(`window.deliverLink('team/join', { code: ${JSON.stringify(code)} })`);
  await wait(`document.querySelector('dialog.tw-dialog[open]')`);
  assert.equal(await run(`document.querySelector('.desktop-navigation').hasAttribute('data-collapsed')`), false, 'the sidebar came back for it');
  assert.deepEqual(await marked(), ['Teams']);
  assert.equal(await run(`document.querySelector('dialog.tw-dialog[open] .tw-dialog-title').textContent`), 'Join a team');
  assert.equal(await run(`document.querySelector('dialog.tw-dialog[open] input').value`), code);
  await assertDialogCentered();
  await setViewport(600, 360);
  await assertDialogCentered();
  await setViewport(1280, 850);
  await wait(`window.fixtureCalls.some(call => call[0] === 'acknowledge' && call[2] === null)`);
  assert.deepEqual((await calls()).filter(call => call[0] === 'execute' && call[1].action === 'join'), [], 'a link never joins by itself');
  await run(`Array.from(document.querySelectorAll('dialog.tw-dialog[open] button')).find(button => button.textContent.trim() === 'Cancel').click()`);
  await wait(`!document.querySelector('dialog.tw-dialog[open]')`);
  result.invite = true;

  // Native dialogs keep their automatic centering despite the desktop's universal margin reset.
  await click(`${sidebar} .tw-switcher`);
  await wait(`document.querySelector('${sidebar} [role="menu"]')`);
  await run(`Array.from(document.querySelectorAll('${sidebar} [role="menuitem"]')).find(item => item.textContent.trim() === 'Create a team').click()`);
  await wait(`document.querySelector('dialog.tw-dialog[open] .tw-dialog-title')?.textContent === 'Create a team'`);
  await assertDialogCentered();
  if (screenshots) {
    mkdirSync(screenshots, { recursive: true });
    writeFileSync(join(screenshots, 'teams-create-dialog.png'), (await win.webContents.capturePage()).toPNG());
  }
  await setViewport(320, 360);
  await assertDialogCentered();
  await setViewport(1280, 850);
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  await wait(`!document.querySelector('dialog.tw-dialog[open]')`);
  result.dialogs = true;

  // A saved Teams mode still opens Teams when an older settings file includes a drawer width.
  await load('?saved=teams&drawerWidth=420');
  await configureFixtureWindow(win, { measureFrames: true });
  await wait(`document.querySelectorAll('${sidebar} [data-row]').length === 4 && document.querySelector('.teams-page')`);
  assert.deepEqual(await marked(), ['Teams']);
  await delay(200);
  assert.deepEqual(await writes(), [], 'bringing the mode back is not a change to save');
  await click(row('chan-general'));
  await wait(`document.querySelector('.teams-conversation .tw-msg')`);
  await openChannelRowSettings();
  await assertDialogCentered(settingsDialog);
  await delay(600);
  assert.deepEqual(await writes(), [], 'opening a settings window does not write settings');
  await click(closeSettings);
  await press(detailsButton);
  const resizeHandle = `${drawer} [role="separator"]`;
  await wait(`document.querySelector('${resizeHandle}')?.getAttribute('aria-valuenow') === '420'`);
  assert.equal(await run(`document.querySelector('${drawer}').getBoundingClientRect().width`), 420);
  await run(`document.querySelector('${resizeHandle}').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }))`);
  await wait(`window.fixtureCalls.some(([type, update]) => type === 'updateSettings' && update.sidebar?.teamsDrawerWidth === 436)`);
  await click(`${drawer} button[aria-label="Close details"]`);
  await wait(`document.activeElement?.matches('${detailsButton}')`);
  // Close both panels before the next frame. The older settings dialog
  // must not restore the sidebar row over the newer details trigger.
  await openChannelRowSettings();
  await run(`(async () => {
    document.querySelector('${closeSettings}').click();
    await Promise.resolve();
    const trigger = document.querySelector('${detailsButton}');
    trigger.focus();
    trigger.click();
    await Promise.resolve();
    const close = document.querySelector('${drawer} button[aria-label="Close details"]');
    close.focus();
    close.click();
  })()`);
  await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  assert.equal(await run(`document.activeElement?.matches('${detailsButton}')`), true, 'only the last panel closed should restore focus');
  await setViewport(600, 580);
  await setEditor(composerInput, 'A draft behind the details panel');
  await press(detailsButton);
  await wait(`document.querySelector('${drawer} .tw-people') && document.querySelector('.tw-settings-surface')?.dataset.panelMode === 'overlay'`);
  assert.equal(await run(`document.querySelector('.tw-settings-underlay').inert`), true);
  await click('.desktop-window-toolbar button[aria-label="Back to conversation"]');
  await wait(`document.activeElement?.matches('${detailsButton}')`);
  assert.equal(await run(`document.querySelector('${composerInput}').textContent`), 'A draft behind the details panel');
  await setViewport(1280, 850);
  result.restored = true;

  // Without an account Teams says what to do, in the sidebar and on the page, and the rail has no count.
  await load('?signedOut=1&saved=teams');
  const page = 'main.desktop-main section[aria-labelledby]';
  await wait(`document.querySelector('${sidebar} h2') && document.querySelector('${page} h2')`);
  assert.equal(await run(`document.querySelector('${sidebar}').textContent.includes('Sign in to your LingXi account to use Teams.')`), true);
  assert.equal(await run(`document.querySelector('${page} h2').textContent`), 'Sign in to use Teams');
  assert.equal(await run(`document.querySelector('${page}').textContent.includes('Sign in to your LingXi account to use Teams.')`), true);
  assert.equal(await run(`Array.from(document.querySelectorAll('${sidebar} button, ${page} button')).map(button => button.textContent.trim()).join()`), 'Sign In,Sign In');
  // Each names itself: two headings never share an id.
  assert.equal(await run(`Array.from(document.querySelectorAll('${sidebar} section, ${page}')).every(section => document.getElementById(section.getAttribute('aria-labelledby')) === section.querySelector('h2'))`), true);
  assert.equal(await run(`document.querySelector('${railTeams}').getAttribute('aria-label')`), 'Teams');
  assert.equal(await run(`Boolean(document.querySelector('${railTeams} .desktop-rail-count'))`), false);
  result.signedOut = true;

  // Selecting Beta pivots the watched directory. Past 99 the rail caps the visible badge only.
  await load('?many=1&saved=teams');
  await wait(`document.querySelector('${sidebar} .tw-switcher-name')?.textContent === 'Acme'`);
  await click(`${sidebar} .tw-switcher`);
  await wait(`document.querySelector('${sidebar} [role="menu"]')`);
  await run(`Array.from(document.querySelectorAll('${sidebar} [role="menuitemradio"]')).find(item => item.textContent.trim() === 'Beta').click()`);
  await wait(`document.querySelector('${railTeams}[aria-label="Teams, 249 unread"]')`);
  assert.deepEqual(await run('window.fixtureWatchedTeams()'), ['team-bbbb']);
  assert.equal(await run(`document.querySelector('${railTeams} .desktop-rail-count').textContent`), '99+');
  result.cappedBadge = true;

  // SharedBot avatars agree across Teams views. Personal Bot avatars agree across
  // their own views, using the local identity independently of publication.
  const avatarIn = selector => run(`document.querySelector(${JSON.stringify(selector)})?.querySelector('img[data-agent-avatar]')?.getAttribute('data-agent-avatar') ?? null`);
  const botRow = name => `nav[aria-label="Bots"] button[title="${name}"]`;
  const cardAvatar = name => run(`Array.from(document.querySelectorAll('.bots-card')).find(card => card.querySelector('.bot-card-name').textContent === ${JSON.stringify(name)})?.querySelector('img[data-agent-avatar]')?.getAttribute('data-agent-avatar') ?? null`);
  await load('?saved=teams');
  await wait(`document.querySelectorAll('${sidebar} [data-row]').length === 4`);
  const botAvatar = await avatarIn(row('bot-chat'));
  assert.notEqual(botAvatar, null, 'the Bot dm wears an avatar');
  await click(row('chan-general'));
  await wait(`document.querySelectorAll('.teams-conversation .tw-msg').length === 7`);
  assert.equal(await avatarIn('.teams-conversation .tw-msg[data-kind="bot"]'), botAvatar, 'the Bot\'s message in a channel');
  await click(row('bot-chat'));
  await wait(`document.querySelector('${row('bot-chat')}[aria-current="page"]') && document.querySelector('.desktop-window-toolbar .tw-conv-head')`);
  assert.equal(await avatarIn('.desktop-window-toolbar .tw-conv-head'), null, 'Bot chat keeps its avatar in the sidebar and details');
  await click(rail('Bots'));
  await wait(`document.querySelectorAll('nav[aria-label="Bots"] button[aria-expanded]:not([aria-haspopup])').length === 3 && document.querySelectorAll('.bots-card').length === 3`);
  const personalBotAvatar = await avatarIn(botRow('Fixture Bot'));
  assert.notEqual(personalBotAvatar, null, 'the personal Bot has its own avatar');
  assert.equal(await cardAvatar('Fixture Bot'), personalBotAvatar, 'its card on the Bots page');
  const others = [await avatarIn(botRow('Alpha')), await avatarIn(botRow('Beta'))];
  assert.equal(others.includes(personalBotAvatar) || others[0] === others[1], false, 'the other Bots have avatars of their own');
  assert.deepEqual([await cardAvatar('Alpha'), await cardAvatar('Beta')], others, 'a card and a row of the same Bot agree');
  await run(`Array.from(document.querySelectorAll('.bots-card')).find(card => card.querySelector('.bot-card-name').textContent === 'Fixture Bot').click()`);
  await wait(`document.querySelector('.bots-settings-dialog[open] .tw-dialog-heading-text p')?.textContent === 'Fixture Bot'`);
  await assertDialogCentered('.bots-settings-dialog[open]');
  assert.equal(await avatarIn('.bots-settings-dialog .tw-dialog-heading'), personalBotAvatar, 'the Bot\'s own page');
  assert.equal(await run(`document.querySelector('.bots-settings-dialog .tw-dialog-heading > span').getAttribute('aria-hidden')`), 'true', 'which is decoration beside the name');
  await run(`Array.from(document.querySelectorAll('.bots-detail-actions button')).find(button => button.textContent.trim() === 'New chat').click()`);
  await wait(`document.querySelector('.desktop-topbar-project[title="Fixture Bot"]')`);
  assert.equal(await run(`document.querySelector('.desktop-window-toolbar .desktop-topbar-project').getBoundingClientRect().width > 0`), true, 'Bot chat topbar is visible with the Bots sidebar');
  assert.equal(await avatarIn('.desktop-topbar-project'), personalBotAvatar, 'the title of a chat of the Bot');
  assert.equal(await run(`Boolean(document.querySelector('.desktop-topbar-project .desktop-topbar-project-icon svg'))`), false, 'not a generic robot');
  result.botAvatar = true;

  if (screenshots) {
    mkdirSync(screenshots, { recursive: true });
    const snap = async name => { writeFileSync(join(screenshots, name), (await win.webContents.capturePage()).toPNG()); };
    for (const theme of ['light', 'dark']) {
      await load(`?saved=teams&theme=${theme}`);
      await wait(`document.querySelectorAll('${sidebar} [data-row]').length === 4`);
      await wait(`document.querySelector('.teams-conversation .tw-conv-empty h2')?.textContent === 'Choose a conversation'`);
      await snap(`teams-home-${theme}.png`);
      await click(row('chan-general'));
      await wait(`document.querySelectorAll('.teams-conversation .tw-msg').length === 7`);
      await delay(500);
      await snap(`teams-${theme}.png`);
      await openChannelRowSettings();
      await wait(`document.querySelector('${settingsDialog}')`);
      await delay(500);
      await snap(`channel-overview-${theme}.png`);
      await pickSettingsSection(channelSettings, 'Posting');
      await snap(`teams-channel-settings-${theme}.png`);
      await click(closeSettings);
      await press(detailsButton);
      await wait(`document.querySelector('${drawer} .tw-people')`);
      await snap(`channel-details-${theme}.png`);
      await load(`?saved=bots&theme=${theme}`);
      await wait(`document.querySelector('.bots-page')?.getClientRects().length > 0 && document.querySelectorAll('nav[aria-label="Bots"] button[aria-expanded]:not([aria-haspopup])').length === 3`);
      await delay(500);
      await snap(`bots-${theme}.png`);
      // The Bot's own page and the title of a chat of the Bot, which carry the avatar of the cards and of the Teams views.
      await run(`Array.from(document.querySelectorAll('.bots-card')).find(card => card.querySelector('.bot-card-name').textContent === 'Fixture Bot').click()`);
      await wait(`document.querySelector('.bots-settings-dialog[open] .tw-dialog-heading-text p')?.textContent === 'Fixture Bot'`);
      await delay(300);
      await snap(`bots-detail-${theme}.png`);
      await run(`Array.from(document.querySelectorAll('.bots-detail-actions button')).find(button => button.textContent.trim() === 'New chat').click()`);
      await wait(`document.querySelector('.desktop-topbar-project[title="Fixture Bot"]')`);
      await delay(500);
      await snap(`bot-chat-${theme}.png`);
    }
    // Capture Bots settings, the narrow layout and Teams without an account.
    await load('?saved=teams&theme=light');
    await wait(`document.querySelectorAll('${sidebar} [data-row]').length === 4`);
    await click(row('chan-general'));
    await wait(`document.querySelectorAll('.teams-conversation .tw-msg').length === 7`);
    await openTeamSettings();
    await pickSettingsSection(teamSettings, 'Bots');
    await delay(500);
    await snap('teams-bot-settings-light.png');
    await setViewport(600, 700);
    await delay(500);
    await snap('teams-narrow-light.png');
    await setViewport(1280, 850);
    await load('?signedOut=1&saved=teams&theme=light');
    await wait(`document.querySelector('main.desktop-main section h2')`);
    await delay(300);
    await snap('teams-signed-out-light.png');
  }

  assert.deepEqual(errors, []);
  return result;
} catch (error) {
  console.error('Renderer errors:', errors);
  throw error;
} finally {
  win.destroy();
}
}
void runSettingsFixture(app, main);
