import { app, BrowserWindow } from 'electron';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { writeSync } from 'node:fs';
import { SETTINGS_QUIT } from './settings-screen-process.mjs';
import { configureFixtureWindow } from './electron-test-environment.mjs';
import { join } from 'node:path';

const url = process.argv.find((argument) => argument.startsWith('http://') || argument.startsWith('https://'));
if (!url) throw new Error('fixture URL is required');

if (process.env.LINGXI_PROMPT_TEST_QUIT) app.once('quit', (_event, code) => writeSync(1, `${SETTINGS_QUIT}${code}\n`));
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
  const state = await webContents.executeJavaScript(`({
    prompt: document.querySelector('[aria-label="Prompt"]')?.textContent ?? null,
    fixture: Boolean(window.__composerDraftTest),
  })`);
  throw new Error(`timed out waiting for: ${expression}; state=${JSON.stringify(state)}`);
}

async function setPrompt(webContents, text) {
  await webContents.executeJavaScript(`(() => {
    const prompt = document.querySelector('[aria-label="Prompt"]');
    prompt.textContent = ${JSON.stringify(text)};
    prompt.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ${JSON.stringify(text)} }));
  })()`);
}

async function switchSession(webContents, sessionId) {
  await webContents.executeJavaScript(`window.__composerDraftTest.switchSession(${JSON.stringify(sessionId)})`);
}

