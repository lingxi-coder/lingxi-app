import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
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
  await win.webContents.session.clearStorageData({ storages: ['indexdb', 'localstorage'] });
  await win.loadURL(`${url}${query}`);
}
const click = selector => run(`document.querySelector(${JSON.stringify(selector)}).click()`);
const rail = name => `.desktop-nav-rail [aria-label="${name}"]`;
const railTeams = '.desktop-nav-rail .desktop-rail-teams';
const sidebar = '.teams-sidebar';
const row = id => `${sidebar} [data-row="${id}"]`;
const channelDetails = '.desktop-window-toolbar .tw-head-actions button[aria-expanded][aria-label="Channel details and settings"]';
async function pickSettingsSection(page, title) {
  const match = `Array.from(document.querySelectorAll(${JSON.stringify(page + ' [role=tablist] button')})).find(button => button.textContent.trim() === ${JSON.stringify(title)} && button.getClientRects().length)`;
  await wait(match);
  await run(match + '.click()');
}
const teamSettings = '.tw-drawer [aria-label="Team settings"].tw-panel-settings';
const channelSettings = '.tw-drawer [aria-label="Channel settings"].tw-panel-settings:has([role="tablist"])';
const teamSettingsBack = '.tw-drawer-head button[aria-label="Close details"], .tw-drawer-head button[aria-label^="Back to"]';
const channelSettingsGear = channelDetails;
const expandPanel = '.tw-drawer-head button[aria-label="Expand panel"]';
const restorePanel = '.tw-drawer-head button[aria-label="Restore panel size"]';
const waitForDrawer = () => wait(`document.querySelector('.tw-drawer[role="complementary"]:not([hidden])')`);
async function enterManagement(name) {
  const match = `Array.from(document.querySelectorAll('.tw-drawer .tw-profile-content button')).find(button => button.textContent.trim() === ${JSON.stringify(name)} && button.getClientRects().length)`;
  await wait(match);
  await run(match + '.click()');
}
async function openTeamSettings() {
  await click(`${sidebar} .tw-switcher`);
  await wait(`document.querySelector('${sidebar} [role="menu"]')`);
  await run(`Array.from(document.querySelectorAll('${sidebar} [role="menuitem"]')).find(item => item.textContent.trim() === 'Team members & settings').click()`);
  await enterManagement('Manage team');
  await wait(`document.querySelector(${JSON.stringify(teamSettings)})`);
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
const drawerWidth = () => run(`Math.round(document.querySelector('.tw-drawer').getBoundingClientRect().width)`);
async function assertDialogCentered() {
  const geometry = await run(`(() => {
    const dialog = document.querySelector('dialog.tw-dialog[open]'), box = dialog.getBoundingClientRect();
    return { x: Math.abs(box.left + box.width / 2 - innerWidth / 2), y: Math.abs(box.top + box.height / 2 - innerHeight / 2),
      left: box.left, top: box.top, right: innerWidth - box.right, bottom: innerHeight - box.bottom,
      focusInside: dialog.contains(document.activeElement) };
  })()`);
  assert.ok(geometry.x <= 1 && geometry.y <= 1, `dialog must be centered in the window: ${JSON.stringify(geometry)}`);
  assert.ok(geometry.left >= 15 && geometry.right >= 15 && geometry.top >= 23 && geometry.bottom >= 23,
    `dialog must keep viewport margins: ${JSON.stringify(geometry)}`);
  assert.equal(geometry.focusInside, true, 'keyboard focus stays inside the modal');
}
const result = {};
try {
  if (process.env.LINGXI_TEST_COLLABORATION_ROUTING === '1') {
    await load('?inbox=1&friends=1&collaborationRouting=1');
    await configureFixtureWindow(win);
    const home = '.desktop-rail-chats';
    const invite = 'dialog.tw-dialog[open]';
    const inboxRow = '[data-row-key="team:team-aaaa:chan-general"]';
    await wait(`window.deliverLink && document.querySelector('${inboxRow}') && !document.querySelector('.friends-sidebar')`);
    await run(`window.deliverLink('friend/add', { code: ${JSON.stringify('a'.repeat(32))} })`);
    await wait(`document.querySelector('.friends-sidebar ${invite}')?.textContent.includes('Morgan')`);
    await click(`${invite} [data-autofocus]`);
    assert.equal((await calls()).some(([kind, command]) => kind === 'friends' && command.action === 'redeem'), false);
    await click(home);
    await wait(`!document.querySelector('.friends-sidebar')`);
    await run(`window.deliverLink('friend/requests', {})`);
    await wait(`document.querySelector('.friends-sidebar [aria-labelledby="tw-friends-requests"]')?.textContent.includes('Casey')`);

    await click(home);
    await wait(`document.querySelector('${inboxRow}')?.getClientRects().length`);
    await click('[data-row-key="team:team-retired:chan-general"]');
    await wait(`Array.from(document.querySelectorAll('[role="alert"]')).some(alert => alert.textContent.includes('no longer has access'))`);
    assert.equal(await shown('.teams-page'), false, 'a stale Inbox row does not select the remembered Team');
    await run('window.pauseNextTeamList()');
    await click(inboxRow);
    await wait(`Boolean(window.resumeTeamList)`);
    await click('.desktop-rail-friends');
    await wait(`document.querySelector('.friends-page')`);
    await run('window.resumeTeamList()');
    await delay(100);
    assert.equal(await shown('.friends-page'), true, 'the delayed Inbox selection does not override a later action');

    await click(railTeams);
    await wait(`document.querySelector('${row('chan-general')}')`);
    await click(row('chan-general'));
    await wait(`document.querySelector('${row('chan-general')}[aria-current="page"]')`);
    assert.equal((await rows()).includes('older-team-chat'), false, 'the ordinary membership window omits this older room');
    await run(`window.deliverLink('team/chat', { team: 'team-aaaa', conversation: 'older-team-chat' })`);
    await wait(`document.querySelector('.teams-page') && document.querySelector('.desktop-window-toolbar')?.textContent.includes('Earlier planning')`);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ collaborationRouting: true }));
    win.destroy(); app.exit(0);
    return;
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
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ unifiedInboxTeamInvite: true }));
    win.destroy(); app.exit(0);
    return;
  }
  if (process.env.LINGXI_TEST_TEAM_SETTINGS === '1') {
    await load('?saved=teams&theme=light&groupDm=1');
    await configureFixtureWindow(win);
    await setViewport(1280, 850);
    await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    const homeGear = '.desktop-window-toolbar button[data-team-settings-home]';
    const nav = `${teamSettings} [role=tablist]`;
    const layout = `${teamSettings} .tw-settings-layout`;
    const inviteMember = `${teamSettings} .tw-team-invite-member`;
    const field = `${teamSettings} input[maxlength="80"]`;
    const editor = '.teams-conversation .tw-message-editor';
    await wait(`document.querySelector('${homeGear}') && document.querySelector('${row('chan-general')}')`);
    const groupLead = `${row('dm-group')} .tw-row-lead .tw-avatar`;
    await wait(`document.querySelector('${groupLead}')`);
    assert.equal(await run(`document.querySelectorAll('${groupLead}').length`), 1);
    assert.equal(await run(`document.querySelector('${groupLead}').textContent`), 'DR');
    assert.equal(await run(`getComputedStyle(document.querySelector('${groupLead}')).borderRadius`), '50%');
    assert.equal(await run(`document.querySelector('${groupLead}').getBoundingClientRect().width`), 36);
    const sidebarWidth = () => run(`document.querySelector('${sidebar}').clientWidth`);
    const initialWidth = await sidebarWidth();
    await click(homeGear);
    assert.equal(await shown(teamSettings), false);
    await enterManagement('Manage team');
    await wait(`document.querySelector('.tw-settings-surface').dataset.panelMode === 'docked'`);
    assert.equal(await sidebarWidth(), initialWidth);
    await click(expandPanel);
    await wait(`document.querySelector('.tw-settings-underlay').inert && document.querySelector(${JSON.stringify(field)}).getClientRects().length > 0`);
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
    await wait(`document.querySelector(${JSON.stringify(nav + ' [aria-selected=true]')})?.textContent === 'Invites'`);
    assert.equal(await run(`document.querySelector('${teamSettings} .tw-invites button[type="submit"]:enabled').textContent`), 'Create invite link');
    await pickSettingsSection(teamSettings, 'General');
    assert.equal(await run(`document.querySelector(${JSON.stringify(field)}).value`), 'Fieldwork Studio');
    await click(`${teamSettings} button[type="submit"]`);
    await wait(`document.querySelector('${sidebar} .tw-switcher-name')?.textContent === 'Fieldwork Studio'`);
    await wait(`document.querySelector(${JSON.stringify(teamSettings)})?.textContent.includes('Team settings saved.')`);
    if (screenshots) {
      mkdirSync(screenshots, { recursive: true });
      writeFileSync(join(screenshots, 'team-settings-desktop.png'), (await win.webContents.capturePage()).toPNG());
    }
    await click(teamSettingsBack);
    await wait(`document.activeElement === document.querySelector('${homeGear}')`);
    await click(row('chan-general'));
    await wait(`document.querySelector('${editor}')`);
    await run(`(() => {
      const node = document.querySelector('${editor}');
      node.focus();
      node.textContent = 'Draft from Electron';
      node.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
      window.settingsTestEditor = node;
    })()`);
    await openTeamSettings();
    assert.equal(await shown(channelSettingsGear), true, 'docking leaves the conversation toolbar available');
    assert.equal(await run(`document.querySelector('.tw-settings-underlay').inert`), false);
    await click(expandPanel);
    await wait(`document.querySelector('.tw-settings-underlay').inert`);
    assert.equal(await run(`document.querySelector(${JSON.stringify(nav + ' [aria-selected=true]')}).textContent`), 'General');
    await setViewport(900, 700);
    assert.equal(await columns(), 1);
    await setViewport(1280, 850);
    await wait(`document.querySelector(${JSON.stringify(restorePanel)})`);
    await click(restorePanel);
    await wait(`!document.querySelector('.tw-settings-underlay').inert`);
    await click(teamSettingsBack);
    await wait(`document.activeElement === document.querySelector('${sidebar} .tw-switcher')`);
    assert.equal(await run(`document.querySelector('${editor}') === window.settingsTestEditor`), true);
    assert.equal(await run(`document.querySelector('${editor}').textContent`), 'Draft from Electron');
    await click(channelSettingsGear);
    await enterManagement('Manage channel');
    await wait(`document.querySelector(${JSON.stringify(channelSettings)})`);
    assert.equal(await shown(teamSettings), false);
    await run(`document.querySelector('.tw-resize').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }))`);
    await wait(`window.fixtureCalls.some(call => call[0] === 'updateSettings' && call[1].sidebar?.teamsDrawerWidth === 376)`);
    await click(expandPanel);
    await wait(`document.querySelector('.tw-settings-underlay').inert`);
    await click(restorePanel);
    await wait(`document.querySelector('.tw-drawer').getBoundingClientRect().width === 376`);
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
    await setViewport(900, 700);
    assert.equal(await run(`document.querySelector(${JSON.stringify(channelSettings)}).scrollWidth === document.querySelector(${JSON.stringify(channelSettings)}).clientWidth`), true);
    await click(editBob);
    assert.equal(await run(`document.querySelector(${JSON.stringify(toggleDuty)}).checked`), true);
    await click(toggleDuty);
    await click(saveDuty);
    await wait(`document.querySelector(${JSON.stringify(editBob)})?.closest('li').querySelector('.tw-settings-role').textContent === 'Member'`);
    await run(`document.querySelector(${JSON.stringify(editBob)}).focus()`);
    await win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    await wait(`!document.querySelector(${JSON.stringify(channelSettings)}) && document.activeElement === document.querySelector(${JSON.stringify(channelSettingsGear)})`);
    await load('?saved=teams&theme=light&channelAdmin=1');
    await wait(`document.querySelector(${JSON.stringify(row('chan-general'))})`);
    await click(row('chan-general'));
    await wait(`document.querySelector(${JSON.stringify(channelSettingsGear)})`);
    await click(channelSettingsGear);
    await enterManagement('Manage channel');
    await pickSettingsSection(channelSettings, 'Posting');
    const postingFields = `document.querySelector(${JSON.stringify(channelSettings + ' fieldset')})`;
    await wait(`${postingFields}?.disabled === false`);
    assert.equal(await run(`${postingFields}.disabled`), false);
    assert.doesNotMatch(await run(`document.querySelector(${JSON.stringify(channelSettings)}).innerText`), /Edit duties|Invite links/);

    await load('?saved=teams&theme=dark&friends=1');
    await wait(`document.querySelector('${row('chan-general')}')`);
    await openTeamSettings();
    await pickSettingsSection(teamSettings, 'Members & roles');
    await wait(`document.querySelector('${inviteMember}:enabled')`);
    await setViewport(720, 700);
    assert.equal(await columns(), 1, 'the settings pane adapts in a narrow window');
    assert.equal(await run(`document.querySelector('${layout}').scrollWidth <= document.querySelector('${layout}').clientWidth`), true);
    if (screenshots) {
      await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))');
      writeFileSync(join(screenshots, 'team-members-dark-narrow.png'), (await win.webContents.capturePage()).toPNG());
    }
    await run(`document.querySelector('${inviteMember}').focus()`);
    await click(inviteMember);
    const inviteDialog = 'dialog.tw-dialog[open]';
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
      document.querySelector(${JSON.stringify(nav + ' [aria-selected=true]')})?.textContent === 'Bots'`);
    await menuAction('team-details');
    await wait(`!document.querySelector('.tw-drawer')`);
    await menuAction('team-details');
    await wait(`document.querySelector('.tw-profile-content')`);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ teamSettings: true }));
    win.destroy(); app.exit(0);
    return;
  }

  if (process.env.LINGXI_TEST_TEAM_BOT_UI === '1') {
    await load('?saved=teams&theme=light&teamBotUi=1');
    await configureFixtureWindow(win);
    await setViewport(1280, 850);
    await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await wait(`document.querySelector('${row('chan-general')}')`);
    const homeCard = '.tw-member-home .bot-card-surface';
    const cardAvatar = selector => run(`document.querySelector('${selector} img[data-agent-avatar]')?.dataset.agentAvatar`);
    const cardRadius = selector => run(`getComputedStyle(document.querySelector('${selector}')).borderTopLeftRadius`);
    await wait(`document.querySelector('${homeCard} .bot-card-name')`);
    const sharedAvatar = await cardAvatar(homeCard);
    assert.ok(sharedAvatar, 'Team home uses the published Bot avatar');
    const sharedRadius = await cardRadius(homeCard);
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
    const botDetails = 'dialog[open][role="dialog"]';
    const botPanel = `${teamSettings} .tw-team-bot-settings`;
    await wait(`document.querySelector('${botRow}')`);
    assert.equal(await run(`document.querySelectorAll('${botPanel} button').length`), 3, 'the directory has one action per Bot');
    assert.doesNotMatch(await run(`document.querySelector('${botPanel}').innerText`), /Studio Mac|Design Mac mini|Maintainer|Message Bot|Publish a Desktop Bot|Find Bots|This Mac/);
    assert.equal(await cardAvatar(botRow), sharedAvatar, 'settings uses the same Bot avatar as Team home');
    assert.equal(await cardRadius(`${teamSettings} .team-bot-grid`), sharedRadius, 'the grouped list uses the shared surface radius');
    await run(`document.querySelector('${botRow}').focus()`);
    const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
    await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { ...enter, type: 'keyDown', text: '\r' });
    await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { ...enter, type: 'keyUp' });
    await wait(`document.querySelector('${botDetails}')`);
    await assertDialogCentered();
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
    await setViewport(900, 700);
    await wait(`getComputedStyle(document.querySelector('${teamSettings} .tw-settings-layout')).gridTemplateColumns.split(' ').length === 1`);
    assert.equal(await run(`document.querySelector('${botRow}').scrollWidth <= document.querySelector('${botRow}').clientWidth`), true, 'the Bot row fits the narrow settings page');
    await click(botRow);
    await wait(`document.querySelector('${botDetails}')`);
    await click(`${botDetails} .tw-bot-delete`);
    await wait(`document.activeElement?.textContent === 'Cancel'`);
    await click('dialog[open][role="alertdialog"] [data-autofocus]');
    assert.equal((await calls()).some(call => call[1]?.action === 'deleteSharedBot'), false);
    await click(`${botDetails} .tw-bot-delete`);
    await click('dialog[open] .tw-danger-btn');
    await wait(`!document.querySelector('${botRow}') && document.querySelectorAll('${botPanel} .tw-team-bot-row').length === 2 && !document.querySelector('dialog[open]')`);
    assert.deepEqual((await calls()).find(call => call[1]?.action === 'deleteSharedBot')[1].payload,
      { sharedBotId: 'assistant-fixture', expectedRevision: 1 });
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
    await wait(`document.querySelector('.bots-detail-header h1')`);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ teamBotUi: true }));
    win.destroy(); app.exit(0);
    return;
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
  assert.deepEqual(await run(`Array.from(document.querySelectorAll('.desktop-nav-rail button')).map(button => button.getAttribute('aria-label'))`),
    ['Messages', 'Projects', 'Bots', 'Teams, 4 unread', 'Friends', 'Apps', 'Datasets', 'Scheduled tasks', 'Review changes', 'Settings']);
  assert.deepEqual(await run(`Array.from(document.querySelectorAll('.desktop-window-toolbar button'))
    .map(button => button.textContent.trim()).filter(label => label === 'Datasets' || label === 'Data sources')`), []);
  result.railBadge = true;

  // Teams mode: the workspace's own sidebar, the Teams page beside it, and the mode saved.
  await click(railTeams);
  await wait(`document.querySelectorAll('${sidebar} [data-row]').length === 4`);
  await wait(`document.querySelector('.teams-page .tw-member-home')`);
  assert.deepEqual(await marked(), ['Teams']);
  assert.equal(await run(`document.querySelector('${sidebar} .tw-switcher-name').textContent`), 'Acme');
  assert.deepEqual(await run(`Array.from(document.querySelectorAll('${sidebar} h3')).map(heading => heading.textContent)`), ['Channels', 'Direct messages', 'Bot chats']);
  assert.deepEqual(await rows(), ['chan-general', 'chan-design', 'dm-bob', 'bot-chat']);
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
  assert.match(await run(`document.querySelector('.teams-page').textContent`), /Team Bots/);
  assert.equal(await run(`Boolean(document.querySelector('.sidebar-new-chat'))`), false, 'the projects belong to their own view');
  assert.deepEqual((await writes()).at(-1), ['updateSettings', { sidebar: { mode: 'teams' } }]);
  // With no chat selected the topbar still owns the team's connection state.
  await wait(`document.querySelector('.desktop-window-toolbar .tw-top-connection[data-kind="ok"]')`);
  assert.equal(await shown('.teams-page .tw-conv-head'), false);
  assert.equal(await shown('.teams-sidebar .tw-conn'), false);
  await openTeamSettings();
  await wait(`!document.querySelector('${sidebar} [role="menu"]')`);
  await click(teamSettingsBack);
  await wait(`!document.querySelector(${JSON.stringify(teamSettings)})`);
  result.teamsMode = true;

  // The sidebar's search box narrows the conversations.
  await click('.sidebar-header-icon[aria-label="Search chats"]');
  await wait(`document.querySelector('.sidebar-search input')`);
  await setValue('.sidebar-search input', 'lunch');
  await wait(`document.querySelectorAll('${sidebar} [data-row]').length === 1`);
  assert.deepEqual(await rows(), ['dm-bob']);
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
    const openComposerDialog = async label => {
      const trigger = `document.querySelector(${JSON.stringify(add)})`;
      await run(`${trigger}.focus()`);
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Down' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Down' });
      const action = `Array.from(document.querySelectorAll('.tw-compose-menu [role="menuitem"]')).find(button => button.textContent.trim() === ${JSON.stringify(label)})`;
      await wait(`Boolean(${action}) && document.activeElement.matches('.tw-compose-menu [role="menuitem"]')`);
      await run(`${action}.click()`);
      await wait(`document.querySelector('dialog.tw-data-record[open] h2')?.textContent === ${JSON.stringify(label)}`);
    };
    const closeComposerDialog = async () => {
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
      await wait(`!document.querySelector('dialog.tw-data-record[open]') && document.activeElement.matches(${JSON.stringify(add)})`);
    };
    assert.doesNotMatch(await run(`document.querySelector('.desktop-window-toolbar .tw-conv-head').innerText`), /Add visualization/);
    await openComposerDialog('Add visualization');
    await closeComposerDialog();
    await setViewport(1280, 570);
    await click(channelDetails);
    await waitForDrawer();
    const dividerGeometry = await run(`(() => {
      const stream = document.querySelector('.teams-conversation .tw-stream');
      const handle = document.querySelector('.tw-resize').getBoundingClientRect();
      const grip = getComputedStyle(document.querySelector('.tw-resize'), '::after');
      return { gap: handle.left - stream.getBoundingClientRect().right, gripWidth: grip.inlineSize,
        scrollbarWidth: getComputedStyle(stream).scrollbarWidth };
    })()`);
    assert.ok(dividerGeometry.gap >= 6, 'the scroll area leaves room beside the resize target');
    assert.equal(dividerGeometry.gripWidth, '3px');
    assert.equal(dividerGeometry.scrollbarWidth, 'thin');
    await wait(`(() => { const stream = document.querySelector('.teams-conversation .tw-stream'); return stream.scrollHeight > stream.clientHeight; })()`);
    const handle = "document.querySelector('.tw-resize')";
    await run(`${handle}.focus()`);
    assert.equal(await run(`getComputedStyle(${handle}, '::after').opacity`), '1');
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Left' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Left' });
    await wait(`document.querySelector('.tw-drawer').getBoundingClientRect().width === 376`);
    if (screenshots) writeFileSync(join(screenshots, 'chat-details-divider.png'), (await win.webContents.capturePage()).toPNG());
    await click('.tw-drawer button[aria-label="Close details"]');
    await click(row('dm-bob'));
    await wait(`document.querySelector('${row('dm-bob')}[aria-current="page"]')`);
    assert.doesNotMatch(await run(`document.querySelector('.desktop-window-toolbar .tw-conv-head').innerText`), /Add data|Platform readable/);
    await openComposerDialog('Add data');
    await wait(`window.fixtureCalls.some(([method, request]) => method === 'datasets' && request.command?.action === 'discover')`);
    await closeComposerDialog();
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ chatChrome: true }));
    win.destroy(); app.exit(0);
    return;
  }
  const reply = '.tw-msg[data-message-id="message-2"] button[aria-label="Reply"]';
  await run(`document.querySelector(${JSON.stringify(reply)}).focus()`);
  await wait(`getComputedStyle(document.querySelector(${JSON.stringify(reply)}).parentElement).opacity === '1'`);
  await click(reply);
  await wait(`document.querySelector('.tw-composer .tw-context-text')?.textContent.includes('Standup in five') && document.activeElement === document.querySelector('.tw-composer .tw-message-editor')`);
  await click('.tw-composer .tw-context button');
  await wait(`!document.querySelector('.tw-composer .tw-context')`);
  // Cached state and recovery are reachable from the outer bar without a banner in the chat.
  await run('window.cacheOnlyTeams()');
  await wait(`document.querySelector('.desktop-window-toolbar .tw-top-connection[data-kind="offline"]')`);
  assert.equal(await shown('.teams-page [data-kind="offline"]'), false);
  await click('.desktop-window-toolbar .tw-top-connection summary');
  await click('.desktop-window-toolbar .tw-connection-detail button');
  await wait(`document.querySelector('.desktop-window-toolbar .tw-top-connection[data-kind="ok"]')`);
  result.stream = true;

  // The shared input card keeps the chat's editor, keyboard behavior and send command.
  const composerInput = '.teams-conversation .tw-message-editor';
  const editorHeight = () => run(`document.querySelector(${JSON.stringify(composerInput)}).getBoundingClientRect().height`);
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

  // The details panel: the header button, the width the keyboard sets and the window keeps, the View menu, and the sidebar's team menu.
  assert.equal(await shown('.tw-drawer'), false);
  await click('.desktop-window-toolbar .tw-conv-identity-button');
  await waitForDrawer();
  assert.equal(await run(`document.querySelector(${JSON.stringify(channelDetails)}).getAttribute('aria-expanded')`), 'true');
  assert.equal(await run(`document.querySelector('.tw-drawer h2').textContent`), 'general');
  assert.equal(await run(`document.querySelector('.tw-drawer .tw-drawer-title p').textContent`), 'Channel · 2 members');
  assert.equal(await shown('.tw-drawer-footer'), false);
  assert.doesNotMatch(await run(`document.querySelector('.desktop-window-toolbar .tw-conv-head').innerText`), /Add data|Platform readable/);
  assert.equal(await shown(channelSettings), false);
  await enterManagement('Manage channel');
  await pickSettingsSection(channelSettings, 'Edit profile');
  await click(expandPanel);
  await wait(`document.querySelector('.tw-settings-underlay').inert && document.querySelector('${channelSettings} input').getClientRects().length > 0`);
  await click(restorePanel);
  await wait(`!document.querySelector('.tw-settings-underlay').inert`);
  assert.equal(await drawerWidth(), 360, 'the panel\'s own default, when none was chosen');
  await run(`(() => { const handle = document.querySelector('.tw-resize'); handle.focus(); handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true })); })()`);
  await wait(`document.querySelector('.tw-drawer').getBoundingClientRect().width === 376`);
  await wait(`window.fixtureCalls.some(call => call[0] === 'updateSettings' && call[1].sidebar?.teamsDrawerWidth === 376)`);
  assert.equal((await writes()).filter(call => call[1].sidebar?.teamsDrawerWidth !== undefined).length, 1, 'one write for the width, not one for every step');
  result.drawer = true;

  await menuAction('team-details');
  await wait(`!document.querySelector('.tw-drawer')`);
  await menuAction('team-details');
  await waitForDrawer();
  assert.equal(await drawerWidth(), 376, 'and it comes back as wide as it was');
  // In a narrow window the panel lies over the conversation, which keeps the whole page; in a wide one it stands beside it.
  const beside = () => run(`(() => { const page = document.querySelector('.teams-page').getBoundingClientRect(), conversation = document.querySelector('.teams-conversation').getBoundingClientRect(), panel = document.querySelector('.tw-drawer').getBoundingClientRect(); return { sameWidth: Math.round(conversation.width) === Math.round(page.width), flush: Math.round(panel.right) === Math.round(page.right), position: getComputedStyle(document.querySelector('.tw-drawer')).position }; })()`);
  assert.deepEqual(await beside(), { sameWidth: false, flush: true, position: 'relative' });
  await setViewport(900, 700);
  await wait(`getComputedStyle(document.querySelector('.tw-drawer')).position === 'absolute'`);
  assert.deepEqual(await beside(), { sameWidth: true, flush: true, position: 'absolute' });
  assert.equal(await run(`document.querySelector('.tw-settings-underlay').inert`), true, 'the narrow overlay covers the conversation');
  await setViewport(1280, 850);
  await wait(`getComputedStyle(document.querySelector('.tw-drawer')).position === 'relative'`);
  assert.deepEqual(await beside(), { sameWidth: false, flush: true, position: 'relative' });
  await click('.tw-drawer button[aria-label="Close details"]');
  await wait(`!document.querySelector('.tw-drawer')`);
  // The header's button is the one control for the panel: the sidebar's row of the team switcher holds the switcher alone, and the team menu has the entry.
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
  await menuAction('team-details');
  await wait(`!document.querySelector(${JSON.stringify(teamSettings)})`);
  // Off the Teams page the menu item does nothing: it must not have opened the panel behind the chat.
  await click(rail('Messages'));
  await wait(`!document.querySelector('${sidebar}') && document.querySelector('.sidebar-new-chat')`);
  await menuAction('team-details');
  await delay(150);
  await click(railTeams);
  await wait(`document.querySelector('.teams-conversation .tw-msg')`);
  assert.equal(await shown('.tw-drawer'), false, 'the item was ignored on Messages');
  result.drawerMenu = true;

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
  await wait(`document.querySelector('${row('dm-bob')}') && document.querySelector('.teams-page')?.getClientRects().length > 0`);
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

  // The View menu's Teams (the key ⌘3) takes the keyboard to the open conversation in the sidebar, and leaves it where it is when it is in Teams already.
  await click(row('dm-bob'));
  await wait(`document.querySelector('${row('dm-bob')}[aria-current="page"]')`);
  await menuAction('home');
  await wait(`!document.querySelector('${sidebar}') && document.querySelector('.sidebar-new-chat')`);
  await menuAction('teams');
  await wait(`document.activeElement === document.querySelector('${row('dm-bob')}')`);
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

  // A window that was last in Teams mode opens in it, with the panel as wide as the file says.
  await load('?saved=teams&drawerWidth=420');
  await wait(`document.querySelectorAll('${sidebar} [data-row]').length === 4 && document.querySelector('.teams-page')`);
  assert.deepEqual(await marked(), ['Teams']);
  await delay(200);
  assert.deepEqual(await writes(), [], 'bringing the mode back is not a change to save');
  await click(row('chan-general'));
  await wait(`document.querySelector('.teams-conversation .tw-msg')`);
  await click(channelDetails);
  await waitForDrawer();
  assert.equal(await drawerWidth(), 420);
  await delay(600);
  assert.deepEqual(await writes(), [], 'and showing the saved width is not a change either');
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
  assert.equal(await avatarIn('.desktop-window-toolbar .tw-conv-head'), botAvatar, 'the header of its conversation');
  await click(rail('Bots'));
  await wait(`document.querySelectorAll('nav[aria-label="Bots"] button[aria-expanded]:not([aria-haspopup])').length === 3 && document.querySelectorAll('.bots-card').length === 3`);
  const personalBotAvatar = await avatarIn(botRow('Fixture Bot'));
  assert.notEqual(personalBotAvatar, null, 'the personal Bot has its own avatar');
  assert.equal(await cardAvatar('Fixture Bot'), personalBotAvatar, 'its card on the Bots page');
  const others = [await avatarIn(botRow('Alpha')), await avatarIn(botRow('Beta'))];
  assert.equal(others.includes(personalBotAvatar) || others[0] === others[1], false, 'the other Bots have avatars of their own');
  assert.deepEqual([await cardAvatar('Alpha'), await cardAvatar('Beta')], others, 'a card and a row of the same Bot agree');
  await run(`Array.from(document.querySelectorAll('.bots-card')).find(card => card.querySelector('.bot-card-name').textContent === 'Fixture Bot').click()`);
  await wait(`document.querySelector('.bots-detail-header h1')?.textContent === 'Fixture Bot'`);
  assert.equal(await run(`Boolean(document.querySelector('.desktop-window-toolbar .bots-detail-header'))`), true, 'Bot details use the outer toolbar');
  assert.equal(await avatarIn('.bots-detail-header'), personalBotAvatar, 'the Bot\'s own page');
  assert.equal(await run(`document.querySelector('.bots-detail-header .bots-avatar').getAttribute('aria-hidden')`), 'true', 'which is decoration beside the name');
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
      await click(row('chan-general'));
      await wait(`document.querySelectorAll('.teams-conversation .tw-msg').length === 7`);
      await delay(500);
      await snap(`teams-${theme}.png`);
      await click(channelDetails);
      await waitForDrawer();
      await delay(500);
      await snap(`teams-drawer-${theme}.png`);
      await enterManagement('Manage channel');
      await pickSettingsSection(channelSettings, 'Posting');
      await snap(`teams-channel-settings-${theme}.png`);
      await load(`?saved=bots&theme=${theme}`);
      await wait(`document.querySelector('.bots-page')?.getClientRects().length > 0 && document.querySelectorAll('nav[aria-label="Bots"] button[aria-expanded]:not([aria-haspopup])').length === 3`);
      await delay(500);
      await snap(`bots-${theme}.png`);
      // The Bot's own page and the title of a chat of the Bot, which carry the avatar of the cards and of the Teams views.
      await run(`Array.from(document.querySelectorAll('.bots-card')).find(card => card.querySelector('.bot-card-name').textContent === 'Fixture Bot').click()`);
      await wait(`document.querySelector('.bots-detail-header h1')?.textContent === 'Fixture Bot'`);
      await delay(300);
      await snap(`bots-detail-${theme}.png`);
      await run(`Array.from(document.querySelectorAll('.bots-detail-actions button')).find(button => button.textContent.trim() === 'New chat').click()`);
      await wait(`document.querySelector('.desktop-topbar-project[title="Fixture Bot"]')`);
      await delay(500);
      await snap(`bot-chat-${theme}.png`);
    }
    // Beyond those, for a look at the places a layout gives way first: the panel's Bots tab, the narrowest window with the panel open, and Teams without an account.
    await load('?saved=teams&theme=light');
    await wait(`document.querySelectorAll('${sidebar} [data-row]').length === 4`);
    await click(row('chan-general'));
    await wait(`document.querySelectorAll('.teams-conversation .tw-msg').length === 7`);
    await openTeamSettings();
    await pickSettingsSection(teamSettings, 'Bots');
    await delay(500);
    await snap('teams-drawer-bots-light.png');
    await setViewport(900, 700);
    await delay(500);
    await snap('teams-narrow-light.png');
    await setViewport(1280, 850);
    await load('?signedOut=1&saved=teams&theme=light');
    await wait(`document.querySelector('main.desktop-main section h2')`);
    await delay(300);
    await snap('teams-signed-out-light.png');
  }

  assert.deepEqual(errors, []);
  console.log(JSON.stringify(result));
  win.destroy(); app.exit(0);
} catch (error) { console.error(error, '\nconsole errors:', errors); win.destroy(); app.exit(1); }
}
void main().catch(error => { console.error(error); app.exit(1); });
