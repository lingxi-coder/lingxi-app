import { app, BrowserWindow } from 'electron';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

app.setPath('userData', process.env.LINGXI_TEST_USER_DATA);
const url = process.argv.find(value => value.startsWith('http://'));
const evidence = process.env.LINGXI_PROJECT_CREATE_EVIDENCE;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function main() {
  await app.whenReady();
  app.dock?.hide();
  const window = new BrowserWindow({ show: false, width: 900, height: 700, useContentSize: true, webPreferences: { sandbox: true, backgroundThrottling: false } });
  try {
    const run = script => window.webContents.executeJavaScript(script);
    const wait = async expression => {
      for (let i = 0; i < 250; i++) { if (await run(expression)) return; await delay(20); }
      throw new Error(`Timed out: ${expression}\n${await run('document.body.innerText')}`);
    };
    const check = async (expression, label) => { if (!await run(expression)) throw new Error(label); };
    const expectCodeRequired = async () => {
      await wait(`document.querySelector('.desktop-notification[role="alert"] .desktop-notification-detail')?.textContent === 'Chat mode does not support Local App development. Switch to Code mode to continue.'`);
      // Dismiss between actions so each action must produce its own notification.
      await run(`document.querySelector('.desktop-notification[role="alert"] .desktop-notification-close').click()`);
      await wait(`!document.querySelector('.desktop-notification[role="alert"]')`);
    };
    const open = async () => {
      await run(`document.querySelector('[aria-label="Add project"]').focus(); document.querySelector('[aria-label="Add project"]').click()`);
      await wait(`!!document.querySelector('[aria-label="Create project"]')`);
    };
    const confirmTrust = async () => {
      await wait(`!!document.querySelector('.trust-folder-dialog')`);
      await run(`document.querySelector('.trust-folder-confirm').click()`);
    };
    const screenshot = async name => {
      if (!evidence) return;
      await run(`Promise.all(Array.from(document.querySelectorAll('.desktop-dialog-overlay')).flatMap(overlay => overlay.getAnimations({subtree:true})).map(animation => animation.finished.catch(() => {})))`);
      await run(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
      mkdirSync(evidence, { recursive: true });
      writeFileSync(join(evidence, name + '.png'), (await window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG());
      if (name === 'create-project-light') {
        const rectangle = await run(`(() => {
          const r = document.querySelector('.create-project-dialog').getBoundingClientRect();
          const x = Math.max(0, Math.floor(r.left - 16)), y = Math.max(0, Math.floor(r.top - 16));
          return { x, y, width: Math.min(innerWidth - x, Math.ceil(r.right + 16) - x), height: Math.min(innerHeight - y, Math.ceil(r.bottom + 16) - y) };
        })()`);
        writeFileSync(join(evidence, 'create-project-preview.png'), (await window.webContents.capturePage(rectangle, { stayHidden: true, stayAwake: true })).toPNG());
      }
    };
    if (process.argv.includes('--project-folders-only')) {
      await window.loadURL(url);
      await wait(`!!document.querySelector('[aria-label="Add project"]') && !document.querySelector('[aria-label="Add project"]').closest('[inert]')`);
      await open();
      const pick = async (id, path) => {
        const folder = id ? { id, path } : null;
        await run(`window.projectCreationFixture.nextFolder=${JSON.stringify(folder)}; document.querySelector('.create-project-add-folder').click()`);
        await wait(`!document.querySelector('form[aria-busy=true]')`);
      };
      const count = expected => check(
        `document.querySelectorAll('.create-project-selected-folder').length === ${expected}`,
        `Expected ${expected} folders in the dialog`,
      );
      await pick('primary', '/Users/tester/Projects/Hanzi Play');
      await count(1);
      await check(`document.querySelector('.create-project-add-folder').textContent.includes('Add more')`, 'A selected folder must offer Add more');
      await pick('extra', '/Users/tester/Projects/Shared assets');
      await count(2);
      await pick('duplicate', '/Users/tester/Projects/Shared assets');
      await count(2);
      await pick(null);
      await count(2);
      await pick('removed', '/Users/tester/Projects/Removed assets');
      await count(3);
      await run(`document.querySelectorAll('.create-project-remove')[2].click()`);
      await count(2);
      await check(`document.querySelector('[aria-label="Project name"]').value === 'Hanzi Play'`, 'Appending and removing folders must preserve the primary name');
      await screenshot('create-project-add-more');

      await run(`document.querySelector('.create-project-submit').click()`);
      await wait(`document.querySelectorAll('.trust-folder-paths li').length === 2`);
      await check(`document.querySelector('.trust-folder-paths').textContent.includes('Hanzi Play') && document.querySelector('.trust-folder-paths').textContent.includes('Shared assets')`, 'Trust review must list both folders');
      await confirmTrust();
      await wait(`!document.querySelector('[aria-label="Create project"]') && !!document.querySelector('button[title="/Users/tester/Projects/Hanzi Play"]')`);
      await check(`window.projectCreationFixture.projects.length === 2 && JSON.stringify(window.projectCreationFixture.additionalFolders) === JSON.stringify(['/Users/tester/Projects/Shared assets'])`, 'Creation must submit the additional folder under the primary project');
      console.log(JSON.stringify({ multipleSourceFolders: true }));
      return;
    }
    await window.loadURL(`${url}?mode=chat`);
    await wait(`!!document.querySelector('button[aria-label="Apps"]')`);
    await run(`window.unmountCodeRequiredTool = window.mountCodeRequiredTool(); true`);
    await wait(`!!document.querySelector('#code-required-tool-fixture .tool-row-status')`);
    await check(`(() => {
      const host = document.querySelector('#code-required-tool-fixture');
      const hint = host.querySelector('.tool-row-status'), trigger = host.querySelector('button');
      const range = document.createRange(), text = hint.firstChild;
      range.setStart(text, text.length - 'continue.'.length); range.setEnd(text, text.length);
      const tail = range.getBoundingClientRect(), box = hint.getBoundingClientRect(), summary = hint.parentElement.getBoundingClientRect();
      const style = getComputedStyle(hint);
      return trigger.getAttribute('aria-expanded') === 'false' && hint.textContent.includes('Switch to Code mode to continue.')
        && style.whiteSpace === 'normal' && style.overflowWrap === 'anywhere' && hint.scrollWidth <= hint.clientWidth
        && box.height > parseFloat(style.lineHeight) * 1.5 && tail.width > 0 && tail.left >= box.left - 1 && tail.right <= box.right + 1
        && tail.bottom <= box.bottom + 1 && tail.bottom <= summary.bottom + 1 && tail.right <= summary.right + 1;
    })()`, 'Collapsed Code-required tool must show the entire wrapping instruction in a narrow container');
    await run(`document.querySelector('#code-required-tool-fixture button').click()`);
    await wait(`document.querySelector('#code-required-tool-fixture button').getAttribute('aria-expanded') === 'true' && document.querySelector('#code-required-tool-fixture .tool-result-error')?.textContent.includes('Switch to Code mode')`);
    await run(`window.unmountCodeRequiredTool()`);
    await run(`document.querySelector('button[aria-label="Apps"]').click()`);
    await wait(`!!document.querySelector('.local-app-actions > button')`);
    await check(`!document.querySelector('aside[aria-label="Unfinished app publications"], aside[aria-label="Resume app development"]')`,
      'The library must not expose the retired recovery panels');
    await run(`document.querySelector('.local-app-actions > button').click()`);
    await expectCodeRequired();
    await run(`document.querySelector('.local-app-actions summary').click()`);
    await run(`[...document.querySelectorAll('.local-app-menu button')].find(button => button.textContent.includes('Publish to market')).click()`);
    await expectCodeRequired();
    await check(`window.projectCreationFixture.edits.length === 0 && window.projectCreationFixture.sessionRecoveries.length === 0
      && window.projectCreationFixture.publicationRecoveries.length === 0 && !document.querySelector('[role="dialog"]')`,
      'Chat must not edit, publish or resume an app');
    await run(`document.querySelector('.local-app-library-header button').click()`);
    await wait(`!!document.querySelector('[aria-label="Create project"]') && !document.querySelector('form[aria-busy=true]') && document.querySelector('.create-project-selected-folder')?.textContent.includes('/fixture/.current-product/.apps')`);
    await check(`window.projectCreationFixture.mode === 'code' && JSON.stringify(window.projectCreationFixture.switches) === '["code"]' && window.projectCreationFixture.defaults > 0 && document.querySelector('.create-project-selected-folder')?.textContent.includes('/fixture/.current-product/.apps') && window.projectCreationFixture.newSessions.length === 0 && window.projectCreationFixture.creates.length === 0`, 'Creating an app from Chat must switch to Code and stage a project without creating it');
    await run(`document.querySelector('.create-project-cancel').click()`);
    await wait(`!document.querySelector('[aria-label="Create project"]')`);
    await check(`window.projectCreationFixture.creates.length === 0 && window.projectCreationFixture.newSessions.length === 0`, 'Cancelling the staged project must not create a project or session');
    await window.loadURL(`${url}?recover=1`);
    await wait(`!!document.querySelector('button[aria-label="Apps"]')`);
    await run(`document.querySelector('button[aria-label="Apps"]').click()`);
    // Resumption now reaches the renderer through the host's onLocalAppEdit event.
    await wait(`typeof window.projectCreationFixture.requestEdit === 'function'`);
    await run(`window.lingxi.localApps.resumeAuthoringSession(window.projectCreationFixture.pendingSessions[0].requestId)`);
    await wait(`window.projectCreationFixture.newSessionPurposes[0]?.kind === 'recover-local-app' && document.querySelector('[contenteditable=true]')?.textContent.includes('创建一个本地应用')`);
    await check(`window.projectCreationFixture.sessionRecoveries[0] === 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff' && window.projectCreationFixture.newSessionPurposes[0].requestId === window.projectCreationFixture.sessionRecoveries[0] && window.projectCreationFixture.switches.length === 0`, 'Code recovery must use the exact saved intent and never switch spaces');
    await window.loadURL(url);
    await wait(`!!document.querySelector('[aria-label="Add project"]') && !document.querySelector('[aria-label="Add project"]').closest('[inert]')`);
    await open();
    await check(`document.activeElement?.getAttribute('aria-label') === 'Project name' && document.activeElement.readOnly`, 'Folder-derived name must receive initial focus');
    await check(`document.querySelector('.create-project-submit').disabled && window.projectCreationFixture.picks === 0`, 'Opening dialog must not select or create a folder');
    await check(`!!document.querySelector('[aria-label="Add project"]').closest('[inert]')`, 'The background must become inert while the project dialog is open');
    await screenshot('create-project-light');
    await run(`document.querySelector('.create-project-add-folder').click()`);
    await wait(`!document.querySelector('form[aria-busy=true]')`);
    await check(`document.querySelector('.create-project-submit').disabled`, 'Cancelled native picker must keep empty draft');
    await run(`window.projectCreationFixture.nextFolder = {id:'selected-1',path:'/Users/tester/Projects/Hanzi Play'}; document.querySelector('.create-project-add-folder').click()`);
    await wait(`document.querySelector('[aria-label="Project name"]').value === 'Hanzi Play'`);
    await check(`window.projectCreationFixture.creates.length === 0 && window.projectCreationFixture.projects.length === 1`, 'Selecting a folder must not add a project');
    await screenshot('create-project-selected');
    await run(`document.querySelector('.create-project-submit').click()`);
    await wait(`!!document.querySelector('.trust-folder-dialog')`);
    await check(`window.projectCreationFixture.creates.length === 0 && document.querySelector('.create-project-dialog').hasAttribute('inert')`, 'Trust review must precede creation and block the parent dialog');
    await check(`document.activeElement.classList.contains('trust-folder-cancel')`, 'Trust review must focus Cancel');
    await screenshot('trust-folder-light');
    await run(`document.querySelector('.trust-folder-cancel').dispatchEvent(new KeyboardEvent('keydown', {key:'Tab',bubbles:true,cancelable:true}))`);
    await check(`document.activeElement.classList.contains('trust-folder-close')`, 'Tab must wrap within the trust dialog');
    await run(`document.querySelector('.trust-folder-dialog').dispatchEvent(new KeyboardEvent('keydown', {key:'Escape',bubbles:true}))`);
    await wait(`!document.querySelector('.trust-folder-dialog') && document.activeElement.classList.contains('create-project-submit')`);
    await check(`window.projectCreationFixture.creates.length === 0 && document.querySelector('.create-project-folder-copy > span').textContent.includes('Hanzi Play')`, 'Cancelling trust must retain the source without creating a project');
    await run(`document.querySelector('.create-project-submit').click()`);
    await wait(`!!document.querySelector('.trust-folder-dialog')`);
    await run(`document.querySelector('.trust-folder-close').click()`);
    await wait(`!document.querySelector('.trust-folder-dialog')`);
    await run(`document.querySelector('.create-project-submit').click()`);
    await wait(`!!document.querySelector('.trust-folder-dialog')`);
    await run(`document.querySelector('.trust-folder-cancel').click()`);
    await wait(`!document.querySelector('.trust-folder-dialog')`);
    await run(`document.querySelector('.create-project-cancel').click()`);
    await wait(`!document.querySelector('[aria-label="Create project"]')`);
    await check(`window.projectCreationFixture.creates.length === 0 && document.activeElement.getAttribute('aria-label') === 'Add project'`, 'Cancel must preserve projects and restore focus');
    await open();
    await check(`document.querySelector('[aria-label="Project name"]').value === ''`, 'Reopening must start an empty draft');
    await run(`window.projectCreationFixture.pickerError='Fixture picker unavailable'; document.querySelector('.create-project-add-folder').click()`);
    await wait(`document.querySelector('.create-project-error')?.textContent.includes('Fixture picker unavailable')`);
    await run(`window.projectCreationFixture.pickerError=''; document.querySelector('.create-project-add-folder').click()`);
    await wait(`document.querySelector('[aria-label="Project name"]').value === 'Hanzi Play'`);
    await run(`window.projectCreationFixture.createError='Fixture creation failed'; document.querySelector('.create-project-submit').click()`);
    await confirmTrust();
    await wait(`document.querySelector('.create-project-error')?.textContent.includes('Fixture creation failed')`);
    await check(`!document.querySelector('.create-project-cancel').disabled`, 'Failed creation must permit retry or cancel');
    await run(`window.projectCreationFixture.createError=''; window.projectCreationFixture.holdCreate=true; document.querySelector('.create-project-submit').click()`);
    await confirmTrust();
    await wait(`!!window.projectCreationFixture.finishCreate`);
    await check(`document.querySelector('.create-project-submit').disabled && document.querySelector('.create-project-close').disabled`, 'Pending creation must prevent duplicate submissions');
    await check(`document.activeElement === document.querySelector('[aria-label="Create project"]')`, 'The pending dialog must retain keyboard focus when its controls disable');
    await run(`document.querySelector('[aria-label="Create project"]').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`);
    await check(`!!document.querySelector('[aria-label="Create project"]')`, 'Escape must not cancel an admitted creation');
    await run(`window.projectCreationFixture.finishCreate()`);
    await wait(`!document.querySelector('[aria-label="Create project"]') && !!document.querySelector('button[title="/Users/tester/Projects/Hanzi Play"]')`);
    await check(`window.projectCreationFixture.creates.length === 2 && window.projectCreationFixture.projects.length === 2`, 'Retry must add exactly one project and refresh the actual sidebar');

    await open();
    await run(`window.projectCreationFixture.nextFolder={id:'selected-2',path:'/Users/tester/Projects/Another project'}; document.querySelector('.create-project-add-folder').click()`);
    await wait(`document.querySelector('[aria-label="Project name"]').value === 'Another project'`);
    await run(`window.projectCreationFixture.holdCreate=false; window.projectCreationFixture.bootstrapErrorOnce=true; document.querySelector('.create-project-submit').click()`);
    await confirmTrust();
    await wait(`!document.querySelector('[aria-label="Create project"]')`);
    await check(`window.projectCreationFixture.projects.length === 3 && document.body.innerText.includes('Project created; refreshing the project list failed')`, 'A metadata refresh failure must not offer to retry an already successful creation');

    await run(`document.querySelector('.desktop-rail-settings').click()`);
    await wait(`!!document.querySelector('.settings-screen')`);
    await run(`document.querySelector('[data-nav-page="projects"]').click()`);
    await wait(`Array.from(document.querySelectorAll('.settings-screen button')).some(b => b.textContent.includes('Add project'))`);
    await run(`Array.from(document.querySelectorAll('.settings-screen button')).find(b => b.textContent.includes('Add project')).focus(); Array.from(document.querySelectorAll('.settings-screen button')).find(b => b.textContent.includes('Add project')).click()`);
    await wait(`!!document.querySelector('[aria-label="Create project"]')`);
    await check(`!!document.querySelector('.settings-screen').closest('[inert]')`, 'Settings must remain underneath the create dialog');
    await run(`document.querySelector('[aria-label="Project name"]').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`);
    await wait(`!document.querySelector('[aria-label="Create project"]')`);
    await check(`!!document.querySelector('.settings-screen') && !document.querySelector('.settings-screen').closest('[inert]')`, 'Escape must close only the project dialog and restore Settings');
    await check(`window.projectCreationFixture.rendererErrors.length === 0`, 'The real App must not throw renderer errors');

    await window.loadURL(url);
    await wait(`!!document.querySelector('[aria-label="Add project"]') && !document.querySelector('[aria-label="Add project"]').closest('[inert]')`);
    const openAppProject = async (ready = true) => {
      const previousDefaults = await run('window.projectCreationFixture.defaults');
      await run(`document.querySelector('button[aria-label="Apps"]').click(); document.querySelector('.local-app-library-header button').click()`);
      await wait(`!!document.querySelector('[aria-label="Create project"]')${ready ? ` && window.projectCreationFixture.defaults > ${previousDefaults} && !document.querySelector('form[aria-busy=true]')` : ''}`);
    };
    const nameApp = async (name, separator = '/') => {
      await run(`(() => { const input=document.querySelector('[aria-label="Project name"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(name)}); input.dispatchEvent(new Event('input',{bubbles:true})); })()`);
      await wait(`document.querySelector('.create-project-folder-copy > span')?.textContent.endsWith(${JSON.stringify(separator + name)})`);
    };
    await run(`window.projectCreationFixture.holdDefaults=true`);
    await openAppProject(false);
    await wait(`window.projectCreationFixture.defaultWaiters.length > 0`);
    await check(`!document.querySelector('.create-project-cancel').disabled`, 'A read-only default directory lookup must remain cancelable');
    await run(`document.querySelector('.create-project-cancel').click()`);
    await wait(`!document.querySelector('[aria-label="Create project"]')`);
    await run(`window.projectCreationFixture.holdDefaults=false; window.projectCreationFixture.defaultWaiters.splice(0).forEach(resolve => resolve())`);
    await check(`!document.querySelector('[aria-label="Create project"]') && window.projectCreationFixture.creates.length === 0 && window.projectCreationFixture.newSessions.length === 0`, 'A canceled lookup must not reopen the dialog or create an app');
    await openAppProject();
    await check(`!document.querySelector('[aria-label="Project name"]').readOnly && document.querySelector('.create-project-folder-copy > span').textContent.startsWith('/fixture/.current-product/.apps/')`, 'Apps must use the product-provided default root with a named child project');
    await check(`window.projectCreationFixture.newSessions.length === 0 && window.projectCreationFixture.projects.length === 1`, 'Opening an app project dialog must preserve the selected repository and chat');
    await nameApp('Canceled app');
    await run(`document.querySelector('.create-project-cancel').click()`);
    await wait(`!document.querySelector('[aria-label="Create project"]')`);
    await check(`window.projectCreationFixture.creates.length === 0 && window.projectCreationFixture.newSessions.length === 0`, 'Canceling app creation must add neither a project nor a chat');
    await run(`window.projectCreationFixture.defaultError='Product directory unavailable'`);
    await openAppProject();
    await check(`document.querySelector('.create-project-error')?.textContent.includes('Product directory unavailable')`, 'Product directory errors must be recoverable in the project dialog');
    await run(`window.projectCreationFixture.defaultError=''; document.querySelector('.create-project-default-folder').click()`);
    await wait(`!document.querySelector('form[aria-busy=true]') && !document.querySelector('[aria-label="Project name"]').readOnly`);
    await nameApp('Reading garden');
    await screenshot('create-local-app-project');
    await run(`document.querySelector('.create-project-submit').click()`);
    await confirmTrust();
    await wait(`!document.querySelector('[aria-label="Create project"]') && window.projectCreationFixture.newSessions.length === 1 && document.querySelector('[contenteditable=true]')?.textContent.includes('创建一个本地应用')`);
    await check(`window.projectCreationFixture.newSessions[0] === '/fixture/.current-product/.apps/Reading garden' && window.projectCreationFixture.projects.length === 2`, 'Confirmed app creation must create exactly one chat in its own project');
    await check(`window.projectCreationFixture.newSessionPurposes[0]?.intent?.name === 'Reading garden'`, 'The durable draft title must come from the selected Local App project');
    await openAppProject();
    await run(`window.projectCreationFixture.nextFolder={id:'explicit-app-folder',path:'/Users/tester/Projects/Explicit app'}; document.querySelector('.create-project-add-folder').click()`);
    await wait(`document.querySelector('[aria-label="Project name"]').value === 'Explicit app'`);
    await check(`document.querySelector('[aria-label="Project name"]').readOnly && window.projectCreationFixture.pickerPurposes.at(-1) === 'local-app'`, 'Apps may explicitly choose an existing directory without renaming it');
    await run(`document.querySelector('.create-project-submit').click()`);
    await confirmTrust();
    await wait(`!document.querySelector('[aria-label="Create project"]') && window.projectCreationFixture.newSessions.length === 2`);
    await check(`window.projectCreationFixture.newSessions[1] === '/Users/tester/Projects/Explicit app' && window.projectCreationFixture.rendererErrors.length === 0`, 'Explicit app workspaces must own their chat without renderer errors');
    const editRequest = { id: 'a12345678901234567890', name: 'Recovered reader', authoring: { sourceDirectory: '/fixture/Removed project' }, authoringSourceMissing: true, authoringAction: 'sourceMissing' };
    const previousDraft = await run(`document.querySelector('[contenteditable=true]').textContent`);
    await run(`window.projectCreationFixture.requestEdit(${JSON.stringify(editRequest)})`);
    await wait(`!!document.querySelector('[aria-label="Create project"]') && !document.querySelector('form[aria-busy=true]')`);
    await check(`window.projectCreationFixture.newSessions.length === 2`, 'Modifying an app with a removed source must first confirm its authoring workspace');
    await run(`document.querySelector('.create-project-cancel').click()`);
    await wait(`!document.querySelector('[aria-label="Create project"]')`);
    await check(`window.projectCreationFixture.newSessions.length === 2 && document.querySelector('[contenteditable=true]').textContent === ${JSON.stringify(previousDraft)}`, 'Canceling source recovery must preserve the unrelated chat and its draft');
    await run(`window.projectCreationFixture.requestEdit(${JSON.stringify(editRequest)})`);
    await wait(`!!document.querySelector('[aria-label="Create project"]') && !document.querySelector('form[aria-busy=true]')`);
    await nameApp('Recovered reader');
    await run(`document.querySelector('.create-project-submit').click()`);
    await confirmTrust();
    await wait(`!document.querySelector('[aria-label="Create project"]') && window.projectCreationFixture.newSessions.length === 3 && document.querySelector('[contenteditable=true]')?.textContent.includes('修改本地应用「Recovered reader」')`);
    await check(`window.projectCreationFixture.newSessions[2] === '/fixture/.current-product/.apps/Recovered reader' && window.projectCreationFixture.rendererErrors.length === 0`, 'Recovered apps must draft only into the confirmed workspace');
    const draftBeforeFailure = await run(`document.querySelector('[contenteditable=true]').textContent`);
    await run(`window.projectCreationFixture.newSessionError='socket disconnected secret-host-token'`);
    await openAppProject();
    await nameApp('Retry app');
    await run(`document.querySelector('.create-project-submit').click()`);
    await confirmTrust();
    await wait(`!document.querySelector('[aria-label="Create project"]') && document.querySelector('.desktop-notification[role="alert"] .desktop-notification-detail')?.textContent.includes('authoring chat')`);
    await check(`(() => { const notifications = Array.from(document.querySelectorAll('.desktop-notification[role="alert"]')); const text = notifications.map(item => item.textContent).join(' '); return notifications.length === 1 && text.includes('/fixture/.current-product/.apps/Retry app') && text.includes('Choose that source folder to retry') && text.includes('Engine connection interrupted') && !text.includes('secret-host-token') && document.querySelector('[contenteditable=true]').textContent === ${JSON.stringify(draftBeforeFailure)}; })()`, 'Authoring startup failures must identify the saved workspace, safely classify the cause and preserve the previous draft');
    await run(`window.projectCreationFixture.newSessionError=''`);
    await openAppProject();
    await run(`window.projectCreationFixture.nextFolder={id:'retry-workspace',path:'/fixture/.current-product/.apps/Retry app'}; document.querySelector('.create-project-add-folder').click()`);
    await wait(`document.querySelector('[aria-label="Project name"]').value === 'Retry app' && !document.querySelector('form[aria-busy=true]')`);
    await run(`document.querySelector('.create-project-submit').click()`);
    await confirmTrust();
    await wait(`!document.querySelector('[aria-label="Create project"]') && window.projectCreationFixture.newSessions.length === 5 && document.querySelector('[contenteditable=true]')?.textContent.includes('创建一个本地应用')`);
    await check(`window.projectCreationFixture.projects.filter(path => path === '/fixture/.current-product/.apps/Retry app').length === 1 && !document.querySelector('.desktop-notification[role="alert"]') && window.projectCreationFixture.rendererErrors.length === 0`, 'Retry must use the saved workspace without duplicating a project or leaking a renderer error');
    const mixedRoot = '/fixture/Cloud\\Sync/.current-product/.apps';
    await run(`window.projectCreationFixture.appsRoot=${JSON.stringify(mixedRoot)}`);
    await openAppProject();
    await nameApp('Mixed path');
    await check(`document.querySelector('.create-project-folder-copy > span').textContent === ${JSON.stringify(mixedRoot + '/Mixed path')}`, 'POSIX directory names containing a backslash must keep their literal path');
    await run(`window.projectCreationFixture.nextFolder={id:'literal-backslash',path:${JSON.stringify('/fixture/My\\Files')}}; document.querySelector('.create-project-add-folder').click()`);
    await wait(`!document.querySelector('form[aria-busy=true]')`);
    await check(`document.querySelector('[aria-label="Project name"]').value === ${JSON.stringify('My\\Files')}`, 'A POSIX backslash in the source folder name must not be treated as a separator');
    await run(`document.querySelector('.create-project-cancel').click()`);
    await wait(`!document.querySelector('[aria-label="Create project"]')`);
    const windowsRoot = 'C:\\Users\\tester\\.another-product\\.apps';
    await run(`window.lingxi.platform='win32'; window.projectCreationFixture.appsRoot=${JSON.stringify(windowsRoot)}`);
    await openAppProject();
    await nameApp('Windows reader', '\\');
    await check(`document.querySelector('.create-project-folder-copy > span').textContent === ${JSON.stringify(windowsRoot + '\\Windows reader')}`, 'Windows project previews must use native directory separators');
    await run(`window.projectCreationFixture.nextFolder={id:'windows-folder',path:${JSON.stringify('C:\\Users\\tester\\Existing app')}}; document.querySelector('.create-project-add-folder').click()`);
    await wait(`!document.querySelector('form[aria-busy=true]')`);
    await check(`document.querySelector('[aria-label="Project name"]').value === 'Existing app'`, 'Windows source folders must keep their final directory name');
    await run(`document.querySelector('.create-project-cancel').click(); window.lingxi.platform='darwin'`);
    await wait(`!document.querySelector('[aria-label="Create project"]')`);

    await window.loadURL(url + '?dark');
    await wait(`!!document.querySelector('[aria-label="Add project"]') && !document.querySelector('[aria-label="Add project"]').closest('[inert]')`);
    await open(); await screenshot('create-project-dark');
    await run(`document.querySelector('.create-project-close').focus()`);
    await run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',shiftKey:true,bubbles:true,cancelable:true}))`);
    await check(`document.activeElement.classList.contains('create-project-cancel')`, 'Shift-Tab must wrap within the modal');
    await run(`document.querySelector('[aria-label="Create project"]').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`);
    await wait(`!document.querySelector('[aria-label="Create project"]')`);
    window.setContentSize(360, 650);
    await open();
    await check(`(() => { const d=document.querySelector('.create-project-dialog'),r=d.getBoundingClientRect(); return r.left>=0 && r.right<=innerWidth && d.scrollWidth<=d.clientWidth; })()`, 'Narrow dialog must fit the viewport');
    await screenshot('create-project-narrow');
    await run(`window.projectCreationFixture.nextFolder={id:'trust-long',path:'/Users/tester/Projects/A very long project folder/with additional nested folders/项目目录'}; document.querySelector('.create-project-add-folder').click()`);
    await wait(`!document.querySelector('form[aria-busy=true]')`);
    await run(`document.querySelector('.create-project-submit').click()`);
    await wait(`!!document.querySelector('.trust-folder-dialog')`);
    await check(`(() => { const d=document.querySelector('.trust-folder-dialog'),r=d.getBoundingClientRect(); return r.left>=0 && r.right<=innerWidth && d.scrollWidth<=d.clientWidth; })()`, 'Trust dialog must wrap long paths within a narrow viewport');
    await screenshot('trust-folder-narrow');
    await run(`document.querySelector('.trust-folder-cancel').click()`);
    await wait(`!document.querySelector('.trust-folder-dialog')`);
    window.setContentSize(900, 700);
    await run(`document.querySelector('.create-project-submit').click()`);
    await wait(`!!document.querySelector('.trust-folder-dialog')`);
    await screenshot('trust-folder-dark');
    console.log(JSON.stringify({ toolCodeRequired: true, chatRequiresCode: true, chatActionsBlocked: true, codeSessionRecovery: true, opening: true, stagedSelection: true, cancel: true, retry: true, busy: true, sidebarRefresh: true, refreshFailure: true, settingsEntry: true, appProject: true, canceledLookup: true, sourceRecovery: true, startupRecovery: true, nativePaths: true, focusAndEscape: true, narrow: true }));
  } catch (error) { console.error(error); process.exitCode = 1; }
  finally { window.destroy(); app.exit(process.exitCode ?? 0); }
}
void main().catch(error => { console.error(error); app.exit(1); });
