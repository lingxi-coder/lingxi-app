import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { app, BrowserWindow } from 'electron';
import { waitForFixture } from './electron-test-environment.mjs';
import { runSettingsFixture as runFixture } from './settings-screen-process.mjs';

app.setPath('userData', process.env.LINGXI_TEST_USER_DATA);
app.commandLine.appendSwitch('disable-gpu');
async function runTests() {
  await app.whenReady();
  const window = new BrowserWindow({ show: false, width: 1440, height: 940, webPreferences: { sandbox: true, backgroundThrottling: false } });
  const web = window.webContents;
  const run = script => web.executeJavaScript(script).catch(error => {
    throw new Error(`Renderer script failed: ${script}`, { cause: error });
  });
  const main = '.beta-composer:not(.side-chat-composer) .beta-rich-prompt';
  const side = '.side-chat-panel .beta-rich-prompt';
  const value = (selector = main) => run(`document.querySelector('${selector}').textContent`);
  const wait = async condition => {
    for (let i = 0; i < 300; i++) {
      if (await run(`Boolean(${condition})`)) return;
      await delay(25);
    }
    throw new Error(`Timed out waiting for ${condition}\n${await run('document.body.innerText')}`);
  };
  const load = async () => {
    await window.loadURL(process.argv.find(arg => arg.startsWith('http://')));
    // The first turn is emitted only after the React bridge subscribes.
    await waitForFixture(web, "Boolean(document.querySelector('#root > *'))", 20_000);
    await wait("document.body.innerText.includes('The main task is running')");
  };
  const draft = async (text, selector = main) => {
    await run(`(() => {
      const editor = document.querySelector('${selector}');
      editor.focus();
      editor.textContent = ${JSON.stringify(text)};
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
    })()`);
    await delay(40);
  };
  const key = async (keyCode, modifiers = []) => {
    web.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    web.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
    await delay(50);
  };
  const send = async (text, selector = main) => {
    await draft(text, selector);
    await key('Enter');
    await wait(`document.querySelector('${selector}').textContent === ''`);
  };
  const focusEmpty = async () => {
    assert.equal(await value(), '');
    await run(`(() => {
      const editor = document.querySelector('${main}');
      editor.focus();
      getSelection().collapse(editor, 0);
    })()`);
  };
  const end = "sideFixture.emit({type:'turn_ended',outcome:{type:'cancelled'},cost:{formatted:''}})";
  const failed = 'document.querySelector(\'[data-delivery="failed"]\')';
  const pending = 'document.querySelector(\'[data-delivery="pending"]\')';
  const busy = 'document.querySelector(\'[aria-label="Send pending message"]\')';

  if (process.env.LINGXI_TEST_PENDING_SCENARIO === 'flow') {
    const flow = 'document.querySelector(\'[aria-label="Turn On Flow Mode"]\')';
    const loadFlow = async (delayRetain = false, single = false) => {
      await window.loadURL(process.argv.find(arg => arg.startsWith('http://')) + '?offline-flow' + (single ? '&single' : ''));
      await wait("document.body.innerText.includes('The main task is running')");
      await run(end);
      await wait(flow + ' && !' + flow + '.disabled');
      await run('sideFixture.mic.delayRetain = ' + delayRetain + ';' + flow + '.click()');
      await wait(delayRetain ? 'sideFixture.mic.retained' : 'sideFixture.mic.listens === 1');
    };
    await loadFlow(true);
    await run('sideFixture.mic.switchChat()');
    await wait("!document.body.innerText.includes('The main task is running')");
    await run('sideFixture.mic.retained()');
    await wait('sideFixture.mic.releases === 1');
    assert.equal(await run('sideFixture.mic.listens'), 0);

    await loadFlow(false, true);
    await wait('sideFixture.parentQueue.size === 1');
    await run("sideFixture.emit({type:'turn_started',turn_id:[...sideFixture.parentQueue.keys()][0]})");
    await run('sideFixture.mic.switchChat()');
    await wait('sideFixture.mic.releases === 1');
    assert.equal(await run('sideFixture.mic.agentCancels'), 0, 'leaving a chat must not cancel its task');

    await loadFlow();
    await run('sideFixture.mic.switchChat()');
    await wait('sideFixture.mic.releases === 1');
    assert.equal(await run('sideFixture.state.parentPrompts.length'), 0, 'stale aggregate cannot post to another chat');

    await loadFlow();
    await run("sideFixture.mic.say('第一句', 0, true)");
    await wait('sideFixture.parentQueue.size === 1');
    await run("sideFixture.emit({type:'turn_started',turn_id:[...sideFixture.parentQueue.keys()][0]}); sideFixture.emit({type:'text_delta',text:'答复。'}); sideFixture.emit({type:'turn_ended',outcome:{type:'end_turn'},cost:{formatted:''}})");
    await wait('sideFixture.mic.speaks === 1');
    await run('sideFixture.mic.switchChat()');
    await wait('sideFixture.mic.releases === 1');
    await delay(550);
    assert.equal(await run('sideFixture.mic.listens'), 1, 'old chat must not reopen the microphone after playback');
    assert.equal(await run('sideFixture.mic.agentCancels'), 0);

    await loadFlow();
    await run("sideFixture.mic.say('第一句', 0, true)");
    await wait('sideFixture.parentQueue.size === 1');
    await run("sideFixture.emit({ type: 'turn_started', turn_id: [...sideFixture.parentQueue.keys()][0] })");
    await run("sideFixture.emit({ type: 'text_delta', text: 'Agent is still replying' })");
    await wait("document.body.innerText.includes('Agent is still replying')");
    await run("sideFixture.mic.say('第二', 1, false); sideFixture.mic.say('第二句', 1, true); sideFixture.mic.say('第二句', 1, true)");
    await wait(pending);
    assert.deepEqual(await run('sideFixture.state.parentPrompts'), ['第一句', '第二句']);
    assert.equal(await run('sideFixture.mic.listens'), 1);
    await run('sideFixture.incorporate([...sideFixture.parentQueue.keys()][0])');
    await wait('!' + pending);
    // The composer hides the mode toggle during a turn. Close via the host overlay.
    await wait("sideFixture.mic.overlay?.closeLabel === 'Close Flow Mode'");
    await run("sideFixture.mic.press('close')");
    await wait('sideFixture.mic.overlay === null && sideFixture.mic.releases === 1');
    await run("sideFixture.mic.say('停止后', 2, true)");
    assert.equal(await run('sideFixture.state.parentPrompts.length'), 2);
    window.destroy();
    return { passed: 'flow' };
  }

  assert.equal(process.env.LINGXI_TEST_PENDING_SCENARIO, 'queue');
  await load();
  await send('merged into this turn');
  await wait(pending);
  await run('sideFixture.incorporate([...sideFixture.parentQueue.keys()][0])');
  await wait('!' + pending);
  assert.ok(await run("document.body.innerText.includes('merged into this turn')"));
  assert.ok(await run(busy));
  await focusEmpty();
  await key('Up');
  assert.equal(await run('sideFixture.parentQueue.size'), 0);

  await load();
  await send('withdrawn text');
  await wait(pending);
  await run(`(() => {
    const withdraw = window.lingxi.withdrawPendingPrompt;
    window.lingxi.withdrawPendingPrompt = (...args) => new Promise(resolve => {
      window.confirmWithdrawal = () => resolve(withdraw(...args));
    });
  })()`);
  await key('Up', ['shift']);
  assert.equal(await run('typeof window.confirmWithdrawal'), 'undefined');
  await focusEmpty();
  await key('Up');
  await wait('!!window.confirmWithdrawal');
  await draft('new draft');
  await run('window.confirmWithdrawal()');
  await wait(`${failed}?.innerText.includes('withdrawn text') && !${pending}`);
  assert.equal(await value(), 'new draft');
  await key('Enter');
  await wait('sideFixture.parentQueue.size === 1');
  assert.deepEqual(await run('[...sideFixture.parentQueue.values()]'), ['new draft']);

  await load();
  await send('lost follow-up');
  await wait(pending);
  await run(`sideFixture.disconnect(); ${end}; sideFixture.refresh(false); sideFixture.reconnect()`);
  await wait(`${failed}?.innerText.includes('lost follow-up') && !${pending}`);
  await run(`window.withdrawals = 0;
    window.lingxi.withdrawPendingPrompt = async () => { window.withdrawals++; return null; }; void 0`);
  await focusEmpty();
  await key('Up');
  assert.equal(await value(), 'lost follow-up');
  await key('Down');
  assert.equal(await value(), '');
  await send('after reconnect');
  await run("sideFixture.emit({type:'turn_started', turn_id:[...sideFixture.parentQueue.keys()][0]})");
  await focusEmpty();
  await key('Up');
  assert.equal(await value(), 'after reconnect');
  await key('Up');
  assert.equal(await value(), 'lost follow-up');
  assert.equal(await run('window.withdrawals'), 0);

  for (const command of ['/compact', '/local']) {
    await load();
    await run(`${end}; sideFixture.refresh(false)`);
    await wait(`!${busy}`);
    await run(`(() => {
      const original = window.lingxi.command;
      window.lingxi.command = (session, command) => {
        if (['run_slash_command', 'force_compact'].includes(command.type)) window.issued = command;
        return original(session, command);
      };
    })()`);
    await send(command);
    await wait('!!window.issued');
    if (command === '/compact') {
      await run(`sideFixture.emit({type:'compaction_status', phase:'preparing'});
        window.lingxi.sendPrompt = (_session, text, _images, id) => {
          sideFixture.parentQueue.set(id, text);
          return new Promise(resolve => { window.finish = () => resolve('withdrawn'); });
        }; void 0`);
    }
    await send('queued during command');
    await wait(pending);
    if (command === '/compact') await run('sideFixture.refresh(true)');
    await focusEmpty();
    await key('Up');
    await wait(`!${pending}`);
    assert.equal(await value(), 'queued during command');
    if (command === '/compact') {
      await run(`window.finish(); sideFixture.emit({type:'compaction_status',phase:'complete'});
        sideFixture.emit({type:'compaction_completed',messages_before:8,messages_after:2,summary:'summary'})`);
    } else {
      await run("sideFixture.emit({type:'slash_command_result',turn_id:window.issued.turn_id,display:'local result',is_error:false})");
    }
    await wait(`!${busy}`);
    await draft('');
    assert.equal(await run('!!document.querySelector(\'[aria-label="Stop current turn"]:enabled\')'), false);
  }

  await load();
  await send('/side question');
  await wait("document.querySelector('.side-chat-panel')?.innerText.includes('A Side Chat keeps')");
  await run('sideFixture.state.holdNextTurn=true');
  await send('running', side);
  await wait('!!document.querySelector(\'[aria-label="Stop Side Chat"]:enabled\')');
  await send('waiting', side);
  await wait(pending);
  await draft('x', side);
  await key('Backspace');
  assert.equal(await value(side), '');
  await key('Up');
  await wait(`!${pending}`);
  assert.equal(await value(side), 'waiting');
  assert.equal(await value(), '');
  window.destroy();
  return { passed: 'queue' };
}

void runFixture(app, runTests);
