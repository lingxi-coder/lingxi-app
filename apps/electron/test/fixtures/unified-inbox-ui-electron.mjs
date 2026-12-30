import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { app, BrowserWindow } from 'electron';
import { configureFixtureWindow, settleFixtureAnimations, waitForFixture } from './electron-test-environment.mjs';

const url = process.argv.find(value => value.startsWith('http://'));
app.setPath('userData', process.env.LINGXI_TEST_USER_DATA);

async function main() {
  await app.whenReady();
  const window = new BrowserWindow({ show: false, width: 1200, height: 850,
    webPreferences: { sandbox: true, backgroundThrottling: false } });
  const contents = window.webContents;
  contents.on('console-message', event => {
    if (event.level === 'error') console.error('Renderer:', event.message);
  });
  const run = script => contents.executeJavaScript(script);
  const wait = expression => waitForFixture(contents, expression);
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

  try {
    await window.loadURL(url);
    await configureFixtureWindow(window);
    console.error('Waiting for Inbox rows');
    await wait("window.inboxFixture && document.querySelector('.desktop-rail-chats')");
    await wait("document.hasFocus() && document.visibilityState === 'visible'");
    const clickButton = name => run(`(() => {
      const button = [...document.querySelectorAll('button')].find(node => node.textContent.trim() === ${JSON.stringify(name)} && node.offsetWidth > 0);
      if (!button) throw new Error('Button unavailable: ' + ${JSON.stringify(name)});
      button.click();
    })()`);
    const row = name => `document.querySelector('[data-row-key="' + window.inboxFixture.${name} + '"]')`;
    const clickRow = name => run(`(() => {
      const button = ${row(name)};
      button.focus();
      const activatedAt = Date.now();
      button.click();
      return activatedAt;
    })()`);
    const openMore = () => run("document.querySelector('.lx-inbox-more summary').click()");
    const selectFilter = async name => { await openMore(); await clickButton(name); };
    const current = name => `${row(name)}?.getAttribute('aria-current') === 'page'`;
    const hasMainText = text => `document.querySelector('.desktop-main')?.innerText.includes(${JSON.stringify(text)})`;
    const rowCount = count => `document.querySelectorAll('.lx-inbox-row').length === ${count}`;
    const rail = view => `document.querySelector('.desktop-rail-${view}')`;
    const messagesBadge = `${rail('chats')}?.querySelector('.desktop-rail-count')`;
    const projectsBadge = `${rail('projects')}?.querySelector('.desktop-rail-count')`;
    const noticeNav = "document.querySelector('.desktop-nav-rail button[title=\"Notifications\"]')";
    const clickRail = view => run(`${rail(view)}.click()`);
    const selectedView = view => `${rail(view)}?.getAttribute('aria-current') === 'page'`;
    const waitChats = () => wait(`document.querySelector('.desktop-inbox-panel') && ${selectedView('chats')}`);
    const request = (action, name, extra = 'true') => `window.inboxFixture.requests.find(({uid, command}) =>
      uid === 'alice' && command.action === '${action}' && command.key === window.inboxFixture.${name} && (${extra}))`;
    const visible = (name, generation) => `window.inboxFixture.visible.at(-1)?.key === window.inboxFixture.${name}
      && window.inboxFixture.visible.at(-1)?.generation === ${generation}`;
    const screenshot = async () => {
      if (process.env.LINGXI_INBOX_SCREENSHOT) {
        await settleFixtureAnimations(contents, '.desktop-nav-rail');
        writeFileSync(process.env.LINGXI_INBOX_SCREENSHOT, (await contents.capturePage()).toPNG());
      }
    };

    await wait(selectedView('projects'));
    assert.equal(await run(`Boolean(${projectsBadge})`), false);
    await clickRail('chats');
    await waitChats();
    await wait(rowCount(1));
    await wait(`${messagesBadge}?.textContent === '4'`);
    assert.equal(await run("Boolean(document.querySelector('.desktop-stage')?.offsetHeight)"), false);
    const assistantOpen = "window.inboxFixture.selected() === 'assistant-result' && document.querySelector('.desktop-stage')?.offsetHeight";
    if (process.argv.includes('--inbox-toast')) {
      const toast = "document.querySelector('.desktop-inbox-toast')";
      const clickToast = selector => run(`(() => {
        const element = ${toast}.querySelector('${selector}');
        const rect = element.getBoundingClientRect();
        document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2).closest('button').click();
      })()`);
      const shown = id => wait(`window.inboxFixture.presentationShown(${JSON.stringify(id)})`);
      const show = async expression => shown(await run(expression));
      await wait(`${noticeNav}?.getAttribute('aria-label') === 'Notifications (2)'`);
      await run(`${noticeNav}.click()`);
      await wait("document.querySelectorAll('.lx-notification-row').length === 2");
      assert.deepEqual(await run("window.inboxFixture.noticeRows.map(item => item.seenAt !== null)"), [false, false, true]);
      assert.deepEqual(await run('window.inboxFixture.readThroughInertOverlay()'), {
        covered: [0, 0], cursor: [1], exact: ['visible-probe'],
      });
      await clickRail('chats');
      await waitChats();
      await show('window.inboxFixture.notifyAssistant(false)');
      await wait(`${toast}?.querySelector('.desktop-inbox-toast-copy > span')?.textContent === 'Task completed · The compatibility report is ready.'`);
      assert.equal(await run("document.querySelector('.desktop-inbox-toast-announcement[role=status]')?.textContent"),
        'Release checklist. Task completed · The compatibility report is ready.');
      if (process.env.LINGXI_INBOX_TOAST_SCREENSHOT) {
        await settleFixtureAnimations(contents, '.desktop-inbox-toast');
        const frame = await run(`(() => {
          const { left, bottom } = ${toast}.getBoundingClientRect();
          const x = Math.max(0, Math.floor(left) - 40);
          return { x, y: 0, width: innerWidth - x, height: Math.ceil(bottom) + 28 };
        })()`);
        writeFileSync(process.env.LINGXI_INBOX_TOAST_SCREENSHOT, (await contents.capturePage(frame)).toPNG());
      }
      assert.equal(await run(`${toast}.textContent.includes('View')`), false);
      await clickToast('.desktop-inbox-toast-dismiss');
      await wait(`!${toast}`);
      assert.equal(await run("window.inboxFixture.opens.includes('assistant-result')"), false, 'dismissing the toast must not open the conversation');

      const advance = ms => run(`window.inboxFixture.advanceToastTime(${ms})`);
      await show('window.inboxFixture.notifyFriend()');
      await wait(`${toast}?.querySelector('.desktop-inbox-toast-copy > span')?.textContent === 'New direct message · The design is ready for your review.'`);
      assert.equal(await run(`${toast}.querySelector('strong').textContent`), 'Bob');
      await wait('window.inboxFixture.toastRunning()');
      await advance(1250);
      await run(`${toast}.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))`);
      await wait('!window.inboxFixture.toastRunning()');
      await advance(8200);
      assert.equal(await run(`Boolean(${toast})`), true, 'hover pauses dismissal');
      await run(`${toast}.querySelector('button').focus()`);
      await run(`${toast}.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }))`);
      await advance(8200);
      assert.equal(await run(`Boolean(${toast})`), true, 'keyboard focus pauses dismissal');
      await run(`${toast}.querySelector('button').blur()`);
      await wait('window.inboxFixture.toastRunning()');
      await advance(6749);
      assert.equal(await run(`Boolean(${toast})`), true, '7999 unpaused milliseconds preserve the toast');
      await advance(1);
      await wait(`!${toast}`);
      assert.equal(Boolean(await run(request('markRead', 'friend'))), false, 'auto dismissal preserves unread');

      await show('window.inboxFixture.notifyAssistant(false)');
      await wait(toast);
      await clickToast('strong');
      await wait(`!${toast}`);
      await wait(assistantOpen);
      await wait(`${noticeNav}?.getAttribute('aria-label') === 'Notifications (1)'`);
      await wait("window.inboxFixture.noticeRows[0].seenAt !== null");
      assert.deepEqual(await run("window.inboxFixture.noticeRows.map(item => item.seenAt !== null)"), [true, false, true]);
      assert.equal(await run(`${messagesBadge}?.textContent`), '4');
      await run('window.inboxFixture.resumeAssistant(60)');
      await wait(hasMainText('Earlier discussion, before the latest result.'));
      await wait(hasMainText('Later message 59'));
      await delay(450);
      const { top, gap } = await run(`(() => {
        const stage = document.querySelector('.desktop-stage');
        return { top: stage.scrollTop, gap: stage.scrollHeight - stage.clientHeight - stage.scrollTop };
      })()`);
      assert.ok(top > 0 && Math.abs(gap) <= 1, `unread activity moved the session away from the end: top=${top}, gap=${gap}`);
      assert.equal(Boolean(await run(request('markRead', 'assistant'))), false, 'opening at the end preserves offscreen unread results');
      const [firstPresentation, secondPresentation] = await run('[window.inboxFixture.notifyFriend(), window.inboxFixture.notifyAssistant(false)]');
      await shown(firstPresentation);
      assert.equal(await run(`window.inboxFixture.presentationPending(${JSON.stringify(secondPresentation)})`), true);
      await wait(`${toast}?.querySelector('strong')?.textContent === 'Bob'`);
      await run(`${toast}.querySelector('button[aria-label="Dismiss notification"]').click()`);
      await shown(secondPresentation);
      await wait(`${toast}?.querySelector('strong')?.textContent === 'Release checklist'`);
      await run(`${toast}.querySelector('button[aria-label="Dismiss notification"]').click()`);
      await wait(`!${toast}`);
      await show('window.inboxFixture.notifyFriend()');
      await clickToast('.desktop-inbox-toast-copy');
      await wait(visible('friend', 1));
      await show('window.inboxFixture.notifyFailure()');
      await clickToast('.desktop-inbox-toast-icon');
      await wait(assistantOpen);
      const activationId = await run('window.inboxFixture.clickAcceptedInvitation()');
      const pending = `window.inboxFixture.activationPending(${JSON.stringify(activationId)})`;
      await wait('window.inboxFixture.invitationDirectoryRequested()');
      assert.equal(await run(pending), true);
      await run('window.inboxFixture.loadInvitedTeam()');
      await wait("document.querySelector('.tw-switcher-name')?.textContent === 'Invited team'");
      await wait(`!${pending}`);
      await run(`${noticeNav}.click()`);
      const sessionNotice = "[...document.querySelectorAll('.lx-notification-row')].find(row => row.querySelector('strong')?.textContent === 'Release checklist')";
      await wait(sessionNotice);
      await run(`${sessionNotice}.click()`);
      await wait(assistantOpen);
      return;
    }
    console.error('Checking filters and row actions');
    assert.equal(await run("document.querySelector('.lx-inbox-heading h2')?.textContent"), 'Private chats');
    assert.equal(await run("document.querySelector('.lx-inbox-tools select') === null"), true);
    const searchToggle = "document.querySelector('.lx-inbox-search-toggle')";
    const search = "document.querySelector('.lx-inbox-search input')";
    assert.equal(await run(`!${search} && ${searchToggle}.getAttribute('aria-expanded') === 'false'`), true);
    await run(`${searchToggle}.click()`);
    await wait(`${search} && document.activeElement === ${search}`);
    await contents.insertText('Bob');
    await wait(`${rowCount(1)} && ${row('friend')}`);
    await run(`${search}.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}))`);
    await wait(`!${search} && document.activeElement === ${searchToggle} && ${rowCount(1)}`);
    assert.deepEqual(await run("[...document.querySelectorAll('.lx-inbox-row strong')].map(node => node.textContent)"),
      ['Bob']);
    await wait("document.querySelector('.lx-inbox-probe')?.offsetHeight === 58 && document.querySelector('.lx-inbox-row')?.offsetHeight === 58");
    assert.deepEqual(await run(`[...document.querySelectorAll('.lx-inbox-row')].map(row => ({
      height: row.offsetHeight,
      avatar: row.querySelector('.tw-row-lead').offsetWidth,
    }))`), [{ height: 58, avatar: 36 }]);
    // Larger type moves time below the title; the virtualizer must measure this taller layout too.
    await run("document.documentElement.style.fontSize = '32px'");
    await wait(`(() => {
      const row = ${row('friend')};
      const title = row.querySelector('strong').getBoundingClientRect();
      const time = row.querySelector('time').getBoundingClientRect();
      return title.width > 100 && time.top >= title.bottom - 1
        && row.offsetHeight === document.querySelector('.lx-inbox-probe').offsetHeight
        && row.scrollWidth === row.clientWidth && row.scrollHeight === row.clientHeight;
    })()`);
    await run("document.documentElement.style.fontSize = ''");
    assert.equal(await run(`${messagesBadge}?.textContent`), '4');
    assert.equal(await run(`(() => {
      const home = document.querySelector('.desktop-rail-chats');
      const button = home.getBoundingClientRect();
      const badge = home.querySelector('.desktop-rail-count').getBoundingClientRect();
      return badge.left >= button.left && badge.right <= button.right + 3
        && badge.top >= button.top - 1 && badge.bottom <= button.bottom;
    })()`), true, 'position the unread count on the Messages button');

    await selectFilter('Attention');
    await wait(`${rowCount(0)} && !${row('assistant')}`);
    await selectFilter('Unread');
    await wait(`${rowCount(1)} && ${row('friend')}`);
    await selectFilter('All');
    await wait(`${rowCount(1)} && ${row('friend')} && !${row('channel')}`);

    await run("document.querySelector('button[aria-label=\"Actions for Bob\"]').click()");
    await clickButton('Pin');
    await wait(`${request('preferences', 'friend', 'typeof command.patch.pinOrder === "number"')} &&
      document.querySelector('.lx-inbox-row').dataset.rowKey === window.inboxFixture.friend`);
    await clickButton('Archive');
    await wait(`${rowCount(0)} && !${row('friend')}`);
    await openMore();
    await clickButton('Archived');
    await wait(`${rowCount(1)} && ${row('friend')}`);
    await run("document.querySelector('button[aria-label=\"Actions for Bob\"]').click()");
    await clickButton('Archive');
    await wait(rowCount(0));
    await openMore();
    await clickButton('Archived');
    await wait(rowCount(1));

    console.error('Checking independent Messages and Projects subviews');
    await selectFilter('Unread');
    await wait(rowCount(1));
    assert.equal(await run(`${messagesBadge}?.textContent`), '4');
    assert.equal(await run("Boolean(document.querySelector('.desktop-nav-rail [title=Home], .desktop-home-tabs'))"), false, 'Messages and Projects replace Home in the main rail');
    assert.deepEqual(await run("[...document.querySelectorAll('.desktop-nav-rail button')].slice(0, 3).map(button => button.title)"), ['Private chats', 'Notifications', 'Projects']);
    await clickRail('projects');
    await wait(`${selectedView('projects')} && document.querySelector('.projects-sidebar-section')?.getBoundingClientRect().height > 0`);
    assert.equal(await run("document.querySelector('.desktop-inbox-panel').offsetHeight"), 0);
    assert.equal(await run("document.querySelectorAll('.desktop-home-view[role=region]:not([hidden])').length"), 1);
    assert.equal(await run("Boolean(document.querySelector('button[title=\"/fixture/Inbox Project\"]'))"), true);
    if (process.env.LINGXI_PROJECTS_SCREENSHOT) {
      await settleFixtureAnimations(contents, '.desktop-nav-rail');
      writeFileSync(process.env.LINGXI_PROJECTS_SCREENSHOT, (await contents.capturePage()).toPNG());
    }
    // Main navigation uses native Tab and Enter: focusing an item never navigates by itself.
    await run(`${rail('projects')}.focus()`);
    contents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab', modifiers: ['shift'] });
    contents.sendInputEvent({ type: 'keyUp', keyCode: 'Tab', modifiers: ['shift'] });
    await wait(`document.activeElement === ${noticeNav}`);
    assert.equal(await run(selectedView('projects')), true);
    contents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab', modifiers: ['shift'] });
    contents.sendInputEvent({ type: 'keyUp', keyCode: 'Tab', modifiers: ['shift'] });
    await wait(`document.activeElement === ${rail('chats')}`);
    assert.equal(await run(selectedView('projects')), true, 'focus alone preserves the active view');
    contents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
    contents.sendInputEvent({ type: 'char', keyCode: '\r' });
    contents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
    await wait(`${selectedView('chats')} && document.activeElement === ${rail('chats')}`);
    await wait(rowCount(1));
    assert.equal(await run("document.querySelector('.lx-inbox-views button[aria-pressed=true]').textContent.trim()"), 'Unread');
    assert.equal(await run("window.inboxFixture.opens.length"), 0, 'changing subviews does not open a conversation');
    assert.equal(await run("window.inboxFixture.requests.filter(({command}) => command.action === 'markRead').length"), 0);
    await run("(() => { const list = document.querySelector('.lx-inbox-scroll'); list.style.maxHeight = '30px'; list.style.minHeight = '0'; list.scrollTop = 10; list.dispatchEvent(new Event('scroll')); })()");
    await wait("document.querySelector('.lx-inbox-scroll').scrollTop === 10");
    await clickRail('projects');
    await wait(selectedView('projects'));
    assert.deepEqual(await run(`[...document.querySelectorAll('.projects-sidebar-heading button')].map(button => button.getAttribute('aria-label'))`), ['Add project']);
    await run(`document.querySelector('.projects-sidebar-heading button').click()`);
    await wait("document.querySelector('.create-project-cancel')");
    await run("document.querySelector('.create-project-cancel').click()");
    await wait("!document.querySelector('.create-project-dialog')");
    await run(`document.querySelector('.projects-sidebar-section [aria-label="Project actions for Inbox Project"]').click()`);
    await wait("document.querySelector('.sidebar-project-menu')?.offsetHeight > 0");
    await clickRail('chats');
    await wait("!document.querySelector('.sidebar-project-menu')");
    await wait(`${selectedView('chats')} && document.querySelector('.lx-inbox-scroll').scrollTop === 10`);
    await run("(() => { const list = document.querySelector('.lx-inbox-scroll'); list.style.maxHeight = ''; list.style.minHeight = ''; })()");
    await selectFilter('All');
    await wait(rowCount(1));

    console.error('Checking the private chat route');
    await clickRow('friend');
    await wait(`${hasMainText('The design is ready for your review.')} && document.querySelector('.desktop-inbox-panel')`);
    await waitChats();
    await wait(`${visible('friend', 1)} && ${current('friend')}`);
    assert.equal(await run(`document.activeElement === ${row('friend')}`), true);
    await wait(request('markRead', 'friend', 'command.through === 4 && command.generation === 1'));
    await wait(`!${row('friend')}.querySelector('b[aria-label]') && !${messagesBadge}`);

    await screenshot();
    await run('window.inboxFixture.showService()');
    await wait(`${rowCount(1)} && ${row('friend')} && !${row('assistant')} && !${row('channel')} && !${row('service')}`);
    await run("(() => { const dialog = document.createElement('dialog'); dialog.id = 'presence-modal'; document.body.append(dialog); dialog.showModal(); })()");
    await wait("window.inboxFixture.visible.at(-1)?.key === null");
    await run("document.querySelector('#presence-modal').close(); document.querySelector('#presence-modal').remove()");
    await wait(visible('friend', 1));

    // Activation opens the session. Reading still requires a visible result.
    console.error('Checking Assistant route and reading');
    await run('window.inboxFixture.notifyAssistant()');
    await wait(assistantOpen);
    await delay(450);
    assert.equal(Boolean(await run(request('markRead', 'assistant'))), false, 'unloaded history must preserve unread');

    await wait(selectedView('projects'));
    const projectRow = "document.querySelector('[data-session-id=assistant-result]')";
    const assertNoProjectUnreadBadges = async () => {
      assert.equal(await run(`Boolean(${projectsBadge} || document.querySelector('.sidebar-project-unread'))`), false);
    };
    await wait(`${projectRow} && ${projectRow}.offsetWidth > 0`);
    await assertNoProjectUnreadBadges();
    const activatedAt = await run(`(() => { const at = Date.now(); ${projectRow}.click(); return at; })()`);
    await run('window.inboxFixture.resumeAssistant()');
    await wait(visible('assistant', 1));
    await wait(request('markRead', 'assistant', 'command.through === 1 && command.generation === 1 && command.observedPendingActionRevision === 2'));
    const elapsed = await run(`${request('markRead', 'assistant')}.at - ${activatedAt}`);
    assert.ok(elapsed >= 295, `committed result became read after only ${elapsed}ms`);

    const clickProjectReadAction = async name => {
      await run(`${projectRow}.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true}))`);
      await wait(`[...document.querySelectorAll('.session-actions-menu button')].some(button => button.textContent.trim() === ${JSON.stringify(name)})`);
      await assertNoProjectUnreadBadges();
      await clickButton(name);
    };
    await clickProjectReadAction('Mark as unread');
    await wait(request('markUnread', 'assistant', 'command.expectedManualUnreadRevision === 0'));
    await clickProjectReadAction('Mark as read');
    await wait(request('markRead', 'assistant', 'command.manualUnreadRevision === 1 && !command.preserveManualUnread'));
    await assertNoProjectUnreadBadges();

    await run("document.querySelector('.desktop-nav-rail button[title=\"Scheduled tasks\"]').click()");
    await wait("window.inboxFixture.visible.at(-1)?.key === null && window.inboxFixture.visible.at(-1)?.sessionId === null");
    await clickRail('projects');
    await wait(selectedView('projects'));
    await run("document.querySelector('.sidebar-new-chat').click()");
    await wait("window.inboxFixture.selected() === 'draft' && document.querySelector('.desktop-stage')");
    await wait(selectedView('projects'));

    console.error('Checking Apps to Messages content restoration');
    await run("document.querySelector('.desktop-nav-rail button[title=Apps]').click()");
    await wait("document.querySelector('.local-apps-sidebar-disclosure')");
    await run("document.querySelector('.local-apps-sidebar-disclosure').click()");
    await wait("document.querySelector('.local-apps-sidebar-chats button')");
    await run("document.querySelector('.local-apps-sidebar-chats button').click()");
    await wait("window.inboxFixture.selected() === 'app-author' && document.querySelector('.desktop-nav-rail button[title=Apps][aria-current=page]')");
    await clickRail('chats');
    await wait(selectedView('chats'));
    await clickRail('projects');
    await wait(`${selectedView('projects')} && window.inboxFixture.selected() === 'draft'`);
    assert.equal(await run("document.querySelector('.local-apps-sidebar')?.offsetHeight ?? 0"), 0);

    // Large text and reduced motion retain usable first-level navigation.
    if (!contents.debugger.isAttached()) contents.debugger.attach('1.3');
    await contents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [
      { name: 'prefers-reduced-motion', value: 'reduce' }, { name: 'prefers-contrast', value: 'more' },
    ] });
    await run("document.documentElement.style.fontSize = '32px'");
    await clickRail('projects');
    await wait(selectedView('projects'));
    assert.equal(await run(`getComputedStyle(${rail('projects')}).transitionDuration`), '0s');
    assert.equal(await run(`(() => {
      const item = ${rail('projects')}.getBoundingClientRect();
      return item.width >= 24 && item.height >= 24 && item.left >= 0 && item.bottom <= innerHeight;
    })()`), true, 'large-text navigation stays visible and operable');
    await run(`${rail('chats')}.focus()`);
    contents.sendInputEvent({ type: 'keyDown', keyCode: 'Space' });
    contents.sendInputEvent({ type: 'char', keyCode: ' ' });
    contents.sendInputEvent({ type: 'keyUp', keyCode: 'Space' });
    await wait(selectedView('chats'));
    await run("document.documentElement.style.fontSize = ''");
    await contents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] });
    contents.debugger.detach();
    console.log(JSON.stringify({ assistantReadMs: elapsed }));
  } catch (error) {
    console.error(error);
    console.error(await run("document.body.innerText").catch(() => 'renderer unavailable'));
    console.error(await run("JSON.stringify(window.inboxFixture?.requests.slice(-15))").catch(() => 'fixture unavailable'));
    process.exitCode = 1;
  } finally {
    window.destroy();
    app.exit(process.exitCode ?? 0);
  }
}

void main().catch(error => { console.error(error); app.exit(1); });
