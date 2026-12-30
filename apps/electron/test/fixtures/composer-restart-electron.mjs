import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, ipcMain } from 'electron';
import { configureFixtureWindow, waitForFixture } from './electron-test-environment.mjs';
import { runSettingsFixture } from './settings-screen-process.mjs';

const url = process.argv.find(value => value.startsWith('http://'));
const { LINGXI_TEST_USER_DATA: profile, LINGXI_RESTART_PHASE: phase } = process.env;
if (!url || !profile || !phase) throw new Error('isolated fixture required');
app.setPath('userData', profile);
app.commandLine.appendSwitch('disable-gpu');

function fixtureStore() {
  const { ComposerDraftStore } = createRequire(import.meta.url)(join(profile, 'draft-store.cjs'));
  let uid = phase === 'other-account' ? 'account-b' : 'account-a';
  let scope = randomUUID();
  let store = new ComposerDraftStore(profile, uid);
  ipcMain.handle('drafts:index', () => {
    const rows = store.list();
    return {
      uid, failFirstRead: phase === 'restore', drafts: rows.filter(row => row.unsent).map(row => row.owner), selected: store.selected('code'),
      composer: { scope, entries: rows.map(({ owner, preview }) => ({ sessionId: owner.sessionId, preview })) },
    };
  });
  ipcMain.handle('drafts:select', (_, id) => store.select('code', id));
  ipcMain.handle('drafts:read', (_, requested, id) => {
    assert.equal(requested, scope);
    return store.get(id)?.content ?? null;
  });
  ipcMain.handle('drafts:save', (_, requested, owner, content) => {
    assert.equal(requested, scope);
    if (content === null) store.remove(owner.sessionId);
    else store.save(owner, content, owner.mode === 'code');
  });
  return {
    get store() { return store; },
    switchBack() {
      scope = randomUUID();
      uid = 'account-a';
      store = new ComposerDraftStore(profile, uid);
    },
  };
}

