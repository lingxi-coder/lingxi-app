import assert from 'node:assert/strict';
import { app, BrowserWindow } from 'electron';
import { configureFixtureWindow, waitForFixture } from './electron-test-environment.mjs';
import { runSettingsFixture } from './settings-screen-process.mjs';

const url = process.argv.find(value => value.startsWith('http://'));
if (!url || !process.env.LINGXI_TEST_USER_DATA) throw new Error('isolated fixture required');
app.setPath('userData', process.env.LINGXI_TEST_USER_DATA);
app.commandLine.appendSwitch('disable-gpu');

async function main() {
  await app.whenReady();
  const win = new BrowserWindow({ show: false, width: 1120, height: 800,
    webPreferences: { sandbox: true, backgroundThrottling: false } });
  const web = win.webContents;
  const js = source => web.executeJavaScript(source);
  const wait = expression => waitForFixture(web, expression, 12_000);
  const fixture = 'window.handoffFixture';
  const editor = 'document.querySelector(".beta-rich-prompt")';
  const visible = node => `${node}?.getClientRects().length && !${node}.closest('[inert]') && !${node}.disabled`;

  async function click(selector) {
    const button = `document.querySelector(${JSON.stringify(selector)})`;
    await wait(visible(button));
    await js(`${button}.click()`);
  }
  async function expectDraft(mode, text) {
    await wait(`${fixture}.active().mode === "${mode}" && document.querySelector('[data-conversation-space="${mode}"][aria-pressed="true"]')
      && ${editor}?.isContentEditable && ${editor}.textContent === ${JSON.stringify(text)}`);
  }
  async function write(text) {
    await js(`(() => {
      const editor = ${editor};
      editor.focus();
      getSelection().selectAllChildren(editor);
    })()`);
    await web.insertText(text);
    await wait(`${editor}.textContent === ${JSON.stringify(text)}`);
  }
  async function switchTo(mode, text) {
    await click(`button[data-conversation-space="${mode}"]`);
    await expectDraft(mode, text);
  }
  async function handoff(from, to, project) {
    const id = await js(`${fixture}.originals.${from}.sessionId`);
    const row = `document.querySelector('[data-session-id="${id}"][aria-current="page"]')`;
    await wait(visible(row));
    await js(`${row}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 }))`);
    await click('.session-actions-menu [data-handoff-open]');
    const picker = 'document.querySelector("[data-handoff-dialog] select[data-handoff-project]")';
    await wait(visible(picker));
    assert.equal(await js(`${picker}.value`), '', 'A project must require an explicit choice');
    assert.deepEqual(await js(`Array.from(${picker}.options, option => option.value).sort()`),
      ['', await js(`${fixture}.originals.${to}.projectId`)], 'Only projects in the target space are eligible');
    if (project) await js(`${picker}.value = ${JSON.stringify(project)}; ${picker}.dispatchEvent(new Event('change', { bubbles: true }))`);
    await click('[data-handoff-dialog] button[data-handoff-confirm]');
    await expectDraft(to, 'Summary for ' + to);
    assert.equal(await js(`${fixture}.active().projectId`), project);
    assert.equal(await js(`${fixture}.active().handoff.sourceSessionId`), id);
    assert.equal(await js(`(() => {
      const link = document.querySelector('[data-handoff-source]');
      const text = link.querySelector('span').getBoundingClientRect();
      return text.right <= link.getBoundingClientRect().right + 1 &&
        text.right <= document.querySelector('.desktop-topbar-project').getBoundingClientRect().right + 1;
    })()`), true, 'the source label must not cover the other toolbar actions');
    await write('Edited summary for ' + to);
    await click('button[data-handoff-source]');
    await expectDraft(from, 'Original ' + from);
    assert.equal(await js(`${fixture}.active().sessionId`), id);
    await switchTo(to, 'Edited summary for ' + to);
  }

  try {
    await win.loadURL(url);
    await configureFixtureWindow(win, { nativeInput: true });
    await wait(`${fixture} && ${editor}?.isContentEditable`);
    assert.equal(await js('document.querySelector(".desktop-rail-projects").getAttribute("aria-label")'), 'AI');
    assert.equal(await js('document.querySelector(".desktop-rail-projects").textContent.trim()'), 'AI');
    await write('Original chat');
    await switchTo('chat', 'Original chat');
    await wait('document.querySelectorAll(".assistant-actions").length === 2');
    await click('.assistant-actions [aria-label="More"]');
    await wait('document.querySelector(".assistant-action-menu button")?.textContent === "Branch in new chat"');
    await click('.assistant-action-menu button');
    await wait(`${fixture}.active().sessionId !== ${fixture}.originals.chat.sessionId`);
    await expectDraft('chat', '');
    await wait('document.querySelector(".desktop-stage")?.textContent.includes("First answer")');
    assert.equal(await js('document.querySelector(".desktop-stage").textContent.includes("Next answer")'), false);
    await click(`[data-session-id="${await js(`${fixture}.originals.chat.sessionId`)}"]`);
    await expectDraft('chat', 'Original chat');
    await wait('document.querySelector(".desktop-stage")?.textContent.includes("Next answer")');
    await click('.desktop-space-continue');
    await wait('document.activeElement.matches("[data-handoff-project]")');
    web.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    web.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    await wait('!document.querySelector("[data-handoff-dialog]")');
    await expectDraft('chat', 'Original chat');
    assert.equal(await js(`${fixture}.result.handoffs.length`), 0);
    await switchTo('code', '');
    await write('Original code');
    await switchTo('chat', 'Original chat');
    await switchTo('code', 'Original code');
    await switchTo('chat', 'Original chat');
    await handoff('chat', 'code', '/fixture/notes');

    // The new summary belongs to a fresh session; the original project draft must still exist.
    const original = await js(`${fixture}.originals.code.sessionId`);
    const summary = await js(`${fixture}.active().sessionId`);
    await click(`[data-session-id="${original}"]`);
    await expectDraft('code', 'Original code');
    await click(`.desktop-space-draft[data-draft-id="${summary}"]`);
    await expectDraft('code', 'Edited summary for code');
    assert.equal(await js(`${fixture}.active().sessionId`), summary);
    await click(`[data-session-id="${original}"]`);
    await expectDraft('code', 'Original code');
    await handoff('code', 'chat', null);
    return await js(`${fixture}.result`);
  } catch (error) {
    const details = await js(`({ page: document.body.innerText, result: ${fixture}?.result })`);
    throw new Error(`${error.message}\n${JSON.stringify(details)}`, { cause: error });
  } finally {
    win.destroy();
  }
}

void runSettingsFixture(app, main);
