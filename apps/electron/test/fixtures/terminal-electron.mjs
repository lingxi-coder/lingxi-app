import { runSettingsFixture } from './settings-screen-process.mjs';
import { app, BrowserWindow } from 'electron';
import { configureFixtureWindow } from './electron-test-environment.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
const url = process.argv.find(arg => arg.startsWith('http://'));
app.setPath('userData', process.env.LINGXI_TEST_USER_DATA);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const trace = message => { if (process.env.LINGXI_TERMINAL_TEST_TRACE === '1') process.stderr.write(`[terminal fixture] ${message}\n`); };
async function main() {
  await app.whenReady();
  const window = new BrowserWindow({ show: false, width: 1200, height: 820, webPreferences: { sandbox: true, backgroundThrottling: false } });
  try {
    await window.loadURL(url);
    await configureFixtureWindow(window);
    const run = script => window.webContents.executeJavaScript(script);
    const wait = async expr => { trace(`waiting: ${expr}`); for (let n = 0; n < 300; n++) { if (await run(expr)) { trace(`ready: ${expr}`); return; } await delay(20); } throw new Error(`Timeout: ${expr}\n${await run('document.body.innerText')}\n${JSON.stringify(await run('window.terminalFixture?.state()'))}`); };
    const click = selector => run(`document.querySelector(${JSON.stringify(selector)}).click()`);
    const state = () => run('window.terminalFixture.state()');
    // A tab is selected before xterm has applied its initial snapshot and focus.
    // Verify the new terminal owns focus before handing it back to the composer.
    const waitForNewTerminal = () => wait(`(() => {
      const { selected, acks } = window.terminalFixture.state();
      return selected && acks.some(ack => ack.id === selected && ack.sequence === 0) &&
        document.getElementById('terminal-' + selected)?.contains(document.activeElement);
    })()`);
    await wait('Boolean(window.terminalFixture)');
    await click('#toggle');
    await wait('document.querySelector(".xterm-helper-textarea") && window.terminalFixture.state().acks.length > 0');
    const first = (await state()).selected;
    await run(`window.terminalFixture.output('${first}', '\\r\\n\\x1b[32m中文 shell ready\\x1b[0m\\r\\n')`);
    await wait('window.terminalFixture.state().acks.some(item => item.sequence === 1)');
    const result = { outputAcknowledged: true };
    const ackCount = (await state()).acks.length;
    await run(`window.terminalFixture.duplicate('${first}')`); await delay(70);
    result.duplicateIgnored = (await state()).acks.length === ackCount + 1;
    await run(`window.terminalFixture.output('${first}', 'reset shell % ', true)`);
    await wait('window.terminalFixture.state().acks.some(item => item.sequence === 2)'); result.resetAcknowledged = true;
    await run('document.querySelector(".xterm-helper-textarea").focus()');
    window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'A' }); window.webContents.sendInputEvent({ type: 'char', keyCode: 'a' }); window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'A' });
    await wait("window.terminalFixture.state().inputs.some(item => item.data === 'a')");
    await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
    result.inputWorks = true;
    await run(`(() => { const textarea = document.querySelector('.xterm-helper-textarea'); textarea.value = ''; textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); textarea.value = '你好'; textarea.dispatchEvent(new CompositionEvent('compositionupdate', { data: '你好', bubbles: true })); textarea.dispatchEvent(new CompositionEvent('compositionend', { data: '你好', bubbles: true })); })()`);
    await wait("window.terminalFixture.state().inputs.map(item => item.data).join('').includes('你好')");
    window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'C', modifiers: ['control'] });
    window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'C', modifiers: ['control'] });
    window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' });
    window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' });
    await wait(`window.terminalFixture.state().inputs.map(item => item.data).join('').includes('你好') && window.terminalFixture.state().inputs.some(item => item.data === '\u0003') && window.terminalFixture.state().inputs.some(item => item.data === '\t')`);
    result.nativeKeysWork = true;
    await click('[aria-label="Hide terminal panel"]');
    await run(`window.terminalFixture.output('${first}', '\\r\\nhidden output\\r\\n')`);
    await wait('window.terminalFixture.state().acks.some(item => item.sequence === 3)');
    result.hiddenShellRetained = (await state()).count === 1 && await run('document.querySelector("#desktop-terminal").inert');
    await run('window.dispatchEvent(new KeyboardEvent("keydown", {ctrlKey:true, code:"Backquote", bubbles:true, cancelable:true}))');
    await wait('!document.querySelector("#desktop-terminal").inert'); result.shortcutWorks = true;
    await click('[aria-label="New terminal"]'); await wait(`window.terminalFixture.state().count === 2 && window.terminalFixture.state().selected && window.terminalFixture.state().selected !== '${first}'`);
    const second = (await state()).selected;
    await waitForNewTerminal();
    await run('document.querySelector("#composer").focus(); window.terminalFixture.session("session-b")');
    await wait('window.terminalFixture.state().session === "session-b" && !window.terminalFixture.state().selected');
    result.switchFocusPreserved = await run('document.activeElement.id === "composer"');
    await click('#toggle'); await wait('window.terminalFixture.state().count === 3 && window.terminalFixture.state().selected');
    await waitForNewTerminal();
    await run('document.querySelector("#composer").focus(); window.terminalFixture.session("session-a")');
    await wait(`window.terminalFixture.state().session === 'session-a' && window.terminalFixture.state().open && window.terminalFixture.state().selected === ${JSON.stringify(second)}`);
    result.restoredSelection = (await state()).selected === second && (await state()).open && await run('document.activeElement.id === "composer"');
    await run('document.querySelector(".terminal-resizer").dispatchEvent(new KeyboardEvent("keydown", { key:"ArrowUp", bubbles:true, cancelable:true }))');
    await delay(100); result.heightPersisted = await run('localStorage.getItem("lingxi.terminal.height.v1") === "264"');
    result.resizeWorks = (await state()).sizes.length > 0;
    await delay(280);
    const handle = await run(`(() => { const r = document.querySelector('.terminal-resizer').getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.floor(r.bottom - 1) }; })()`);
    const pointer = (type, y, buttons) => window.webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
      type, x: handle.x, y, button: 'left', buttons, clickCount: 1,
    });
    await pointer('mousePressed', handle.y, 1);
    await wait("document.querySelector('#desktop-terminal').dataset.resizing === 'true'");
    await pointer('mouseMoved', handle.y - 40, 1);
    await wait("Math.abs(document.querySelector('#desktop-terminal').getBoundingClientRect().height - 304) < 1");
    result.dragMetrics = await run(`(() => { const panel = document.querySelector('#desktop-terminal'); const r = document.querySelector('.terminal-resizer').getBoundingClientRect(); return { resizing: panel.dataset.resizing, transition: getComputedStyle(panel).transitionDuration, height: panel.getBoundingClientRect().height, expectedHeight: panel.style.height, handle: {top:r.top, bottom:r.bottom}, active: document.activeElement?.className }; })()`);
    result.directResize = await run(`(() => { const panel = document.querySelector('#desktop-terminal'); return panel.dataset.resizing === 'true' && getComputedStyle(panel).transitionDuration === '0s' && Math.abs(panel.getBoundingClientRect().height - 304) < 1; })()`);
    await pointer('mouseReleased', handle.y - 40, 0);
    await wait("!document.querySelector('#desktop-terminal').hasAttribute('data-resizing')");
    result.resizeReleased = await run(`!document.querySelector('#desktop-terminal').hasAttribute('data-resizing')`);
    const screenshots = process.env.LINGXI_TERMINAL_SCREENSHOTS || '/tmp/lingxi-terminal-ui'; mkdirSync(screenshots, { recursive: true });
    await run(`window.terminalFixture.output('${second}', '\\r\\n\\x1b[32m✓ Terminal ready\\x1b[0m\\r\\n中文输入 · ANSI colors · session isolation\\r\\n(base) user@MacBook LingXi-Next % ')`); await delay(150);
    writeFileSync(`${screenshots}/light.png`, (await window.webContents.capturePage()).toPNG());
    await run('window.terminalFixture.theme(true)'); await delay(100); writeFileSync(`${screenshots}/dark.png`, (await window.webContents.capturePage()).toPNG());
    await run(`window.terminalFixture.exit('${second}')`); await wait('document.body.innerText.includes("Shell exited (7)")');
    await run('window.terminalFixture.failClose(true)');
    await click('.terminal-exit-status button'); await delay(50);
    result.failedClosePreservesShell = (await state()).count === 3 && (await state()).selected === second;
    await run('window.terminalFixture.failClose(false)');
    await click('.terminal-exit-status button'); await wait(`window.terminalFixture.state().selected !== '${second}' && window.terminalFixture.state().closed.includes('${second}')`);
    result.restartWorks = (await state()).count === 3;
    await click('.terminal-tab .terminal-icon-button'); await wait('window.terminalFixture.state().count === 2'); result.closedOneOnly = true;
    const remaining = (await state()).selected;
    await run(`window.terminalFixture.migrate('${remaining}', 'session-migrated'); document.querySelector('#composer').focus(); window.terminalFixture.session('session-migrated')`);
    await delay(80);
    result.migrationPreservesShell = (await state()).selected === remaining && (await state()).open && await run('document.activeElement.id === "composer"');
    trace(`result: ${JSON.stringify(result)}`);
    return result;
  } finally { trace('destroying window'); window.destroy(); }
}
void runSettingsFixture(app, main);