async function main() {
  await app.whenReady();
  const host = fixtureStore();
  const win = new BrowserWindow({ show: false, width: 1120, height: 800,
    webPreferences: { sandbox: true, backgroundThrottling: false,
      preload: fileURLToPath(new URL('./composer-restart-preload.cjs', import.meta.url)) } });
  const web = win.webContents;
  const js = source => web.executeJavaScript(source);
  const wait = expression => waitForFixture(web, expression, 12_000);
  const editor = 'document.querySelector(".beta-rich-prompt")';
  const active = 'window.restartFixture.active()';
  const image = 'document.querySelector(\'li.composer-image-attachment[title="tiny.png"] img\')?.naturalWidth === 1';
  const chatText = 'Check <draft> & 灵犀';
  const firstEdit = 'Draft before handoff';
  const codeText = 'Unsent Code notes';
  const skill = 'lingxi-mention://skill?name=review&target=%2Fmy+skills%2FSKILL.md';
  const restored = phase === 'restore' || phase === 'after-send';

  async function click(selector) {
    const button = `document.querySelector(${JSON.stringify(selector)})`;
    await wait(`${button}?.getClientRects().length && !${button}.disabled && !${button}.closest('[inert]')`);
    await js(`${button}.click()`);
  }
  async function expectText(mode, text) {
    await wait(`${active}.mode === "${mode}" && document.querySelector('[data-conversation-space="${mode}"][aria-pressed="true"]')
      && ${editor}?.isContentEditable && ${editor}.textContent === ${JSON.stringify(text)}`);
  }
  async function write(text) {
    await js(`${editor}.focus(); getSelection().selectAllChildren(${editor})`);
    await web.insertText(text);
    await wait(`${editor}.textContent === ${JSON.stringify(text)}`);
  }
  async function editedHandoff() {
    await js(`(() => {
      const prompt = ${editor};
      prompt.innerHTML = '<span data-file-mention="src/my file.ts" contenteditable="false">my file.ts</span>'
        + '<a data-context-mention="${skill}" contenteditable="false">@review</a> Updated<div>第二行</div>';
      prompt.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
      const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jM1sAAAAASUVORK5CYII='), c => c.charCodeAt(0));
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File([bytes], 'tiny.png', { type: 'image/png' }));
      prompt.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
    })()`);
    await wait(image);
  }

  try {
    const rows = host.store.list();
    assert.equal(rows.length, restored ? (phase === 'restore' ? 3 : 2) : 0, 'unexpected stored drafts at launch');
    await win.loadURL(url);
    await configureFixtureWindow(win, { nativeInput: true });
    await wait(`window.restartFixture && document.querySelector('[data-session-id][aria-current="page"]') && ${editor}?.isContentEditable`);
    if (phase === 'restore') {
      await wait('document.querySelector("[data-draft-retry]")');
      await write('Typed before recovery');
      await click('[data-draft-retry]');
      await expectText('chat', chatText + '\nTyped before recovery');
      await write(chatText);
    }
    await expectText('chat', phase === 'restore' ? chatText : '');
    if (phase === 'write') await write(firstEdit);
    await click('[data-conversation-space="code"]');
    if (!restored) {
      await expectText('code', '');
      assert.equal(await js('document.querySelectorAll("[data-draft-id]").length'), 0);
      if (phase === 'write') await write(codeText);
      await click('[data-conversation-space="chat"]');
      await expectText('chat', phase === 'write' ? firstEdit : '');
      if (phase === 'other-account') {
        const repeat = 'Private to the other account';
        await write(repeat);
        await js('window.restartFixture.deferSend()');
        await click('.composer-send-presence button');
        await wait(`document.querySelector('.user-message-bubble[data-delivery="pending"]') && ${editor}.textContent === ''`);
        await write(repeat);
        await js('window.restartFixture.accept()');
        await wait(`Boolean(document.querySelector('.user-message-bubble:not([data-delivery])'))`);
        await expectText('chat', repeat);
        const id = await js(`${active}.sessionId`);
        assert.deepEqual(host.store.get(id)?.content.parts, [{ kind: 'text', text: repeat }],
          'a late send acknowledgement must not erase a retyped identical draft');
        // The active session UUID stays the same across this live account change.
        host.switchBack();
        await js('window.restartFixture.accountChanged()');
        await expectText('chat', chatText);
      } else {
        await click('.desktop-space-continue');
        await click('[data-handoff-dialog] button[data-handoff-confirm]');
        await expectText('code', 'Handoff summary');
        await editedHandoff();
        await click('[data-handoff-source]');
        await expectText('chat', firstEdit);
        await wait(`window.fixtureDrafts.index().then(async ({ selected, composer }) => composer.entries.length === 3
          && (await window.fixtureDrafts.read(composer.scope, selected))?.images[0]?.name === 'tiny.png')`);
        // Close immediately after the last keystroke, before an autosave timer can fire.
        await write(chatText);
      }
    } else {
      const plain = rows.find(row => row.unsent && !row.owner.handoff).owner;
      const handoff = rows.find(row => row.owner.handoff).owner;
      assert.equal(host.store.selected('code'), handoff.sessionId);
      await wait(`${active}.sessionId === "${handoff.sessionId}" && ${image}
        && ${editor}.querySelector('[data-file-mention="src/my file.ts"]')?.contentEditable === 'false'
        && ${editor}.querySelector('[data-context-mention]')?.dataset.contextMention === '${skill}'
        && ${editor}.innerText.endsWith(' Updated\\n第二行')`);
      assert.equal(await js(`document.querySelector('[data-draft-id="${plain.sessionId}"] > span')?.textContent`), codeText);
      await click(`[data-draft-id="${plain.sessionId}"]`);
      await expectText('code', codeText);
      assert.equal(await js('document.querySelectorAll(".composer-image-attachment").length'), 0);
      await click(`[data-draft-id="${handoff.sessionId}"]`);
      await wait(image);
      await click('button[data-handoff-source]');
      await expectText('chat', phase === 'restore' ? chatText : '');
      if (phase === 'restore') {
        await write('Reviewed and ready');
        await click('.composer-send-presence button');
        await wait(`window.restartFixture.result.sent.length === 1 && ${editor}.textContent === ''
          && window.fixtureDrafts.index().then(index => index.composer.entries.length === 2)`);
      }
    }
    return await js('window.restartFixture.result');
  } catch (error) {
    const details = await js('({ page: document.body.innerText, result: window.restartFixture?.result })');
    throw new Error(`${error.message}\n${JSON.stringify({ ...details, drafts: host.store.list() })}`, { cause: error });
  } finally {
    await new Promise(resolve => { win.once('closed', resolve); win.close(); });
  }
}

void runSettingsFixture(app, main);