const tinyImage = 'li.composer-image-attachment[title="tiny.png"]';
async function attachRichDraft(webContents) {
  await webContents.executeJavaScript(`(() => {
    const prompt = document.querySelector('[aria-label="Prompt"]');
    prompt.innerHTML = '<span data-file-mention="src/app.ts" contenteditable="false">app.ts</span> inspect this';
    prompt.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ' inspect this' }));
    const input = document.querySelector('input[type="file"]');
    const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jM1sAAAAASUVORK5CYII='), char => char.charCodeAt(0));
    const file = new File([bytes], 'tiny.png', { type: 'image/png' });
    const transfer = new DataTransfer();
    transfer.items.add(file);
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor(webContents, `document.querySelector('${tinyImage} img')?.naturalWidth === 1`);
}

async function main() {
  await app.whenReady();
  const window = new BrowserWindow({
    show: false,
    width: 900,
    height: 700,
    // The hidden fixture awaits animation frames after voice mode and caret changes.
    webPreferences: { sandbox: true, backgroundThrottling: false, ...(process.env.LINGXI_TEST_PRELOAD ? { preload: process.env.LINGXI_TEST_PRELOAD } : {}) },
  });

  try {
    await window.loadURL(url);
    const { webContents } = window;
    await waitFor(webContents, `Boolean(window.__composerDraftTest && document.querySelector('[aria-label="Prompt"]'))`);

    // Both Flow and the default composer fixture wait for animation frames.
    // A hidden renderer need not receive frames on Xvfb or the Windows runner.
    await configureFixtureWindow(window, { measureFrames: true });
    if (new URL(url).searchParams.has('space-drafts')) {
      const run = expression => webContents.executeJavaScript(expression);
      const fixture = 'window.__composerDraftTest';
      const prompt = 'document.querySelector(\'[aria-label="Prompt"]\')';
      const chat = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const code = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const draft = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
      const show = async (id, text, pendingId, scope = { mode: id === chat ? 'chat' : 'code' }) => {
        await run(`(() => {
          ${fixture}.setSessionLoading(${id.startsWith('pending-')});
          ${fixture}.switchSession(${JSON.stringify(id)}, ${JSON.stringify(pendingId)}, ${JSON.stringify(scope)});
        })()`);
        await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
        await waitFor(webContents, `${prompt}.textContent === ${JSON.stringify(text)}
          && document.querySelector('[aria-label="Add context"]').disabled === ${id.startsWith('pending-')}`);
      };
      const offer = async (sessionId, text, requestId) => {
        await run(`${fixture}.offerLinkDraft(${JSON.stringify({ sessionId, text, requestId })})`);
      };
      await attachRichDraft(webContents);
      await show('pending-space:1', '');
      assert.equal(await run(`${fixture}.storedDraft('${chat}')`), 'inspect this');
      await setPrompt(webContents, 'typed during Code startup');
      await show(code, 'typed during Code startup', 'pending-space:1');
      await show(chat, 'app.ts inspect this');
      const rich = `Boolean(${prompt}.querySelector('[data-file-mention="src/app.ts"]')) && document.querySelector('${tinyImage} img')?.naturalWidth === 1`;
      await waitFor(webContents, rich);
      await show('pending-new:2', '');
      await setPrompt(webContents, 'superseded by a different navigation');
      await run(`${prompt}.insertAdjacentHTML('beforeend', '<span data-file-mention="hidden.ts">hidden.ts</span><span data-context-mention="secret">secret</span>')`);
      await show(code, 'typed during Code startup', 'pending-new:3');
      const recover = 'document.querySelector("[data-restore-unsent-text]")';
      await waitFor(webContents, `Boolean(${recover})`);
      assert.equal(await run(`${fixture}.storedDraft('pending-new:2')`), undefined);
      // Recovery is scoped to both the logical project and the actual workspace.
      for (const scope of [{ projectId: null }, { path: '/moved' }, { bot: true }, { app: true }]) {
        await show('excluded', '', undefined, scope);
        assert.equal(await run(`Boolean(${recover})`), false);
      }
      await show('pending-space:4', '', undefined, { mode: 'chat' });
      await show(chat, 'app.ts inspect this', 'pending-space:4');
      assert.equal(await run(`Boolean(${recover})`), false);
      await waitFor(webContents, rich);
      await show(code, 'typed during Code startup');
      await run(`${recover}.click()`);
      const restored = 'typed during Code startup\nsuperseded by a different navigation';
      await waitFor(webContents, `!${recover} && ${prompt}.textContent === ${JSON.stringify(restored)}`);
      assert.equal(await run(`Boolean(${prompt}.querySelector('span'))`), false);
      await show('pending-space:5', '');
      await setPrompt(webContents, 'discard me');
      await show(code, restored);
      await run(`${recover}.nextElementSibling.click()`);
      await waitFor(webContents, `!${recover} && ${prompt}.textContent === ${JSON.stringify(restored)}`);
      await show('pending-new:app:6', '');
      await setPrompt(webContents, 'not an ordinary draft');
      await show(code, restored);
      assert.equal(await run(`Boolean(${recover})`), false);
      await show(chat, 'app.ts inspect this');
      await offer(draft, 'summary <one>', 'forward');
      await show(draft, 'summary <one>');
      assert.equal(await run(`!!document.querySelector('${tinyImage}') || !!${prompt}.querySelector('one')`), false);
      await setPrompt(webContents, 'edited Code summary');
      await show(chat, 'app.ts inspect this');
      await offer(chat, 'summary two', 'return');
      const merged = 'app.ts inspect this\nsummary two';
      await waitFor(webContents, `${prompt}.textContent === ${JSON.stringify(merged)} && ${rich}`);
      await show(draft, 'edited Code summary');
      await show(chat, merged);
      await waitFor(webContents, rich);
      assert.equal(await run(`${fixture}.lastSentPrompt()`), '');
      process.stdout.write(JSON.stringify({ spaceDrafts: true }) + '\n');
      return;
    }
    if (new URL(url).searchParams.has('flow-now')) {
      const run = expression => webContents.executeJavaScript(expression);
      const fixture = 'window.__composerDraftTest';
      const send = 'document.querySelector(".composer-send-presence button")';
      const type = async (text, count) => {
        await setPrompt(webContents, text);
        await waitFor(webContents, `!${send}.disabled`);
        await run(`${send}.click()`);
        await waitFor(webContents, `${fixture}.flowPrompts().length === ${count}`);
      };
      await run(`document.querySelector('[aria-label="Turn On Flow Mode"]').click()`);
      await waitFor(webContents, `${fixture}.audioOperationTypes().includes('listen')`);
      const id = await run(`${fixture}.audioOwnerEvents().find(e => e.action === 'retain').leaseId`);
      assert.ok(id);
      await run(`${fixture}.finishSpeech()`);
      await waitFor(webContents, `${fixture}.flowPrompts().length === 1`);
      await type('typed follow-up', 2);
      await run(`document.querySelector('[aria-label="Close Flow Mode"]').click()`);
      await waitFor(webContents, `${fixture}.audioOwnerEvents().some(e => e.action === 'release')`);
      await type('normal message', 3);
      const messages = await run(`${fixture}.flowPrompts()`);
      assert.deepEqual(messages.map(m => m.text), ['spoken follow-up', 'typed follow-up', 'normal message']);
      assert.deepEqual(messages.map(m => m.flowLeaseId), [id, id, undefined]);
      process.stdout.write(JSON.stringify({ flowNow: true }) + '\n');
      return;
    }
    if (new URL(url).searchParams.has('voice-quota')) {
      const run = expression => webContents.executeJavaScript(expression).catch(error => {
        throw new Error(`Voice quota fixture failed at ${expression}`, { cause: error });
      });
      const fixture = 'window.__composerDraftTest';
      const settled = () => run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
      const select = async account => {
        await run(`${fixture}.setDictationAccount(${JSON.stringify(account)})`);
        await settled();
      };
      const start = `document.querySelector('[aria-label="Turn On Flow Mode"]')`;
      const panel = `document.querySelector('[role="group"][aria-label="Flow Mode"]')`;
      const guide = `document.querySelector('[data-testid="audio-setup-guide"]')`;
      for (const exhausted of [undefined, 'B']) {
        await select({ session: 'A' });
        await run(`${start}.click()`);
        await waitFor(webContents, `${guide}?.textContent.includes('Studio A')`);
        await select({ session: 'B', exhausted });
        await waitFor(webContents, `!!${start}`);
        if (exhausted) {
          assert.match(await run(`${guide}?.textContent`), /Studio B/);
          await select({ session: 'B' });
        }
        await run(`${start}.click()`);
        await waitFor(webContents, `${panel}?.textContent.includes('Checking voice service')`);
        assert.equal(await run(`!!${guide}`), false, 'preflight for B must not adopt A’s error');
        await run(`${fixture}.confirmRealtimeStart()`);
        await waitFor(webContents, `${panel}?.textContent.includes('Listening on B')`);
        assert.equal(await run(`!!${guide}`), false);
        await run(`${panel}.querySelector('[aria-label="Close Flow Mode"]').click()`);
        await waitFor(webContents, `!${panel}`);
      }
      // An error from a live request remains authoritative until this
      // same account is confirmed blocked and subsequently recovers.
      for (const mode of ['recording', 'standard', 'realtime']) {
        const account = { session: 'A', standard: mode !== 'realtime' };
        await select(account);
        const button = mode === 'recording' ? `document.querySelector('[aria-label="Start ordinary recording"]')` : start;
        await run(`${fixture}.clearAudioRequests(); ${button}.click()`);
        if (mode !== 'realtime') {
          await waitFor(webContents, `${fixture}.audioOperationTypes().includes('listen')`);
          await run(`${fixture}.failQuota()`);
        }
        await waitFor(webContents, `${guide}?.textContent.includes('Studio A')`);
        const assertAlert = async () => {
          assert.match(await run(`${guide}?.textContent`), /Out of audio credits.*Studio A/);
          if (mode !== 'recording') assert.match(await run(`${panel}?.textContent`), /Out of audio credits.*Studio A/);
        };
        await assertAlert();
        await select(account);
        await assertAlert();
        await select({ ...account, exhausted: 'B' });
        await assertAlert();
        if (mode === 'realtime') await run(`${fixture}.holdClose()`);
        await select({ ...account, exhausted: 'A' });
        assert.match(await run(`${guide}?.textContent`), /Out of audio credits.*Studio A/);
        if (mode === 'realtime') await assertAlert();
        await select(account);
        assert.equal(await run(`!!${guide}`), false, mode + ' must remove the confirmed account alert');
        assert.doesNotMatch(await run(`${panel}?.textContent ?? ''`), /Studio A|Out of audio credits|Check the provider account/,
          mode + ' must not keep the expired overlay warning during cleanup');
        if (mode === 'realtime') await run(`${fixture}.releaseClose()`);
        await waitFor(webContents, `!${panel}`);
        assert.equal(await run(`!!${guide}`), false);
        assert.deepEqual(await run(`${fixture}.audioOperationTypes()`), mode === 'realtime' ? [] : ['listen']);
      }
      await run(`${fixture}.clearAudioRequests()`);
      const count = `document.body.textContent.split('Out of audio credits').length - 1`;
      const now = await run('Date.now()');
      for (const [index, trial] of ['recognition', 'speech'].entries()) {
        const account = { session: 'B', exhausted: 'B', trial, cooldownUntilMs: now + (index + 1) * 60000 };
        await select(account);
        assert.equal(await run(count), 1);
        const button = `document.querySelectorAll('.voice-trial button')[${index}]`;
        assert.equal(await run(`${button}.disabled`), false);
        await run(`${button}.click()`);
        await settled();
        assert.equal(await run(count), 1, 'blocked trial does not add a duplicate warning');
        assert.deepEqual(await run(`${fixture}.audioOperationTypes()`), []);
        await run(`void (Date.now = () => ${account.cooldownUntilMs + 1})`);
        await select(account);
        assert.equal(await run(count), 0, 'same credential and healthy preview clear the warning');
      }
      process.stdout.write(JSON.stringify({ quotaRecovery: true }) + '\n');
      return;
    }
    if (new URL(url).searchParams.has('flow-retry')) {
      const run = expression => webContents.executeJavaScript(expression).catch(error => {
        throw new Error(`Flow fixture failed at ${expression}`, { cause: error });
      });
      const fixture = 'window.__composerDraftTest';
      const panel = 'document.querySelector(\'[role="group"][aria-label="Flow Mode"]\')';
      const retry = `${panel}?.querySelector('[aria-label="Retry Flow mode"]')`;
      const choose = async (mode, ready) => {
        await run(`${fixture}.savedMode('${mode}', ${ready})`);
        await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
      };
      await run(`document.querySelector('[aria-label="Turn On Flow Mode"]').click()`);
      await waitFor(webContents, `${fixture}.audioOperationTypes().length === 1`);
      await run(`${fixture}.failSilentListen()`);
      await waitFor(webContents, `!!${retry} && document.body.textContent.includes('No speech recognized')`);
      await run(`${retry}.click(); ${retry}?.click()`);
      await waitFor(webContents, `${fixture}.audioOperationTypes().length === 2`);
      assert.equal(await run(`document.body.textContent.includes('No speech recognized')`), false);
      assert.equal(await run(`${fixture}.audioOwnerEvents().find(event => event.action === 'listen')?.agentFlow`), true);
      await run(`${fixture}.failQuota()`);
      await waitFor(webContents, `!!${retry} && ${panel}.textContent.includes('Out of audio credits')`);
      assert.equal(await run(`document.querySelector('[data-testid="audio-setup-guide"]')?.textContent.includes('Out of audio credits')`), true);
      await choose('realtime', false);
      assert.equal(await run(`!!${retry} && !${panel}.textContent.includes('Out of audio credits')`), true,
        'the stopped session keeps Retry but drops the previous account failure');
      assert.equal(await run(`!!document.querySelector('[data-testid="audio-setup-guide"]')`), false);
      await run(`${retry}.click()`);
      await waitFor(webContents, `document.body.textContent.includes('Realtime voice is unavailable')`);
      await choose('realtime', true);
      assert.deepEqual(await run(`${fixture}.realtimeCommands()`), []);
      assert.deepEqual(await run(`${fixture}.audioOperationTypes()`), ['listen', 'listen']);
      await run(`${retry}.click()`);
      await waitFor(webContents, `${fixture}.realtimeCommands().length === 1 && ${panel}?.textContent.includes('Native realtime conversation')`);
      await choose('agent', true);
      await run(`${retry}.click()`);
      await waitFor(webContents, `${fixture}.audioOperationTypes().length === 3 && ${panel}?.textContent.includes('Current Agent conversation')`);
      assert.deepEqual(await run(`${fixture}.realtimeCommands()`), ['start', 'stop']);
      await run(`${fixture}.failSilentListen()`);
      await waitFor(webContents, `!!${retry}`);
      await choose('realtime', true);
      await run(`${fixture}.holdClose(); ${retry}.click()`);
      await run(`${panel}.querySelector('[aria-label="Close Flow Mode"]').click(); ${fixture}.releaseClose()`);
      await waitFor(webContents, `!${panel}`);
      assert.deepEqual(await run(`${fixture}.realtimeCommands()`), ['start', 'stop'], 'Close during Retry revokes the pending microphone start');
      assert.deepEqual(await run(`${fixture}.audioOperationTypes()`), ['listen', 'listen', 'listen']);
      const select = async account => {
        await run(`${fixture}.setDictationAccount(${JSON.stringify(account)})`);
        await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
      };
      const guide = `document.querySelector('[data-testid="audio-setup-guide"]')`;
      // Regression coverage must exercise both independent start paths.
      for (const entry of ['Start ordinary recording', 'Turn On Flow Mode']) {
        for (const [before, after, transcript] of [
          [{ session: 'A' }, { session: 'B' }, false],
          [{ session: 'A' }, { session: 'B', exhausted: 'B' }, true],
          [{ session: 'A', pinned: 'A' }, { session: 'A', pinned: 'B' }, false],
          [{ session: 'A', pinned: 'A' }, { session: 'A', pinned: 'A', generation: 2 }, true],
        ]) {
          await select(before);
          await run(`${fixture}.clearAudioRequests(); document.querySelector('[aria-label="${entry}"]').click()`);
          await waitFor(webContents, `${fixture}.audioOperationTypes().includes('listen')`);
          await run(`${fixture}.holdDictation()`);
          await select(after);
          await waitFor(webContents, `${fixture}.audioOwnerEvents().at(-1)?.action === 'release'`);
          await run(`${fixture}.resolveDictation(${transcript})`);
          await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
          assert.equal(await run(`!!document.querySelector('[aria-label="Prompt"]').textContent`), false);
          if (after.exhausted) {
            const notice = await run(`${guide}?.textContent`);
            assert.match(notice, /Out of audio credits/);
            assert.match(notice, /Studio B/);
            assert.doesNotMatch(notice, /Studio A/);
            await run(`document.querySelector('[aria-label="${entry}"]').click()`);
            await select({ session: 'B' });
            await waitFor(webContents, `!${guide}`);
            assert.deepEqual(await run(`${fixture}.audioOperationTypes()`), ['listen'], 'recovery never starts the mic');
          } else {
            assert.equal(await run(`!!${guide}`), false);
          }
          assert.deepEqual(await run(`${fixture}.flowPrompts()`), [], 'an old transcript must not start a turn');
          assert.equal(await run(`Boolean(${panel}?.textContent.includes('Out of audio credits'))`), false);
          assert.deepEqual(await run(`${fixture}.audioOwnerEvents().map(event => event.action)`), ['retain', 'listen', 'cancel', 'release']);
        }
      }
      // An unrelated session-account switch keeps pinned A alive. A cleanup
      // rejection cannot replace its actionable quota failure.
      await select({ session: 'A', pinned: 'A' });
      await run(`${fixture}.clearAudioRequests(); document.querySelector('[aria-label="Start ordinary recording"]').click()`);
      await waitFor(webContents, `${fixture}.audioOperationTypes().includes('listen')`);
      await select({ session: 'B', pinned: 'A' });
      await run(`${fixture}.rejectRelease(); ${fixture}.failQuota()`);
      await waitFor(webContents, `${fixture}.audioOwnerEvents().at(-1)?.action === 'release' && ${guide}?.textContent.includes('Studio A')`);
      assert.equal(await run(`${guide}.textContent.includes('Out of audio credits')`), true);
      process.stdout.write(JSON.stringify({ flowRetry: true }) + '\n');
      return;
    }
    const emptyState = await webContents.executeJavaScript(`(() => {
      const prompt = document.querySelector('[aria-label="Prompt"]');
      prompt.focus();
      const send = document.querySelector('[aria-label="Send prompt"]');
      return {
        placeholderPosition: getComputedStyle(prompt, '::before').position,
        sendVisibility: getComputedStyle(send.parentElement).visibility,
        disabled: send.disabled,
        tabIndex: send.tabIndex,
        offset: window.getSelection().anchorOffset,
      };
    })()`);
    assert.deepEqual(emptyState, { placeholderPosition: 'absolute', sendVisibility: 'hidden', disabled: true, tabIndex: -1, offset: 0 });

    const focusStyle = await webContents.executeJavaScript(`(async () => {
      const prompt = document.querySelector('[aria-label="Prompt"]');
      const composer = prompt.closest('.beta-composer');
      const reference = document.createElement('span');
      reference.style.color = 'var(--composer-border)';
      composer.append(reference);
      const style = getComputedStyle(prompt);
      await Promise.all(composer.getAnimations().map(animation => animation.finished));
      const result = {
        focused: prompt.matches(':focus-visible'),
        outline: style.outlineStyle,
        background: getComputedStyle(prompt.parentElement).backgroundColor,
        border: getComputedStyle(composer).borderTopColor,
        restingBorder: getComputedStyle(reference).color,
      };
      reference.remove();
      return result;
    })()`);
    assert.equal(focusStyle.focused, true);
    assert.equal(focusStyle.outline, 'none');
    assert.notEqual(focusStyle.border, focusStyle.restingBorder);
    assert.equal(focusStyle.background, 'rgba(0, 0, 0, 0)');
    const draft = '/plan 我们项目现在';
    const insertText = (text) => webContents.debugger.sendCommand('Input.insertText', { text });
    await insertText(draft);
    await waitFor(webContents, `document.querySelector('.composer-command-prefix')?.textContent === '/plan'`);
    await webContents.debugger.sendCommand('Input.imeSetComposition', { text: 'y', selectionStart: 1, selectionEnd: 1 });
    const checkCommand = async (value) => {
      await waitFor(webContents, `document.querySelector('[aria-label="Prompt"]').textContent === ${JSON.stringify(value)}`);
      assert.deepEqual(await webContents.executeJavaScript(`(() => {
        const mirror = document.querySelector('.composer-command-mirror');
        return [mirror?.textContent, mirror && getComputedStyle(mirror.querySelector('.composer-command-slash')).visibility];
      })()`), [value, 'hidden']);
    };
    await checkCommand(draft + 'y');
    await insertText('有');
    await checkCommand(draft + '有');
    await setPrompt(webContents, '');
    await webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false });
    webContents.debugger.detach();

    assert.equal(await webContents.executeJavaScript(`Boolean(document.querySelector('.composer-toolbar button[aria-label="Attach files"]'))`), false);
    await webContents.executeJavaScript(`document.querySelector('button[aria-label="Add context"]').click()`);
    await waitFor(webContents, `Array.from(document.querySelectorAll('[role="option"]')).some(option => option.textContent.includes('Attach files'))`);
    await webContents.executeJavaScript(`document.querySelector('button[aria-label="Add context"]').click()`);

    if (new URL(url).searchParams.has('loading-caret')) {
      // Loading adopts the current draft without replacing its editing nodes.
      // Exercise actual browser typing and both caret and directional selections.
      const loadedSession = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      for (const [temporarySession, anchor, focus, rich] of [
        [null, 11, 11, false],
        ['pending-new:caret', 5, 5, false],
        ['pending-new:selection', 2, 8, false],
        ['pending-new:rich-selection', 8, 2, true],
        ['pending-space:selection', 8, 2, true],
        [loadedSession, 5, 5, false],
      ]) {
        await webContents.executeJavaScript(`(() => {
          window.__composerDraftTest.switchSession(${JSON.stringify(temporarySession)});
          window.__composerDraftTest.setSessionLoading(true);
        })()`);
        await waitFor(webContents, `document.querySelector('[aria-label="Prompt"]')?.textContent === '' && document.querySelector('[aria-label="Add context"]').disabled`);
        await webContents.executeJavaScript(`document.querySelector('[aria-label="Prompt"]').focus()`);
        await webContents.insertText('draft typed');
        const before = await webContents.executeJavaScript(`(() => {
          const prompt = document.querySelector('[aria-label="Prompt"]');
          if (${rich}) {
            prompt.innerHTML = '<span data-file-mention="src/app.ts" contenteditable="false">app.ts</span><div>draft typed</div><div>second line</div>';
            prompt.dispatchEvent(new InputEvent('input', { bubbles: true }));
          }
          const textNode = ${rich} ? prompt.querySelector('div').firstChild : prompt.firstChild;
          window.getSelection().setBaseAndExtent(textNode, ${anchor}, textNode, ${focus});
          window.__loadingDraftNode = textNode;
          return { html: prompt.innerHTML, text: prompt.textContent };
        })()`);
        await webContents.executeJavaScript(`(() => {
          window.__composerDraftTest.switchSession(${JSON.stringify(loadedSession)}, ${JSON.stringify(temporarySession)});
          window.__composerDraftTest.setSessionLoading(false);
        })()`);
        await waitFor(webContents, `document.querySelector('[aria-label="Send prompt"]')?.disabled === false`);
        const after = await webContents.executeJavaScript(`(() => {
          const prompt = document.querySelector('[aria-label="Prompt"]');
          const selection = window.getSelection();
          return { html: prompt.innerHTML, text: prompt.textContent,
            focused: document.activeElement === prompt,
            sameNode: prompt.contains(window.__loadingDraftNode) && selection.anchorNode === window.__loadingDraftNode && selection.focusNode === window.__loadingDraftNode,
            anchor: selection.anchorOffset, focus: selection.focusOffset };
        })()`);
        assert.deepEqual(after, { ...before, focused: true, sameNode: true, anchor, focus }, `selection survives loading ${temporarySession ?? 'startup'}`);
        if (anchor === focus) {
          await webContents.insertText('!');
          assert.equal(await webContents.executeJavaScript(`document.querySelector('[aria-label="Prompt"]').textContent`),
            before.text.slice(0, focus) + '!' + before.text.slice(focus), 'typing continues at the original caret');
        }
        await setPrompt(webContents, '');
      }

      // A real session switch still restores independent drafts.
      const otherSession = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      await webContents.insertText('draft for loaded session');
      await switchSession(webContents, otherSession);
      await waitFor(webContents, `document.querySelector('[aria-label="Prompt"]').textContent === ''`);
      await setPrompt(webContents, 'draft for other session');
      await switchSession(webContents, loadedSession);
      await waitFor(webContents, `document.querySelector('[aria-label="Prompt"]').textContent === 'draft for loaded session'`);
      await switchSession(webContents, otherSession);
      await waitFor(webContents, `document.querySelector('[aria-label="Prompt"]').textContent === 'draft for other session'`);
      process.stdout.write(JSON.stringify({ loadingSelection: true }) + '\n');
      return;
    }

    await waitFor(webContents, `Boolean(document.querySelector('[aria-label="Turn On Flow Mode"]'))`);
    const flowBounds = await webContents.executeJavaScript(`document.querySelector('[aria-label="Turn On Flow Mode"]').getBoundingClientRect().toJSON()`);
    assert.equal(await webContents.executeJavaScript(`getComputedStyle(document.querySelector('.composer-submit-actions')).display`), 'none');
    await webContents.insertText('Hello');
    await waitFor(webContents, `getComputedStyle(document.querySelector('.composer-send-presence')).transform === 'matrix(1, 0, 0, 1, 0, 0)'`);
    const typedState = await webContents.executeJavaScript(`(() => {
      const prompt = document.querySelector('[aria-label="Prompt"]');
      const range = document.createRange();
      range.setStart(prompt.firstChild, 0);
      range.setEnd(prompt.firstChild, 1);
      return { firstCharacterX: range.getBoundingClientRect().x - prompt.getBoundingClientRect().x,
        enabled: !document.querySelector('[aria-label="Send prompt"]').disabled };
    })()`);
    assert.equal(typedState.firstCharacterX, 12);
    assert.equal(typedState.enabled, true);
    if (process.env.LINGXI_COMPOSER_SCREENSHOT) {
      await writeFile(process.env.LINGXI_COMPOSER_SCREENSHOT + '.filled.png', (await webContents.capturePage()).toPNG());
    }
    const sendBounds = await webContents.executeJavaScript(`document.querySelector('[aria-label="Send prompt"]').getBoundingClientRect().toJSON()`);
    assert.equal(sendBounds.x, flowBounds.x, 'flow and send share the same trailing slot');
    assert.equal(await webContents.executeJavaScript(`Boolean(document.querySelector('[aria-label="Turn On Flow Mode"]'))`), false);
    await setPrompt(webContents, '');
    await waitFor(webContents, `getComputedStyle(document.querySelector('.composer-send-presence')).visibility === 'hidden'`);
    await webContents.executeJavaScript(`window.__composerDraftTest.setRunning(true)`);
    await waitFor(webContents, `getComputedStyle(document.querySelector('.composer-stop-presence')).transform === 'matrix(1, 0, 0, 1, 0, 0)'`);
    const stopBounds = await webContents.executeJavaScript(`document.querySelector('[aria-label="Stop current turn"]').getBoundingClientRect().toJSON()`);
    assert.equal(stopBounds.x, sendBounds.x);
    assert.equal(stopBounds.y, sendBounds.y);
    assert.equal(stopBounds.width, sendBounds.width);
    if (process.env.LINGXI_COMPOSER_SCREENSHOT) {
      await writeFile(process.env.LINGXI_COMPOSER_SCREENSHOT + '.stop.png', (await webContents.capturePage()).toPNG());
    }
    await setPrompt(webContents, 'pending');
    await waitFor(webContents, `getComputedStyle(document.querySelector('.composer-send-presence')).transform === 'matrix(1, 0, 0, 1, 0, 0)'`);
    const pendingBounds = await webContents.executeJavaScript(`document.querySelector('[aria-label="Send pending message"]').getBoundingClientRect().toJSON()`);
    assert.equal(pendingBounds.x, sendBounds.x);
    await waitFor(webContents, `document.querySelector('.composer-submit-actions').getBoundingClientRect().width === 40`);
    assert.equal(await webContents.executeJavaScript(`getComputedStyle(document.querySelector('.composer-stop-presence')).visibility`), 'hidden');
    assert.equal(await webContents.executeJavaScript(`document.querySelector('[aria-label="Stop current turn"]').tabIndex`), -1);
    if (process.env.LINGXI_COMPOSER_SCREENSHOT) {
      await writeFile(process.env.LINGXI_COMPOSER_SCREENSHOT + '.pending.png', (await webContents.capturePage()).toPNG());
    }
    // Reverse an in-flight transition and verify it settles at the requested state.
    await setPrompt(webContents, '');
    await setPrompt(webContents, 'quick correction');
    await setPrompt(webContents, '');
    await waitFor(webContents, `document.querySelector('.composer-submit-actions').getBoundingClientRect().width === 40`);
    await waitFor(webContents, `getComputedStyle(document.querySelector('.composer-send-presence')).visibility === 'hidden'`);
    webContents.debugger.attach('1.3');
    await webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    assert.equal(await webContents.executeJavaScript(`getComputedStyle(document.querySelector('.composer-submit-actions')).transitionDuration`), '0s');
    await webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] });
    webContents.debugger.detach();
    await setPrompt(webContents, '');
    await webContents.executeJavaScript(`window.__composerDraftTest.setRunning(false)`);

    await waitFor(webContents, `getComputedStyle(document.querySelector('.composer-send-presence')).visibility === 'hidden'`);
    await setPrompt(webContents, '   ');
    assert.equal(await webContents.executeJavaScript(`document.querySelector('[aria-label="Send prompt"]').disabled`), true);
    await setPrompt(webContents, '');

    // A background review remains stoppable after the foreground turn completes.
    const backgroundSession = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const otherSession = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const setBackgroundStatus = (status) => webContents.executeJavaScript(
      `window.__composerDraftTest.setBackgroundStatus(${JSON.stringify(backgroundSession)}, ${JSON.stringify(status)})`,
    );
    // The statuses `state.agents` can actually hold and that mean running.
    // `working` and `in_progress` were here until bf9ea9d0c narrowed
    // `runningSubagentIds` to this pair: `in_progress` has no producer at all,
    // and `working` only ever arrives on `coordinator_worker`, which normalises
    // it to `running` before storing — so this fixture, which writes the stored
    // map directly, cannot express it without asserting a shape the reducer
    // never produces. That commit rewrote the unit test and missed this one.
    for (const status of ['running', 'pending']) {
      await setBackgroundStatus(status);
      await waitFor(webContents, `document.querySelector('[aria-label="Stop background agents"]')?.disabled === false && getComputedStyle(document.querySelector('.composer-stop-presence')).transform === 'matrix(1, 0, 0, 1, 0, 0)'`);
      const stopState = await webContents.executeJavaScript(`(() => {
        const stop = document.querySelector('[aria-label="Stop background agents"]');
        const rect = stop.getBoundingClientRect();
        return { visible: getComputedStyle(stop.parentElement).visibility, width: rect.width, tabIndex: stop.tabIndex,
          hitTarget: stop.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)) };
      })()`);
      assert.deepEqual(stopState, { visible: 'visible', width: 40, tabIndex: 0, hitTarget: true });
      const cancellations = await webContents.executeJavaScript(`window.__composerDraftTest.cancelCount()`);
      await webContents.executeJavaScript(`document.querySelector('.composer-stop-presence button').click()`);
      assert.equal(await webContents.executeJavaScript(`window.__composerDraftTest.cancelCount()`), cancellations + 1);
    }
    if (process.env.LINGXI_COMPOSER_SCREENSHOT) {
      await writeFile(process.env.LINGXI_COMPOSER_SCREENSHOT + '.background-stop.png', (await webContents.capturePage()).toPNG());
    }
    await webContents.executeJavaScript(`window.__composerDraftTest.setCancelling(${JSON.stringify(backgroundSession)}, true)`);
    await waitFor(webContents, `document.querySelector('[aria-label="Stopping background agents"]')?.disabled === true`);
    const cancellingCount = await webContents.executeJavaScript(`window.__composerDraftTest.cancelCount()`);
    await webContents.executeJavaScript(`document.querySelector('.composer-stop-presence button').click()`);
    assert.equal(await webContents.executeJavaScript(`window.__composerDraftTest.cancelCount()`), cancellingCount);
    await webContents.executeJavaScript(`window.__composerDraftTest.setCancelling(${JSON.stringify(backgroundSession)}, false)`);

    // A draft sends normally while only background work is running.
    await setPrompt(webContents, 'follow-up while review runs');
    await waitFor(webContents, `document.querySelector('[aria-label="Send prompt"]')?.disabled === false && document.querySelector('.composer-submit-actions').getBoundingClientRect().width === 40`);
    assert.equal(await webContents.executeJavaScript(`Boolean(document.querySelector('[aria-label="Send pending message"]'))`), false);
    assert.equal(await webContents.executeJavaScript(`document.querySelector('[aria-label="Stop background agents"]')?.disabled`), true);
    await webContents.executeJavaScript(`document.querySelector('[aria-label="Send prompt"]').click()`);
    await waitFor(webContents, `window.__composerDraftTest.sendPending()`);
    assert.equal(await webContents.executeJavaScript(`window.__composerDraftTest.lastSentPrompt()`), 'follow-up while review runs');
    await waitFor(webContents, `document.querySelector('[aria-label="Prompt"]')?.textContent === ''`);
    await webContents.executeJavaScript(`window.__composerDraftTest.resolveSend()`);

    await webContents.executeJavaScript(`window.__composerDraftTest.setRunning(true)`);
    await setPrompt(webContents, 'pending with background review');
    await waitFor(webContents, `document.querySelector('[aria-label="Stop current turn"]')?.disabled === true && document.querySelector('[aria-label="Send pending message"]')?.disabled === false`);
    assert.equal(await webContents.executeJavaScript(`Boolean(document.querySelector('[aria-label="Stop background agents"]'))`), false);
    await setPrompt(webContents, '');
    await webContents.executeJavaScript(`window.__composerDraftTest.setRunning(false)`);
    await switchSession(webContents, otherSession);
    await waitFor(webContents, `getComputedStyle(document.querySelector('.composer-stop-presence')).visibility === 'hidden' && getComputedStyle(document.querySelector('.composer-submit-actions')).display === 'none'`);
    await switchSession(webContents, backgroundSession);
    await waitFor(webContents, `document.querySelector('[aria-label="Stop background agents"]')?.disabled === false && getComputedStyle(document.querySelector('.composer-stop-presence')).visibility === 'visible'`);
    for (const status of ['idle', 'completed', 'failed', 'killed', 'cancelled', 'unknown']) {
      await setBackgroundStatus('running');
      await waitFor(webContents, `document.querySelector('[aria-label="Stop background agents"]')?.disabled === false`);
      await setBackgroundStatus(status);
      await waitFor(webContents, `getComputedStyle(document.querySelector('.composer-stop-presence')).visibility === 'hidden' && getComputedStyle(document.querySelector('.composer-submit-actions')).display === 'none'`);
    }
    await setBackgroundStatus(undefined);

    await waitFor(webContents, `getComputedStyle(document.querySelector('.composer-stop-presence')).visibility === 'hidden' && getComputedStyle(document.querySelector('.composer-submit-actions')).display === 'none'`);
    await webContents.executeJavaScript(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
    const composerScreenshotPath = process.env.LINGXI_COMPOSER_SCREENSHOT;
    if (composerScreenshotPath) {
      const bounds = await webContents.executeJavaScript(`(() => {
        const composer = document.querySelector('[aria-label="Prompt"]')?.closest('[data-composer-surface]')
          ?? document.querySelector('[aria-label="Prompt"]')?.parentElement?.parentElement;
        const rect = composer.getBoundingClientRect();
        return { x: Math.floor(rect.x), y: Math.floor(rect.y), width: Math.ceil(rect.width), height: Math.ceil(rect.height) };
      })()`);
      const image = await webContents.capturePage(bounds);
      await writeFile(composerScreenshotPath, image.toPNG());
    }

    if (process.env.LINGXI_TEST_PRELOAD && testUserData) {
      const filePath = join(testUserData, 'notes 中文.txt');
      await writeFile(filePath, 'File attachment regression test');
      webContents.debugger.attach('1.3');
      const { root } = await webContents.debugger.sendCommand('DOM.getDocument');
      const { nodeId } = await webContents.debugger.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector: 'input[type="file"]' });
      await webContents.executeJavaScript(`document.querySelector('input[type="file"]').addEventListener('change', (event) => { window.__nativeAttachment = event.target.files[0]; }, { capture: true })`);
      await webContents.debugger.sendCommand('DOM.setFileInputFiles', { nodeId, files: [filePath] });
      await waitFor(webContents, `Boolean(document.querySelector('[data-file-mention]'))`);
      assert.equal(await webContents.executeJavaScript(`document.querySelector('[data-file-mention]').dataset.fileMention`), filePath);
      await waitFor(webContents, `getComputedStyle(document.querySelector('.composer-send-presence')).transform === 'matrix(1, 0, 0, 1, 0, 0)'`);
      if (process.env.LINGXI_COMPOSER_SCREENSHOT) {
        await writeFile(process.env.LINGXI_COMPOSER_SCREENSHOT + '.file.png', (await webContents.capturePage()).toPNG());
      }
      // Duplicate attachments are deduplicated; session switching preserves the token.
      await webContents.debugger.sendCommand('DOM.setFileInputFiles', { nodeId, files: [filePath] });
      assert.equal(await webContents.executeJavaScript(`document.querySelectorAll('[data-file-mention]').length`), 1);
      for (const eventType of ['paste', 'drop']) {
        await setPrompt(webContents, '');
        await webContents.executeJavaScript(`(() => {
          const transfer = new DataTransfer();
          transfer.items.add(window.__nativeAttachment);
          const event = ${JSON.stringify(eventType)} === 'paste'
            ? new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true })
            : new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true });
          document.querySelector('[aria-label="Prompt"]').dispatchEvent(event);
        })()`);
        await waitFor(webContents, `Boolean(document.querySelector('[data-file-mention]'))`);
        assert.equal(await webContents.executeJavaScript(`document.querySelector('[data-file-mention]').dataset.fileMention`), filePath);
      }
      await switchSession(webContents, 'ffffffff-ffff-4fff-8fff-ffffffffffff');
      await waitFor(webContents, `!document.querySelector('[data-file-mention]')`);
      await switchSession(webContents, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
      await waitFor(webContents, `Boolean(document.querySelector('[data-file-mention]'))`);
      await webContents.executeJavaScript(`document.querySelector('[aria-label="Send prompt"]').click()`);
      await waitFor(webContents, `window.__composerDraftTest.sendPending()`);
      assert.equal(await webContents.executeJavaScript(`window.__composerDraftTest.lastSentPrompt()`), '@"' + filePath + '"');
      await webContents.executeJavaScript(`window.__composerDraftTest.resolveSend()`);
      await waitFor(webContents, `!document.querySelector('[data-file-mention]')`);
      webContents.debugger.detach();
      process.stdout.write(JSON.stringify({ nativeFileAttachments: true }) + '\n');
      return;
    }

    async function exerciseComposerControls(running) {
      await setPrompt(webContents, '');
      await webContents.executeJavaScript(`window.__composerDraftTest.setRunning(${running})`);
      await webContents.executeJavaScript(`window.__composerDraftTest.clearAudioRequests()`);
      await webContents.executeJavaScript(`document.querySelector('[aria-label^="Permission mode:"]').click()`);
      await waitFor(webContents, `Boolean(document.querySelector('[aria-label="Permission modes"]'))`);
      await webContents.executeJavaScript(`document.querySelector('[aria-label="Permission modes"] [role="menuitemradio"][aria-checked="false"]').click()`);
      await waitFor(webContents, `!document.querySelector('[aria-label="Permission modes"]')`);
      await webContents.executeJavaScript(`document.querySelector('[aria-label="Start ordinary recording"]').click()`);
      await waitFor(webContents, `document.querySelector('[aria-label="Stop dictation"]')?.disabled === false`);
      if (running) {
        await waitFor(webContents, `document.querySelector('[aria-label="Stop current turn"]')?.disabled === false`);
        const stopState = await webContents.executeJavaScript(`(() => {
          const stop = document.querySelector('[aria-label="Stop current turn"]');
          const rect = stop.getBoundingClientRect();
          return { visible: getComputedStyle(stop.parentElement).visibility, width: rect.width, tabIndex: stop.tabIndex,
            hitTarget: stop.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)) };
        })()`);
        assert.deepEqual(stopState, { visible: 'visible', width: 40, tabIndex: 0, hitTarget: true });
        const cancellations = await webContents.executeJavaScript(`window.__composerDraftTest.cancelCount()`);
        await webContents.executeJavaScript(`document.querySelector('[aria-label="Stop current turn"]').click()`);
        assert.equal(await webContents.executeJavaScript(`window.__composerDraftTest.cancelCount()`), cancellations + 1);
        assert.deepEqual(await webContents.executeJavaScript(`window.__composerDraftTest.audioOperationTypes()`), ['listen']);
        assert.equal(await webContents.executeJavaScript(`document.querySelector('[aria-label="Stop dictation"]')?.disabled`), false);
      }
      const dictationStartRequests = await webContents.executeJavaScript(`window.__composerDraftTest.audioOperationTypes()`);
      const finishCount = await webContents.executeJavaScript(`window.__composerDraftTest.audioFinishCount()`);
      const audioCancelCount = await webContents.executeJavaScript(`window.__composerDraftTest.audioCancelCount()`);
      await webContents.executeJavaScript(`document.querySelector('[aria-label="Stop dictation"]').click()`);
      await waitFor(webContents, `window.__composerDraftTest.audioFinishCount() === ${finishCount + 1}`);
      assert.equal(await webContents.executeJavaScript(`window.__composerDraftTest.audioCancelCount()`), audioCancelCount);
      await waitFor(webContents, `document.querySelector('[aria-label="Prompt"]')?.textContent === 'dictated text'`);
      await waitFor(webContents, `window.__composerDraftTest.audioOwnerEvents().some(event => event.action === 'release')`);
      const audioOwnerEvents = await webContents.executeJavaScript(`window.__composerDraftTest.audioOwnerEvents()`);
      assert.deepEqual(audioOwnerEvents.map(event => event.action), ['retain', 'listen', 'finish', 'release']);
      assert.equal(audioOwnerEvents[1].agentFlow, undefined, 'ordinary dictation must not opt into automatic endpointing');
      assert.ok(audioOwnerEvents[0].sessionId && audioOwnerEvents[0].leaseId);
      assert.ok(audioOwnerEvents.every(event => event.sessionId === audioOwnerEvents[0].sessionId && event.leaseId === audioOwnerEvents[0].leaseId));
      const dictatedText = await webContents.executeJavaScript(`document.querySelector('[aria-label="Prompt"]')?.textContent`);

      await webContents.executeJavaScript(`window.__composerDraftTest.clearAudioRequests()`);
      await setPrompt(webContents, '');
      await webContents.executeJavaScript(`window.__composerDraftTest.setRunning(false)`);
      await waitFor(webContents, `Boolean(document.querySelector('[aria-label="Turn On Flow Mode"]'))`);
      await webContents.executeJavaScript(`window.__composerDraftTest.clearAudioRequests()`);
      await webContents.executeJavaScript(`document.querySelector('[aria-label="Turn On Flow Mode"]').click()`);
      await waitFor(webContents, `Boolean(document.querySelector('[role="group"][aria-label="Flow Mode"]'))`);
      await waitFor(webContents, `window.__composerDraftTest.audioOperationTypes().includes('listen')`);
      const flowStartRequests = await webContents.executeJavaScript(`window.__composerDraftTest.audioOperationTypes()`);
      assert.equal(await webContents.executeJavaScript(`window.__composerDraftTest.audioOwnerEvents().find(event => event.action === 'listen')?.agentFlow`), true);
      const audioInteraction = { dictationStartRequests, dictatedText, flowStartRequests };
      await webContents.executeJavaScript(`document.querySelector('[aria-label="Close Flow Mode"]').click()`);
      await waitFor(webContents, `!document.querySelector('[role="group"][aria-label="Flow Mode"]')`);

      await webContents.executeJavaScript(`document.querySelector('button[aria-label^="Model:"]').click()`);
      await waitFor(webContents, `Boolean(document.querySelector('[aria-label="Model settings"]'))`);
      const modelSettings = await webContents.executeJavaScript(`({
        resetToDefaultVisible: document.querySelector('[aria-label="Model settings"]')?.textContent?.includes('Reset to default') ?? false,
      })`);
      await webContents.executeJavaScript(`document.querySelector('[aria-label="Model settings"] button').click()`);
      await waitFor(webContents, `document.querySelector('[aria-label="Search models"]') === document.activeElement`);
      const initialPicker = await webContents.executeJavaScript(`(() => ({
        sections: [...document.querySelectorAll('[aria-label="Available models"] div')]
          .map((element) => element.textContent?.trim())
          .filter((text) => text === 'Paid' || text === 'Free'),
        models: [...document.querySelectorAll('[aria-label="Available models"] [role="menuitemradio"]')]
          .map((element) => element.textContent?.trim()),
      }))()`);

      const screenshotPath = process.env.LINGXI_MODEL_PICKER_SCREENSHOT;
      if (screenshotPath) {
        const bounds = await webContents.executeJavaScript(`(() => {
          const rect = document.querySelector('[aria-label="Available models"]').getBoundingClientRect();
          return { x: Math.floor(rect.x), y: Math.floor(rect.y), width: Math.ceil(rect.width), height: Math.ceil(rect.height) };
        })()`);
        const image = await webContents.capturePage(bounds);
        await writeFile(screenshotPath, image.toPNG());
      }

      await webContents.executeJavaScript(`(() => {
        const input = document.querySelector('[aria-label="Search models"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(input, 'flash fin');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await waitFor(webContents, `document.querySelectorAll('[aria-label="Available models"] [role="menuitemradio"]').length === 1`);
      const filteredPicker = await webContents.executeJavaScript(`({
        focused: document.activeElement?.getAttribute('aria-label'),
        models: [...document.querySelectorAll('[aria-label="Available models"] [role="menuitemradio"]')]
          .map((element) => element.textContent?.trim()),
        clearVisible: Boolean(document.querySelector('[aria-label="Clear model search"]')),
      })`);
      await webContents.executeJavaScript(`document.querySelector('[aria-label="Clear model search"]').click()`);
      await waitFor(webContents, `document.querySelectorAll('[aria-label="Available models"] [role="menuitemradio"]').length === 4`);
      await webContents.executeJavaScript(`document.querySelector('button[aria-label^="Model:"]').click()`);

      return { audioInteraction, modelSettings, initialPicker, filteredPicker };
    }
    const idleControls = await exerciseComposerControls(false);
    const runningControls = await exerciseComposerControls(true);
    assert.deepEqual(runningControls, idleControls, 'running retains all idle audio and model picker behavior');
    const { audioInteraction, modelSettings, initialPicker, filteredPicker } = idleControls;
    await webContents.executeJavaScript(`window.__composerDraftTest.setRunning(false)`);

    const sessionA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const sessionB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    await setPrompt(webContents, 'draft for A');
    await switchSession(webContents, sessionB);
    await waitFor(webContents, `document.querySelector('[aria-label="Prompt"]')?.textContent === ''`);
    await setPrompt(webContents, 'draft for B');
    await switchSession(webContents, sessionA);
    await waitFor(webContents, `document.querySelector('[aria-label="Prompt"]')?.textContent === 'draft for A'`);
    const restoredA = await webContents.executeJavaScript(`document.querySelector('[aria-label="Prompt"]')?.textContent`);
    await switchSession(webContents, sessionB);
    await waitFor(webContents, `document.querySelector('[aria-label="Prompt"]')?.textContent === 'draft for B'`);
    const restoredB = await webContents.executeJavaScript(`document.querySelector('[aria-label="Prompt"]')?.textContent`);

    await setPrompt(webContents, 'sending from B');
    await waitFor(webContents, `document.querySelector('[aria-label="Send prompt"]')?.disabled === false`);
    await webContents.executeJavaScript(`document.querySelector('[aria-label="Send prompt"]').click()`);
    await waitFor(webContents, `window.__composerDraftTest.sendPending()`);
    const sessionC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    await switchSession(webContents, sessionC);
    await waitFor(webContents, `document.querySelector('[aria-label="Prompt"]')?.textContent === ''`);
    await setPrompt(webContents, 'draft that must survive');
    await webContents.executeJavaScript(`window.__composerDraftTest.resolveSend()`);
    await delay(50);
    const survivingDraft = await webContents.executeJavaScript(`document.querySelector('[aria-label="Prompt"]')?.textContent`);

    const sessionD = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    await attachRichDraft(webContents);
    await switchSession(webContents, sessionD);
    await waitFor(webContents, `document.querySelector('[aria-label="Prompt"]')?.textContent === ''`);
    await switchSession(webContents, sessionC);
    await waitFor(webContents, `Boolean(document.querySelector('[data-file-mention="src/app.ts"]')) && document.querySelector('${tinyImage} img')?.naturalWidth === 1`);
    const richDraft = await webContents.executeJavaScript(`({
      text: document.querySelector('[aria-label="Prompt"]')?.textContent,
      mention: document.querySelector('[data-file-mention="src/app.ts"]')?.getAttribute('data-file-mention'),
      image: document.querySelector('${tinyImage}')?.title,
    })`);

    const sessionE = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    await switchSession(webContents, sessionE);
    await waitFor(webContents, `document.querySelector('[aria-label="Prompt"]')?.textContent === ''`);
    await webContents.executeJavaScript(`window.__composerDraftTest.setRunning(true)`);
    await waitFor(webContents, `document.querySelector('[aria-label="Prompt"]')?.isContentEditable === true`);
    await setPrompt(webContents, 'pending follow-up');
    await waitFor(webContents, `document.querySelector('[aria-label="Send pending message"]')?.disabled === false`);
    const runningInteraction = await webContents.executeJavaScript(`({
      editable: document.querySelector('[aria-label="Prompt"]')?.isContentEditable,
      addContextEnabled: document.querySelector('[aria-label="Add context"]')?.disabled === false,
      goalEnabled: document.querySelector('[aria-label="Toggle goal mode"]')?.disabled === false,
      stopEnabled: document.querySelector('[aria-label="Stop current turn"]')?.disabled === false,
    })`);
    await webContents.executeJavaScript(`document.querySelector('[aria-label="Send pending message"]').click()`);
    await waitFor(webContents, `window.__composerDraftTest.sendPending()`);
    const sentPending = await webContents.executeJavaScript(`window.__composerDraftTest.lastSentPrompt()`);
    await waitFor(webContents, `document.querySelector('[aria-label="Prompt"]')?.textContent === ''`);
    await webContents.executeJavaScript(`window.__composerDraftTest.resolveSend()`);

    // Side questions use the slash path while the main turn stays running.
    const cancellationsBeforeBtw = await webContents.executeJavaScript(`window.__composerDraftTest.cancelCount()`);
    const commandsBeforeBtw = await webContents.executeJavaScript(`window.__composerDraftTest.slashCommands()`);
    const btwCommand = '/btw Which tasks remain unfinished?';
    await setPrompt(webContents, btwCommand);
    await waitFor(webContents, `document.querySelector('[aria-label="Send pending message"]')?.disabled === false`);
    if (process.env.LINGXI_BTW_COMPOSER_SCREENSHOT) {
      await writeFile(process.env.LINGXI_BTW_COMPOSER_SCREENSHOT, (await webContents.capturePage()).toPNG());
    }
    await webContents.executeJavaScript(`document.querySelector('[aria-label="Send pending message"]').click()`);
    await waitFor(webContents, `window.__composerDraftTest.slashCommands().length === ${commandsBeforeBtw.length + 1}`);
    assert.deepEqual(await webContents.executeJavaScript(`window.__composerDraftTest.slashCommands()`), [...commandsBeforeBtw, btwCommand]);
    await waitFor(webContents, `document.querySelector('[aria-label="Prompt"]')?.textContent === '' && document.querySelector('[aria-label="Stop current turn"]')?.disabled === false`);
    assert.equal(await webContents.executeJavaScript(`window.__composerDraftTest.cancelCount()`), cancellationsBeforeBtw);
    assert.equal(await webContents.executeJavaScript(`window.__composerDraftTest.sendPending()`), false);
    assert.equal(await webContents.executeJavaScript(`window.__composerDraftTest.lastSentPrompt()`), sentPending);
    assert.equal(await webContents.executeJavaScript(`document.body.textContent.includes('Wait for the current task to finish before running a / command.')`), false);

    await setPrompt(webContents, '/status');
    await waitFor(webContents, `document.querySelector('[aria-label="Send pending message"]')?.disabled === false`);
    await webContents.executeJavaScript(`document.querySelector('[aria-label="Send pending message"]').click()`);
    await waitFor(webContents, `document.body.textContent.includes('Wait for the current task to finish before running a / command.')`);
    assert.deepEqual(await webContents.executeJavaScript(`window.__composerDraftTest.slashCommands()`), [...commandsBeforeBtw, btwCommand]);
    assert.equal(await webContents.executeJavaScript(`document.querySelector('[aria-label="Prompt"]')?.textContent`), '/status');
    assert.equal(await webContents.executeJavaScript(`window.__composerDraftTest.cancelCount()`), cancellationsBeforeBtw);
    assert.equal(await webContents.executeJavaScript(`window.__composerDraftTest.sendPending()`), false);

    process.stdout.write(`${JSON.stringify({ audioInteraction, modelSettings, initialPicker, filteredPicker, restoredA, restoredB, survivingDraft, richDraft, runningInteraction, sentPending })}\n`);
  } finally {
    if (!window.isDestroyed()) window.destroy();
    if (app.isReady()) await app.quit();
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  app.exit(1);
});
