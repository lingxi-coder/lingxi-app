import { runSettingsFixture } from './settings-screen-process.mjs';
import { configureFixtureWindow, settleFixtureAnimations } from './electron-test-environment.mjs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { app, BrowserWindow } from 'electron';

const url = process.argv.find(arg => arg.startsWith('http://'));
const fixtureUrl = new URL(url);
assert.equal(fixtureUrl.hostname, '127.0.0.1');
assert.equal(fixtureUrl.pathname, '/bots-sidebar-fixture.html');
app.setPath('userData', process.env.LINGXI_TEST_USER_DATA);
async function main() {
await app.whenReady();
const win = new BrowserWindow({ show: false, useContentSize: true, width: 1280, height: 850, webPreferences: { sandbox: true, backgroundThrottling: false } });
const errors = [];
win.webContents.on('console-message', details => { if (details.level === 'error' || details.level === 3) errors.push(details.message); });
const run = script => {
  const current = new URL(win.webContents.getURL());
  assert.equal(current.origin + current.pathname, fixtureUrl.origin + fixtureUrl.pathname);
  return win.webContents.executeJavaScript(script);
};
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function wait(expression) {
  for (let i = 0; i < 250; i++) { if (await run(expression)) return; await delay(20); }
  throw new Error(`Timed out: ${expression}\n${await run('document.body.innerText')}`);
}
const click = selector => run(`document.querySelector(${JSON.stringify(selector)}).click()`);
const rail = name => `.desktop-nav-rail [aria-label="${name}"]`;
const sidebar = 'nav[aria-label="Bots"]';
const botRow = name => `${sidebar} button[title="${name}"]`;
const railButtons = attribute => run(`Array.from(document.querySelectorAll('.desktop-nav-rail button[${attribute}]')).map(button => button.getAttribute('aria-label'))`);
const marked = async () => {
  const active = await run(`Array.from(document.querySelectorAll('.desktop-nav-rail button[data-active=true], .desktop-nav-rail button.desktop-rail-workspace[aria-current=page]')).map(button => button.getAttribute('aria-label'))`);
  assert.deepEqual(await railButtons('aria-current="page"'), active, 'aria-current is on the buttons that are marked');
  return active;
};
const press = name => run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(name)}, bubbles: true, cancelable: true }))`);
const focused = () => run(`document.activeElement?.dataset?.row ?? document.activeElement?.textContent`);
const rows = () => run(`Array.from(document.querySelectorAll('${'nav[aria-label="Bots"]'} [data-row]')).map(row => [row.dataset.row, row.tabIndex])`);
const shown = selector => run(`document.querySelector(${JSON.stringify(selector)})?.getClientRects().length > 0`);
const calls = () => run('window.fixtureCalls');
const menuAction = action => run(`window.applicationMenuAction(${JSON.stringify(action)})`);
const key = name => run(`document.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(name)}, bubbles: true, cancelable: true }))`);
const rightClick = selector => run(`document.querySelector(${JSON.stringify(selector)}).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 160 }))`);
const menuItems = () => run(`Array.from(document.querySelectorAll('[role="menu"] [role="menuitem"]')).map(item => item.textContent.trim())`);
const settings = 'dialog.bots-settings-dialog:modal';
const settingsName = `${settings} .tw-dialog-heading-text p`;
const closeSettings = `${settings} .tw-dialog-heading [aria-label="Close"]`;
const prompt = 'dialog.bots-prompt:modal';
async function snapshot(name) {
  if (!process.env.LINGXI_BOT_SETTINGS_SHOTS) return;
  await delay(100);
  const rect = await run(`(() => {
    const r = document.querySelector('${settings}').getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
  })()`);
  const image = await win.webContents.capturePage(rect);
  await writeFile(join(process.env.LINGXI_BOT_SETTINGS_SHOTS, name + '.png'), image.resize({ width: rect.width }).toPNG());
}
const result = {};
try {
  // The window opens to Projects.
  const start = new URL(url);
  if (process.env.LINGXI_BOT_SETTINGS_LIGHT) start.searchParams.set('theme', 'light');
  await win.loadURL(start.href);
  await configureFixtureWindow(win, { measureFrames: true });
  await wait(`document.querySelector('${rail('Bots')}')`);
  assert.deepEqual(await run(`Array.from(document.querySelectorAll('.desktop-nav-rail button')).map(button => button.getAttribute('aria-label'))`),
    ['Private chats', 'Projects', 'Bots', 'Teams', 'Friends', 'Apps', 'Datasets', 'Scheduled tasks', 'Review changes', 'Settings']);
  assert.equal(await run(`document.querySelector('.desktop-rail-divider').previousElementSibling.getAttribute('aria-label')`), 'Datasets');
  assert.deepEqual(await marked(), ['Projects']);
  assert.equal(await shown('.sidebar-new-chat'), true);
  assert.equal(await run(`Array.from(document.querySelectorAll('.desktop-sidebar .sidebar-primary-action')).some(button => /^(Teams|Bots)$/.test(button.textContent.trim()))`), false, 'and does not repeat the rail');
  result.railGroups = true;

  // Bots mode: the Bots page in the main area, the Bots most recently used first in the sidebar, and the mode saved.
  await click(rail('Bots'));
  await wait(`document.querySelector('.bots-page')?.getClientRects().length > 0`);
  await wait(`document.querySelectorAll('${sidebar} button[aria-expanded]:not([aria-haspopup])').length === 2`);
  assert.deepEqual(await marked(), ['Bots']);
  assert.deepEqual(await run(`Array.from(document.querySelectorAll('${sidebar} button[aria-expanded]:not([aria-haspopup])')).map(button => button.title)`), ['Beta', 'Alpha']);
  assert.equal(await run(`Boolean(document.querySelector('.sidebar-new-chat'))`), false, 'the projects and their actions are Home\'s');
  assert.deepEqual((await calls()).filter(call => call[0] === 'updateSettings').at(-1), ['updateSettings', { sidebar: { mode: 'bots' } }]);
  assert.deepEqual(await rows(), [['bot/beta', 0], ['bot/alpha', -1]], 'the Bots are rows of one list, and Tab reaches the first of them');
  result.botsMode = true;

  // Opening a Bot lists its chats newest first, five to begin with; which Bots are open is saved.
  await click(botRow('Alpha'));
  await wait(`document.querySelectorAll('${sidebar} [data-session-id]').length === 5`);
  assert.deepEqual(await run(`Array.from(document.querySelectorAll('${sidebar} [data-session-id]')).map(row => row.title)`),
    ['Plan the launch', 'Weekly notes', 'Draft the post', 'Fix the intro', 'Release checklist']);
  assert.match(await run(`Array.from(document.querySelectorAll('${sidebar} button')).find(button => /Show more/.test(button.textContent))?.textContent ?? ''`), /Show more \(2\)/);
  assert.deepEqual((await calls()).filter(call => call[0] === 'updateSettings').at(-1), ['updateSettings', { sidebar: { expandedBots: ['alpha'] } }]);
  await run(`Array.from(document.querySelectorAll('${sidebar} button')).find(button => /Show more/.test(button.textContent)).click()`);
  await wait(`document.querySelectorAll('${sidebar} [data-session-id]').length === 7`);
  await run(`Array.from(document.querySelectorAll('${sidebar} button')).find(button => /Show less/.test(button.textContent)).click()`);
  await wait(`document.querySelectorAll('${sidebar} [data-session-id]').length === 5`);
  assert.deepEqual(await rows(), [['bot/beta', 0], ['bot/alpha', -1], ['chat/alpha/a-1', -1], ['chat/alpha/a-2', -1], ['chat/alpha/a-3', -1], ['chat/alpha/a-4', -1], ['chat/alpha/a-5', -1]],
    'a Bot\'s chats follow it in the list');
  assert.deepEqual(await run(`Array.from(document.querySelectorAll('${sidebar} *')).filter(element => element.getClientRects().length > 0 && Array.from(element.childNodes).some(node => node.nodeType === 3 && node.textContent.trim())).map(element => [element.className || element.tagName, getComputedStyle(element).fontSize]).filter(([, size]) => parseFloat(size) < 11)`),
    [], 'no text of the sidebar is below 11px');
  result.chatsListed = true;

  // The arrow keys move the focus down and up the list, Home and End go to its ends, and the stop for Tab goes where the focus does.
  await run(`document.querySelector('${botRow('Beta')}').focus()`);
  assert.equal(await focused(), 'bot/beta');
  await press('ArrowDown'); assert.equal(await focused(), 'bot/alpha');
  await press('ArrowDown'); assert.equal(await focused(), 'chat/alpha/a-1');
  await press('ArrowDown'); assert.equal(await focused(), 'chat/alpha/a-2');
  assert.deepEqual((await rows()).filter(([, tabIndex]) => tabIndex === 0), [['chat/alpha/a-2', 0]], 'one stop for Tab, where the focus is');
  await press('End'); assert.equal(await focused(), 'chat/alpha/a-5');
  await press('ArrowDown'); assert.equal(await focused(), 'chat/alpha/a-5', 'the list does not go round');
  await press('ArrowUp'); assert.equal(await focused(), 'chat/alpha/a-4');
  await press('Home'); assert.equal(await focused(), 'bot/beta');
  await press('ArrowUp'); assert.equal(await focused(), 'bot/beta');
  assert.deepEqual((await rows()).filter(([, tabIndex]) => tabIndex === 0), [['bot/beta', 0]]);
  // Other keys do not move the focus: a letter leaves it where it is.
  await press('a'); assert.equal(await focused(), 'bot/beta');
  result.rowKeys = true;

  // A chat opens in the chat view, the sidebar stays in Bots mode, and the chat is the marked row.
  await click(`${sidebar} [data-session-id="a-2"]`);
  await wait(`document.querySelector('${sidebar} [data-session-id="a-2"][aria-current="page"]')`);
  assert.equal(await shown('.bots-page'), false);
  assert.deepEqual(await marked(), ['Bots']);
  assert.deepEqual((await calls()).filter(call => call[0] === 'openSession'), [['openSession', 'alpha', 'a-2', '/fixture/transcripts/a-2.jsonl']]);
  assert.equal(await run(`Boolean(document.querySelector('.beta-rich-prompt'))`), true);
  result.chatOpens = true;

  // The global page and a Bot's settings share device policy, but authorizing
  // one Bot must never authorize the other. Only the fixture handles OS links.
  const chatComputer = '.desktop-main .bot-desktop:not(.bd-edit)';
  await wait(`document.querySelector('${chatComputer} button[aria-expanded]')?.textContent.includes('Computer Use')`);
  await click(chatComputer + ' button[aria-expanded]');
  await run(`[...document.querySelectorAll('${chatComputer} button')].find(b => b.textContent === 'Settings for this computer').click()`);
  const botChoice = '.computer-use-bots select';
  await wait(`document.querySelectorAll('${botChoice} option').length === 3`);
  const chooseBot = bot => run(`(() => { const picker = document.querySelector('${botChoice}'); picker.value = '${bot}'; picker.dispatchEvent(new Event('change', {bubbles:true})); })()`);
  assert.equal(await run(`document.querySelector('${botChoice}').value`), '');
  await chooseBot('alpha');
  await wait(`document.querySelector('.computer-use-bots .bd-copy')?.textContent.includes("Not authorized")`);
  await click('.computer-use-bots .bd-row:has(.bd-copy) button');
  await wait(`document.querySelector('.computer-use-bots .bd-copy')?.textContent.includes("Authorized")`);
  assert.equal(await run(`document.querySelector('.settings-content-scroll').scrollWidth > document.querySelector('.settings-content-scroll').clientWidth`), false);
  if (process.env.LINGXI_BOT_SETTINGS_SHOTS) {
    await delay(100);
    const image = await win.webContents.capturePage();
    await writeFile(join(process.env.LINGXI_BOT_SETTINGS_SHOTS, 'computer-use-with-bot.png'), image.resize({ width: 1280 }).toPNG());
  }
  await chooseBot('beta');
  await wait(`document.querySelector('.computer-use-bots .bd-copy')?.textContent.includes("Not authorized")`);
  await click('[aria-label="Open System Settings → Accessibility"]');
  await click('[aria-label="Open System Settings → Screen Recording"]');
  assert.deepEqual((await calls()).filter(call => call[0] === 'systemSettings').map(call => call[1]), ['accessibility', 'screen_recording']);
  await click('[aria-label="Manage browser"]');
  await wait(`document.querySelector('[aria-label="Enable full CDP access"]')?.disabled === false`);
  await click('[aria-label="Enable full CDP access"]');
  await wait(`document.querySelector('[aria-label="Enable full CDP access"]')?.getAttribute('aria-checked') === 'true'`);
  await click('.settings-back-button');
  await wait(`!document.querySelector('.settings-back-button') && document.querySelector('${chatComputer} option[value=local]')`);
  await run(`(() => { const picker = document.querySelector('${chatComputer} select'); picker.value = 'local'; picker.dispatchEvent(new Event('change', {bubbles:true})); })()`);
  await wait(`document.querySelector('${chatComputer} .bd-modes button')?.getAttribute('aria-pressed') === 'true'`);
  await run(`[...document.querySelectorAll('${chatComputer} button')].find(b => b.textContent === 'Controlled devices').click()`);
  await wait(`document.querySelector('.bots-tabs [aria-selected=true]')?.textContent.trim() === 'Computer Use' && document.querySelector('.bd-edit .bd-copy')?.textContent.includes("Authorized")`);
  await click('.bd-edit .bd-row:has(.bd-copy) button');
  await wait(`document.querySelector('.bd-edit .bd-copy')?.textContent.includes("Not authorized")`);
  await click('.bots-settings-scroll [aria-label="Manage browser"]');
  await wait(`document.querySelector('[aria-label="Enable full CDP access"]')?.getAttribute('aria-checked') === 'true'`);
  await click('[aria-label="Enable full CDP access"]');
  await wait(`document.querySelector('[aria-label="Enable full CDP access"]')?.getAttribute('aria-checked') === 'false'`);
  await click(closeSettings);
  await wait(`!document.querySelector('${settings}') && !document.querySelector('${chatComputer} option[value=local]')`);
  await click(chatComputer + ' button[aria-expanded]');

  const failedChat = `${sidebar} [data-session-id="a-5"]`;
  const rowTop = () => run(`document.querySelector('${failedChat}').getBoundingClientRect().top`);
  const beforeFailure = await rowTop();
  for (let attempt = 1; attempt <= 2; attempt++) {
    await click(failedChat);
    await wait(`document.querySelector('.desktop-main .desktop-notification[role="alert"]')?.innerText.includes('denyWrite')`);
    assert.equal(await rowTop(), beforeFailure);
    assert.equal(await run(`document.querySelectorAll('.desktop-notification[role="alert"]').length`), 1);
    assert.equal(await run(`document.querySelector('${sidebar}').innerText.includes('denyWrite')`), false);
    assert.doesNotMatch(await run(`document.querySelector('.desktop-notification').innerText`), /private|test-bot|Remove it/);
  }
  await wait(`window.fixtureCalls.filter(call => call[0] === 'openSession' && call[2] === 'a-5').length === 2`);
  await click('.desktop-notification-close');
  await wait(`!document.querySelector('.desktop-notification')`);

  // Apps owns a separate workspace with its own sidebar; the existing Bot chat remains in the Bots tree.
  await click(rail('Apps'));
  await wait(`document.querySelector('${rail('Apps')}[data-active]')`);
  await wait(`document.querySelector('.local-apps-sidebar')`);
  assert.deepEqual(await marked(), ['Apps']);
  assert.equal(await shown(sidebar), false);
  assert.equal(await shown('.local-apps-sidebar'), true);
  await click(rail('Bots'));
  await wait(`document.querySelector('${sidebar} [data-session-id="a-2"]')`);
  assert.equal(await shown('.bots-page'), true);
  await click(`${sidebar} [data-session-id="a-2"]`);
  await wait(`document.querySelector('${sidebar} [data-session-id="a-2"][aria-current="page"]')`);
  assert.equal((await calls()).some(call => call[0] === 'openSession' && !call[2]), false, 'workspace switches do not create a Bot chat');
  result.appsWorkspace = true;

  // Cron replaces the sidebar with its task list.
  await click(rail('Scheduled tasks'));
  await wait(`document.querySelector('.desktop-sidebar .scheduled-master')`);
  assert.deepEqual(await marked(), ['Scheduled tasks']);
  assert.equal(await shown(sidebar), false);
  assert.equal(await run(`Boolean(document.querySelector('.desktop-main .scheduled-master'))`), false);
  assert.equal(await run(`Boolean(document.querySelector('[data-conversation-space], .desktop-sidebar-brand .sidebar-header-icon'))`), false);
  result.pageKeepsMode = true;

  // The View menu opens Projects and restores the previous project session.
  await menuAction('home');
  await wait(`!document.querySelector('${sidebar}') && document.querySelector('.sidebar-new-chat')`);
  assert.deepEqual(await marked(), ['Projects']);
  assert.equal(await run(`window.lingxi.bootstrap().then(state => state.activeSession.sessionId)`), 'project-session');
  await menuAction('bots');
  await wait(`document.querySelector('${sidebar}')`);
  assert.deepEqual(await marked(), ['Bots']);
  assert.equal(await shown('.bots-page'), true);
  await click(`${sidebar} [data-session-id="a-2"]`);
  await wait(`document.querySelector('${sidebar} [data-session-id="a-2"][aria-current="page"]')`);
  await menuAction('toggle-sidebar');
  await wait(`document.querySelector('.desktop-navigation')?.getAttribute('data-collapsed') === 'true'`);
  await menuAction('toggle-sidebar');
  await wait(`!document.querySelector('.desktop-navigation')?.hasAttribute('data-collapsed')`);
  result.viewMenu = true;

  const toolbarHeight = () => run("document.querySelector('.desktop-window-toolbar').getBoundingClientRect().height");
  const chatToolbarHeight = await toolbarHeight();
  await click('[aria-label="Open Bot"]');
  await wait(`document.querySelector('${settingsName}')?.textContent === 'Alpha'`);
  assert.equal(await toolbarHeight(), chatToolbarHeight, 'opening Bot settings keeps the desktop toolbar height');
  assert.equal(await shown('.beta-rich-prompt'), true, 'the active chat stays on screen underneath');
  assert.equal(await shown('.bots-page'), false, 'opening the popup does not switch to the Bots page');
  assert.equal(await run(`document.querySelector('${settings}').querySelector('h1').textContent`), 'Bot settings');
  assert.deepEqual(await marked(), ['Bots']);
  const expectedTabs = ['Routines', 'Tasks', 'General', 'Persona', 'Memory', 'Skills', 'Folders', 'Computer Use', 'Permissions', 'Sandbox', 'Scope', 'Auto-reply', 'Voice', 'Package & Market'];
  assert.deepEqual(await run(`Array.from(document.querySelectorAll('.bots-tabs button')).map(button => button.textContent.trim())`), expectedTabs);
  // The sections are a tablist: one tab in the tab order, the selected one, which the panel is labelled by; the arrow keys, Home and End move to a tab and select it.
  const tabs = '.bots-tabs[role="tablist"] [role="tab"]';
  const orientation = value => `document.querySelector('.bots-tabs')?.getAttribute('aria-orientation') === '${value}'`;
  const selectedTab = () => run(`document.querySelector('${tabs}[aria-selected="true"]')?.textContent.trim()`);
  await wait(orientation('vertical'));
  assert.equal(await run(`document.querySelectorAll('${tabs}').length`), expectedTabs.length);
  assert.equal(await selectedTab(), 'General');
  assert.equal(await run(`document.querySelectorAll('.bots-tabs button:not([role="tab"])').length`), 0, 'every button of the strip is a tab');
  assert.deepEqual(await run(`Array.from(document.querySelectorAll('${tabs}')).filter(tab => tab.tabIndex === 0).map(tab => tab.textContent)`), ['General'], 'only the selected tab is reached by Tab');
  assert.equal(await run(`(() => { const tab = document.querySelector('${tabs}[aria-selected="true"]'); const panel = document.querySelector('[role="tabpanel"]'); return tab.getAttribute('aria-controls') === panel.id && panel.getAttribute('aria-labelledby') === tab.id; })()`), true, 'the tab and its panel name each other');
  assert.equal(await run(`document.querySelectorAll('.bots-tabs [aria-current]').length`), 0, 'selected is aria-selected here, not aria-current');
  // Exercise classic scrollbars even on macOS with overlay scrollbars enabled.
  const scrollbarStyle = await win.webContents.insertCSS(`
    .tw-dialog.bots-settings-dialog:modal { animation: none !important; }
    .bots-settings-dialog .bots-settings-scroll { scrollbar-color: auto; scrollbar-width: auto; }
    .bots-settings-dialog .bots-settings-scroll::-webkit-scrollbar { width: 12px; }
  `);
  const selectSettingsTab = name => run(`Array.from(document.querySelectorAll('${tabs}')).find(tab => tab.textContent.trim() === ${JSON.stringify(name)}).click()`);
  const measureLayout = () => run(`(() => {
    const nav = document.querySelector('.bots-settings-nav').getBoundingClientRect();
    const title = document.querySelector('.bots-detail-section-title').getBoundingClientRect();
    const body = document.querySelector('.bots-settings-scroll');
    const section = body.firstElementChild;
    if (!section) throw new Error('Missing settings content for ' + document.querySelector('.bots-detail-section-title').textContent);
    const { x, width } = section.getBoundingClientRect();
    const css = getComputedStyle(section);
    return { navX: nav.x, navY: nav.y, titleX: title.x, titleY: title.y, x, width,
      overflow: body.scrollWidth > body.clientWidth, border: css.borderInlineStartWidth, padding: css.paddingInlineStart };
  })()`);
  const layout = async () => {
    await settleFixtureAnimations(win.webContents, '.bots-tabpanel');
    return measureLayout();
  };
  await wait(`document.querySelector('.bots-general-fields')`);
  assert.equal(await run(`(() => {
    const panel = document.querySelector('.bots-tabpanel').getBoundingClientRect();
    const footer = document.querySelector('.bots-savebar').getBoundingClientRect();
    const description = document.querySelector('.bots-general-fields textarea').getBoundingClientRect();
    return footer.top >= panel.bottom - 1 && description.height < 140;
  })()`), true, 'the description fits its configured rows and Save stays below the scroll area');
  const general = await layout();
  assert.equal(general.x, general.titleX, 'content starts at the page heading');
  assert.equal(general.border, '0px');
  assert.equal(general.padding, '0px');
  assert.equal(general.overflow, false);
  await selectSettingsTab('Tasks');
  await wait(`document.querySelectorAll('.bots-task').length === 16`);
  assert.equal(await run(`(() => { const page = document.querySelector('.bots-settings-scroll'); return page.scrollHeight > page.clientHeight && page.offsetWidth - page.clientWidth >= 12; })()`), true);
  assert.deepEqual(await layout(), general, 'the Tasks scrollbar and list keep the General layout');
  await run(`document.querySelector('.bots-settings-scroll').scrollTop = 120`);
  assert.equal(await run(`document.querySelector('.bots-settings-scroll').scrollTop`), 120);
  assert.equal((await layout()).navY, general.navY, 'scrolling Tasks keeps the navigation anchored');
  await selectSettingsTab('General');
  assert.deepEqual(await layout(), general, 'switching back from scrolled Tasks restores the common inset');
  await run('window.fixtureScope()');
  for (const [width, direction] of [[1280, 'vertical'], [760, 'horizontal'], [430, 'horizontal']]) {
    win.setContentSize(width, 850);
    await wait(orientation(direction));
    await selectSettingsTab('General');
    const sharedLayout = await layout();
    assert.equal(sharedLayout.overflow, false);
    assert.equal(sharedLayout.x, sharedLayout.titleX);
    for (const name of expectedTabs) {
      await selectSettingsTab(name);
      if (name === 'Computer Use') {
        await wait(`document.querySelector('.bots-settings-scroll [aria-label="Allow computer use"]')?.disabled === false`);
        await wait(`document.querySelector('.bd-edit .bd-copy')?.textContent.includes("This Mac")`);
        assert.equal(await shown('.bots-savebar'), false, 'device settings save independently');
        assert.equal(await shown('.bots-settings-scroll [aria-label="App permission for Docker"]'), true);
        assert.equal(await shown('.bots-settings-scroll [aria-label="Revoke permanent access to Finder"]'), true);
        await click('.bd-edit .bd-row:has(.bd-copy) button');
        await wait(`document.querySelector('.bd-edit .bd-copy')?.textContent.includes("Authorized")`);
        await click('.bd-edit .bd-row:has(.bd-copy) button');
        await wait(`document.querySelector('.bd-edit .bd-copy')?.textContent.includes("Not authorized")`);
        await run('window.computerSettingsFixture.external(false)');
        await wait(`document.querySelector('.bots-settings-scroll [aria-label="Allow computer use"]').getAttribute('aria-checked') === 'false'`);
        await wait(`document.querySelector('.bd-edit .bd-row:has(.bd-copy) button')?.disabled === true`);
        await click('.bots-settings-scroll [aria-label="Allow computer use"]');
        await wait(`document.querySelector('.bots-settings-scroll [aria-label="Allow computer use"]').getAttribute('aria-checked') === 'true'`);
        assert.equal(await run('window.computerSettingsFixture.commands.at(-1)?.action'), 'setEnabled');
        await click('.bots-settings-scroll [aria-label="Manage browser"]');
        await wait(`document.activeElement?.textContent === 'Browser'`);
        assert.equal(await shown('.bots-settings-scroll [aria-label="Default browsing permission"]'), true);
        assert.equal((await layout()).overflow, false, 'browser settings fit the dialog');
        await snapshot(width + '-Browser');
        await click('.bots-settings-scroll .computer-browser-breadcrumb button');
        await wait(`document.activeElement?.getAttribute('aria-label') === 'Manage browser'`);
        await run('document.querySelector(".bots-settings-scroll").scrollTop = 0');
      }
      if (name === 'Scope') {
        await wait(`document.querySelector('.bots-scope')?.textContent.includes('Weekly briefs') && document.querySelector('.bots-scope')?.textContent.includes('#weekly')`);
        assert.equal(await run(`document.querySelector('.bots-scope section').querySelectorAll('button, input').length`), 0);
      }
      await snapshot(width + '-' + name);
      assert.equal(await run(`document.querySelector('.bots-settings-scroll').scrollTop`), 0, name);
      assert.deepEqual(await layout(), sharedLayout, `${direction} layout for ${name}`);
    }
  }
  win.setContentSize(1280, 850);
  await wait(orientation('vertical'));
  await selectSettingsTab('General');
  // Exercise localization without selecting sections by translated display text.
  await run("window.settingsLanguage('zh-Hans')");
  await wait(`document.querySelector('.bots-detail-section-title')?.textContent !== 'General'`);
  for (const [index, name] of expectedTabs.entries()) {
    await run(`document.querySelectorAll('${tabs}')[${index}].click()`);
    if (name === 'Computer Use') await wait(`document.querySelector('.bots-settings-scroll [aria-label="允许电脑控制"]')?.disabled === false`);
    if (name === 'Scope') await wait(`document.querySelector('.bots-scope')?.textContent.includes('Weekly briefs')`);
    assert.equal((await layout()).overflow, false, name);
    await snapshot('zh-' + name);
  }
  await run("window.settingsLanguage('en')");
  await selectSettingsTab('General');
  await win.webContents.removeInsertedCSS(scrollbarStyle);

  await run(`document.querySelector('${tabs}[aria-selected="true"]').focus()`);
  await press('ArrowDown');
  await wait(`document.activeElement?.textContent === 'Persona' && document.activeElement.getAttribute('aria-selected') === 'true'`);
  assert.equal(await selectedTab(), 'Persona', 'moving to a tab selects it');
  assert.equal(await run(`document.querySelector('[role="tabpanel"]').getAttribute('aria-labelledby') === document.activeElement.id`), true);
  await press('End');
  await wait(`document.activeElement?.textContent.trim() === 'Package & Market' && document.activeElement.getAttribute('aria-selected') === 'true'`);
  await press('ArrowDown');
  await wait(`document.activeElement?.textContent === 'Routines' && document.activeElement.getAttribute('aria-selected') === 'true'`);
  await press('ArrowUp');
  await wait(`document.activeElement?.textContent.trim() === 'Package & Market' && document.activeElement.getAttribute('aria-selected') === 'true'`);
  await press('Home');
  await wait(`document.activeElement?.textContent === 'Routines' && document.activeElement.getAttribute('aria-selected') === 'true'`);
  assert.deepEqual(await run(`Array.from(document.querySelectorAll('${tabs}')).filter(tab => tab.tabIndex === 0).map(tab => tab.textContent)`), ['Routines'], 'the tab in the tab order goes with the selection');
  await press('ArrowRight');
  assert.equal(await selectedTab(), 'Routines');
  await press('End');
  await wait(`Boolean(document.querySelector('.bots-market-skill-list input'))`);
  assert.equal(await run(`(() => {
    const option = document.querySelector('.bots-market-skill-list label');
    const box = option.querySelector('input').getBoundingClientRect();
    const label = option.querySelector('span').getBoundingClientRect();
    return box.width < 24 && label.left > box.right && label.top < box.bottom && label.bottom > box.top;
  })()`), true, 'the checkbox stays inline with the skill name');
  assert.equal(await run(`getComputedStyle(document.querySelector('.bots-market-grid')).gridTemplateColumns.split(' ').length`), 2);
  await click('.bots-market-skill-list label');
  await run(`(() => {
    const set = (name, value) => {
      const field = document.querySelector('[name="' + name + '"]');
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, value);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    };
    set('license', 'MIT');
    set('licenseText', 'Fixture license text');
  })()`);
  await run(`document.querySelector('.bots-market-form').requestSubmit()`);
  await wait(`Boolean(document.querySelector('.bots-market-files details'))`);
  await wait(`document.activeElement?.textContent === 'Review package contents'`);
  assert.deepEqual((await calls()).find(call => call[0] === 'market' && call[1].action === 'prepare')[1].selection.skills, ['weekly-notes']);
  const reviewActionsDisabled = () => run(`Array.from(document.querySelectorAll('.bots-market-footer .bots-market-actions button'), button => button.disabled)`);
  assert.deepEqual(await reviewActionsDisabled(), [true, true]);
  await click('.bots-market-confirm');
  assert.deepEqual(await reviewActionsDisabled(), [false, false]);
  const exportButton = '.bots-market-footer .bots-market-actions button:first-child';
  await click(exportButton);
  await wait(`!document.querySelector('${exportButton}').disabled`);
  assert.equal((await calls()).filter(call => call[0] === 'market' && call[1].action === 'export').length, 1);
  assert.equal(await run(`document.querySelector('.bots-market [role="status"]')?.textContent ?? ''`), '', 'a cancelled dialog reports no success');
  await click(exportButton);
  await wait(`document.querySelector('.bots-market [role="alert"]')?.textContent === 'Export failed'`);
  assert.equal(await run(`document.querySelector('.bots-market [role="status"]')?.textContent ?? ''`), '');
  await click(exportButton);
  await wait(`document.querySelector('.bots-market [role="status"]')?.textContent === 'Reviewed Bot package export completed.'`);
  await click('.bots-market-secondary');
  await wait(`Boolean(document.querySelector('.bots-market-form'))`);
  assert.equal(await run(`document.querySelector('input[name="skills"]').checked`), true, 'selection is kept when leaving review');
  win.setContentSize(760, 850);
  await wait(orientation('horizontal'));
  assert.equal(await run(`getComputedStyle(document.querySelector('.bots-market-grid')).gridTemplateColumns.split(' ').length`), 1);
  await run(`document.querySelector('${tabs}[aria-selected="true"]').focus()`);
  await press('ArrowLeft');
  await wait(`document.activeElement?.textContent === 'Voice' && document.activeElement.getAttribute('aria-selected') === 'true'`);
  await press('ArrowLeft');
  await wait(`document.activeElement?.textContent === 'Auto-reply' && document.activeElement.getAttribute('aria-selected') === 'true'`);
  win.setContentSize(1280, 850);
  await wait(orientation('vertical'));
  await run(`Array.from(document.querySelectorAll('${tabs}')).find(tab => tab.textContent === 'General').click()`);
  await wait(`document.querySelector('${tabs}[aria-selected="true"]')?.textContent === 'General'`);
  await win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  await wait(`!document.querySelector('${settings}')`);
  assert.equal(await shown('.beta-rich-prompt'), true);
  assert.equal(await shown('.bots-page'), false);
  assert.equal(await run(`document.activeElement?.getAttribute('aria-label')`), 'Open Bot');
  result.botPageFromTitle = true;
  assert.ok((await calls()).filter(call => call[0] === 'directory').every(call => call[1] === ''));
  // The Teams workspace also watches its own directory. Check the change relative to that baseline.
  const directoryCount = async () => (await calls()).reduce((n, [key]) => n + (key === 'directory' ? 1 : key === 'closeDirectory' ? -1 : 0), 0);
  const beforeScope = await directoryCount();

  // Channel names are read-only. Scope and Auto-reply still commit together, with the original revision.
  await click('[aria-label="Open Bot"]');
  await wait(`document.querySelector('.bots-general-fields')`);
  await selectSettingsTab('Scope');
  const briefs = '.bots-scope [role="switch"][aria-label^="Weekly briefs"]';
  await wait(`document.querySelector('${briefs}')`);
  assert.equal(await directoryCount(), beforeScope + 1);
  await click(briefs);
  await click('.bots-scope [aria-label="May open review cases: briefs"]');
  await click('.bots-scope-summary button');
  await wait(`document.querySelector('${briefs}')?.getAttribute('aria-checked') === 'true'`);
  await selectSettingsTab('Auto-reply');
  assert.equal(await directoryCount(), beforeScope);
  const inputValue = (selector, value) => run(`(() => {
    const field = document.querySelector(${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, ${JSON.stringify(value)});
    field.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await inputValue('.bots-reply-add input', 'billing');
  await click('.bots-reply-add button');
  await click('.bots-reply-quiet [role="switch"]');
  await wait(`document.querySelectorAll('.bots-reply-times input').length === 2`);
  await inputValue('.bots-reply-number', 'invalid');
  await wait(`document.querySelector('.bots-reply [role="alert"]') && document.querySelector('.bots-savebar button').disabled`);
  await inputValue('.bots-reply-number', '15');
  await run(`document.querySelector('.bots-reply-approval select').value = 'always';
    document.querySelector('.bots-reply-approval select').dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('.bots-settings-scroll').scrollTop = 9999;`);
  await snapshot('Auto-reply-log');
  await selectSettingsTab('Voice');
  const voiceSelect = (index, value) => run(`(() => {
    const field = document.querySelectorAll('.bots-tabpanel select')[${index}];
    field.value = ${JSON.stringify(value)};
    field.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await wait(`document.querySelector('.bots-tabpanel select')?.value === 'follow'`);
  await voiceSelect(0, 'voice');
  await voiceSelect(1, '0');
  await wait(`document.querySelectorAll('.bots-tabpanel select').length === 4`);
  await voiceSelect(2, '1');
  await voiceSelect(3, '3');
  const preview = '.bots-tabpanel .bots-row-actions button:first-child';
  await click(preview);
  await wait(`document.querySelector('.bots-tabpanel select').disabled`);
  await click(preview);
  await wait(`!document.querySelector('.bots-tabpanel select').disabled`);
  assert.deepEqual((await calls()).filter(call => call[0] === 'sample'), [['sample', 1.25]]);
  await snapshot('Voice');
  await selectSettingsTab('Skills');
  const skillSwitch = name => `.bots-skill-selection [role="switch"][aria-label="${name}"]`;
  const enabled = name => run(`document.querySelector('${skillSwitch(name)}').getAttribute('aria-checked') === 'true'`);
  await wait(`document.querySelector('${skillSwitch('local-app')}')`);
  assert.deepEqual(await run(`Array.from(document.querySelectorAll('.bots-skill-state'), el => el.textContent)`),
    ['Loaded', 'Loaded in 1 of 2', 'Not loaded']);
  assert.equal(await enabled('local-app'), true);
  const filterSkills = value => run(`(() => {
    const filter = document.querySelector('.bots-skill-filters select');
    filter.value = '${value}';
    filter.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await filterSkills('chat');
  assert.equal(await shown(skillSwitch('local-app')), false);
  assert.equal(await enabled('document-authoring'), true);
  await filterSkills('available');
  assert.equal(await shown('.bots-skill-selection [aria-label="Add daily-agenda"]'), true);
  await filterSkills('all');
  assert.equal(await enabled('local-app'), true, 'a display filter must not edit the template');
  await run(`Array.from(document.querySelectorAll('.bots-skills-toolbar button')).find(button => button.textContent === 'New skill').click()`);
  await wait(`document.querySelector('.bots-skill-editor textarea')`);
  await click('dialog.bots-prompt [aria-label="Close"]');
  await wait(`!document.querySelector('.bots-skill-editor')`);
  await click('.bots-skills-modes button:first-child');
  assert.equal(await enabled('local-app'), false);
  assert.equal(await enabled('document-authoring'), true);
  await inputValue('.bots-skill-selection input', 'summary');
  assert.equal(await run(`document.querySelectorAll('.bots-skill-selection [role="switch"]').length`), 1);
  await click(skillSwitch('weekly-notes'));
  assert.equal(await run(`document.querySelector('.bots-skills-modes [aria-pressed=true]').textContent`), 'Custom');
  await inputValue('.bots-skill-selection input', '');
  assert.equal(await enabled('document-authoring'), true);
  assert.equal(await enabled('weekly-notes'), false);
  await click('.bots-skill-selection [aria-label="Add daily-agenda"]');
  assert.equal(await enabled('daily-agenda'), true);
  assert.equal(await shown('.bots-skill-selection [aria-label="Add daily-agenda"]'), false);
  await run(`Array.from(document.querySelectorAll('.bots-skills-toolbar button')).find(button => button.textContent === 'New skill').click()`);
  await wait(`document.querySelector('.bots-skill-editor textarea')`);
  await inputValue('.bots-skill-editor label:first-child input', 'release-notes');
  await inputValue('.bots-skill-editor input[maxlength="300"]', 'Release summary');
  await inputValue('.bots-skill-editor textarea', 'Write release notes.');
  await wait(`document.querySelector('.bots-skill-editor [role="alert"]')`);
  assert.equal(await run(`Array.from(document.querySelectorAll('dialog.bots-prompt button')).find(button => button.textContent === 'Add').disabled`), true);
  await inputValue('.bots-skill-editor label:first-child input', 'weekly-release');
  await run(`Array.from(document.querySelectorAll('dialog.bots-prompt button')).find(button => button.textContent === 'Add').click()`);
  await wait(`document.querySelector('${skillSwitch('weekly-release')}')`);
  assert.equal(await enabled('weekly-release'), true);
  await click(skillSwitch('weekly-release'));
  await run(`Array.from(document.querySelectorAll('.bots-skill-selection button')).find(button => button.textContent === 'Edit skill').click()`);
  await wait(`document.querySelector('.bots-skill-editor textarea')?.value === 'Write release notes.'`);
  await inputValue('.bots-skill-editor label:first-child input', 'release-digest');
  await run(`Array.from(document.querySelectorAll('dialog.bots-prompt button')).find(button => button.textContent === 'Save').click()`);
  await wait(`document.querySelector('${skillSwitch('release-digest')}')`);
  assert.equal(await enabled('release-digest'), false);
  await click(skillSwitch('release-digest'));
  assert.equal(await run(`document.querySelector('.bots-skill-selection').textContent.includes('Pending save')`), true);
  await snapshot('Skills-custom');
  await selectSettingsTab('Tasks');
  await selectSettingsTab('Skills');
  await wait(`document.querySelector('${skillSwitch('release-digest')}')`);
  assert.equal(await enabled('daily-agenda'), true);
  assert.equal((await calls()).filter(call => call[0] === 'updateBot').length, 0);
  await click('.bots-savebar button');
  await wait(`!document.querySelector('${settings}')`);
  const updates = (await calls()).filter(call => call[0] === 'updateBot');
  assert.equal(updates.length, 1);
  const [, id, revision, { voice: savedVoice, ...patch }] = updates[0];
  assert.deepEqual([id, revision, Object.keys(patch).sort()], ['alpha', 1, ['autoReply', 'scope', 'skillAdditions', 'skillProfile']]);
  assert.deepEqual(patch.skillProfile, { mode: 'custom', enabled: ['bundled/document-authoring', 'user/daily-agenda', 'user/release-digest'] });
  assert.deepEqual(patch.skillAdditions, [
    { name: 'daily-agenda', importKey: 'daily-agenda' },
    { name: 'release-digest', description: 'Release summary', instructions: 'Write release notes.' },
  ]);
  assert.deepEqual(patch.scope, { localApps: [], datasets: [{ dataset: 'briefs', write: true, reportReview: true }] });
  assert.deepEqual(patch.autoReply.keywords, ['billing']);
  assert.ok(patch.autoReply.quietHours);
  assert.equal(patch.autoReply.cooldownSec, 15);
  assert.equal(patch.autoReply.approval, 'always');
  assert.deepEqual(savedVoice, { version: 1, reply: 'voice', service: { source: 'system' },
    voice: { source: 'system', id: 'fixture' }, rate: 1.25 });
  result.savedSettings = true;

  // A right click on a Bot: its menu, the arrow keys, Escape and where the focus goes back to.
  await rightClick(botRow('Alpha'));
  await wait(`document.querySelector('[role="menu"]')`);
  assert.deepEqual(await menuItems(), ['New chat', 'Bot settings', 'Delete Bot…']);
  await wait(`document.activeElement?.getAttribute('role') === 'menuitem'`);
  assert.equal(await run(`document.activeElement.textContent.trim()`), 'New chat');
  await key('ArrowDown');
  assert.equal(await run(`document.activeElement.textContent.trim()`), 'Bot settings');
  await key('End');
  assert.equal(await run(`document.activeElement.textContent.trim()`), 'Delete Bot…');
  await key('Escape');
  await wait(`!document.querySelector('[role="menu"]')`);
  await wait(`document.activeElement === document.querySelector('${botRow('Alpha')}')`);
  // The same menu from the button on the row, which closes it again when pressed again.
  await click(`${sidebar} [aria-label="Actions for Alpha"]`);
  await wait(`document.querySelector('[role="menu"]')`);
  assert.deepEqual(await menuItems(), ['New chat', 'Bot settings', 'Delete Bot…']);
  await click(`${sidebar} [aria-label="Actions for Alpha"]`);
  await wait(`!document.querySelector('[role="menu"]')`);
  // A chat's menu offers to open it.
  await rightClick(`${sidebar} [data-session-id="a-3"]`);
  await wait(`document.querySelector('[role="menu"]')`);
  assert.deepEqual(await menuItems(), ['Open']);
  await run(`document.querySelector('[role="menuitem"]').click()`);
  await wait(`document.querySelector('${sidebar} [data-session-id="a-3"][aria-current="page"]')`);
  assert.deepEqual((await calls()).filter(call => call[0] === 'openSession').at(-1), ['openSession', 'alpha', 'a-3', '/fixture/transcripts/a-3.jsonl'], 'menu keeps the selected transcript');
  result.menus = true;

  // Deleting from the menu asks first, over the Bot's settings.
  const requestDelete = async () => {
    await rightClick(botRow('Alpha'));
    await wait(`document.querySelector('[role="menu"]')`);
    await run(`Array.from(document.querySelectorAll('[role="menuitem"]')).find(item => /Delete Bot/.test(item.textContent)).click()`);
    await wait(`document.querySelector('${prompt}') && document.activeElement?.textContent === 'Cancel'`);
  };
  await requestDelete();
  assert.match(await run(`document.querySelector('${prompt} h1').textContent`), /Alpha/);
  assert.deepEqual((await calls()).filter(call => call[0] === 'delete'), []);
  await click(`${prompt} .desktop-dialog-action--cancel`);
  await wait(`!document.querySelector('${prompt}')`);
  assert.deepEqual((await calls()).filter(call => call[0] === 'delete'), []);
  await click(closeSettings);
  await wait(`!document.querySelector('${settings}')`);
  await requestDelete();
  assert.deepEqual((await calls()).filter(call => call[0] === 'delete'), [], 'asked again, not answered');
  await click(`${prompt} .desktop-dialog-action--primary`);
  await wait(`!document.querySelector('${botRow('Alpha')}') && !document.querySelector('${settings}')`);
  assert.deepEqual((await calls()).filter(call => call[0] === 'delete'), [['delete', 'alpha']]);
  assert.deepEqual(await run(`Array.from(document.querySelectorAll('${sidebar} button[aria-expanded]:not([aria-haspopup])')).map(button => button.title)`), ['Beta']);
  result.deleteAsksFirst = true;

  // Projects restores project navigation and saves the mode.
  await click(rail('Projects'));
  await wait(`!document.querySelector('${sidebar}') && document.querySelector('.sidebar-new-chat')`);
  assert.deepEqual(await marked(), ['Projects']);
  assert.deepEqual((await calls()).filter(call => call[0] === 'updateSettings').at(-1), ['updateSettings', { sidebar: { mode: 'home' } }]);
  result.homeAgain = true;

  // A window that was last in Bots mode opens in it.
  const writesBefore = 0;
  await win.loadURL(`${url}?saved=bots`);
  await wait(`document.querySelector('.bots-page')?.getClientRects().length > 0 && document.querySelector('${sidebar} h2')`);
  assert.deepEqual(await marked(), ['Bots']);
  await delay(150);
  assert.equal((await calls()).filter(call => call[0] === 'updateSettings').length, writesBefore, 'bringing the mode back is not a change to save');
  result.restored = true;

  // Edits that are not saved are asked about before anything in the window takes the owner away from the Bot's page: its chats and the
  // other Bots in the sidebar, the New Bot button, the rail and the View menu. No leaves the page and the edit as they were.
  const dialog = prompt;
  const nameField = '.bots-settings-dialog .bots-fields input';
  const edit = value => run(`(() => {
    const field = document.querySelector(${JSON.stringify(nameField)});
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, ${JSON.stringify(value)});
    field.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const nameIs = value => `document.querySelector(${JSON.stringify(nameField)})?.value === ${JSON.stringify(value)}`;
  const unsaved = () => run(`/Unsaved changes/.test(document.querySelector('.bots-save-status')?.textContent ?? '')`);
  const discardAsked = `document.querySelector('${dialog} h1')?.textContent === 'Discard your changes?'`;
  const answer = async button => { await click(`${dialog} .desktop-dialog-action--${button}`); await wait(`!document.querySelector('${dialog}')`); };
  const botMenuItem = async (name, label) => {
    await rightClick(botRow(name));
    await wait(`document.querySelector('[role="menu"]')`);
    await run(`Array.from(document.querySelectorAll('[role="menuitem"]')).find(item => item.textContent.trim() === ${JSON.stringify(label)}).click()`);
  };
  const openBotPage = async name => {
    await botMenuItem(name, 'Bot settings');
    await wait(`document.querySelector('${settingsName}')?.textContent === ${JSON.stringify(name)} && ${nameIs(name)}`);
  };
  const opened = async () => (await calls()).filter(call => call[0] === 'openSession');
  const askedAndKept = async (why, leave) => {
    await leave();
    await wait(discardAsked);
    assert.deepEqual(await opened(), [], `${why}: nothing is opened while the question is open`);
    await answer('cancel');
    assert.equal(await shown(settings), true, `${why}: settings stays open`);
    assert.equal(await run(`document.querySelector('${settingsName}').textContent`), 'Alpha', why);
    assert.equal(await run(nameIs('Alpha edited')), true, `${why}: the edit is kept`);
    assert.equal(await unsaved(), true, why);
    assert.deepEqual(await marked(), ['Bots'], `${why}: the mode is as it was`);
    assert.deepEqual(await opened(), [], why);
  };

  await click(botRow('Alpha'));
  await wait(`document.querySelectorAll('${sidebar} [data-session-id]').length === 5`);
  await openBotPage('Alpha');
  assert.equal(await unsaved(), false);
  await edit('Alpha edited');
  await wait(nameIs('Alpha edited'));
  assert.equal(await unsaved(), true);
  await askedAndKept('Close', () => click(closeSettings));
  await askedAndKept('Escape', () => win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' }));
  await askedAndKept('a chat of the Bot', () => click(`${sidebar} [data-session-id="a-2"]`));
  await askedAndKept('the Bot\'s new chat button', () => click(`${sidebar} [aria-label="New chat with Alpha"]`));
  await askedAndKept('the Bot\'s new chat menu item', () => botMenuItem('Alpha', 'New chat'));
  await askedAndKept('another Bot', () => botMenuItem('Beta', 'Bot settings'));
  await askedAndKept('the New Bot button', () => click(`${sidebar} [aria-label="New Bot"]`));
  await askedAndKept('the rail\'s Projects', () => click(rail('Projects')));
  await askedAndKept('the rail\'s Teams', () => click(rail('Teams')));
  await askedAndKept('the View menu\'s Home', () => menuAction('home'));
  await askedAndKept('the View menu\'s Teams', () => menuAction('teams'));
  // The page the owner is on is not left by asking for it again.
  await botMenuItem('Alpha', 'Bot settings');
  await delay(150);
  assert.equal(await run(`Boolean(document.querySelector('${dialog}'))`), false, 'no question for the Bot that is already open');
  assert.equal(await run(nameIs('Alpha edited')), true);

  // Giving the edit up goes where the owner was going, once, and the Bot's page no longer has the edit.
  await click(`${sidebar} [data-session-id="a-2"]`);
  await wait(discardAsked);
  assert.deepEqual(await opened(), []);
  await answer('primary');
  await wait(`document.querySelector('${sidebar} [data-session-id="a-2"][aria-current="page"]')`);
  assert.equal(await shown('.bots-page'), false);
  assert.deepEqual(await opened(), [['openSession', 'alpha', 'a-2', '/fixture/transcripts/a-2.jsonl']]);
  await click('[aria-label="Open Bot"]');
  await wait(`document.querySelector('${settingsName}')?.textContent === 'Alpha' && ${nameIs('Alpha')}`);
  assert.equal(await unsaved(), false, 'the edit was given up');

  // Repeat the check when opening a different Bot and leaving for Projects.
  await edit('Alpha edited again');
  await wait(nameIs('Alpha edited again'));
  await botMenuItem('Beta', 'Bot settings');
  await wait(discardAsked);
  assert.equal(await run(`document.querySelector('${settingsName}').textContent`), 'Alpha', 'still on the first Bot while the question is open');
  await answer('primary');
  await wait(`document.querySelector('${settingsName}')?.textContent === 'Beta' && ${nameIs('Beta')}`);
  assert.equal(await unsaved(), false);
  await edit('Beta edited');
  await wait(nameIs('Beta edited'));
  await click(rail('Projects'));
  await wait(discardAsked);
  assert.deepEqual(await marked(), ['Bots']);
  await answer('primary');
  await wait(`!document.querySelector('${sidebar}') && document.querySelector('.sidebar-new-chat')`);
  assert.deepEqual(await marked(), ['Projects']);
  assert.equal(await run(`Boolean(document.querySelector('${dialog}'))`), false);
  result.dirtyGuard = true;

  // Where Bots cannot be used the saved mode is not brought back, and the sidebar does not mention them.
  await win.loadURL(`${url}?saved=bots&bots=off`);
  await wait(`document.querySelector('${rail('Projects')}[aria-current=page]') && document.querySelector('.sidebar-new-chat')`);
  await delay(150);
  assert.deepEqual(await run(`Array.from(document.querySelectorAll('.desktop-nav-rail button')).map(button => button.getAttribute('aria-label'))`),
    ['Private chats', 'Projects', 'Teams', 'Friends', 'Apps', 'Datasets', 'Scheduled tasks', 'Review changes', 'Settings']);
  assert.equal(await shown('.bots-page'), false);
  assert.equal((await calls()).filter(call => call[0] === 'updateSettings').length, 0);
  await menuAction('bots');
  await delay(100);
  assert.deepEqual(await marked(), ['Projects'], 'the menu\'s Bots does nothing where they cannot run');
  result.unavailable = true;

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
