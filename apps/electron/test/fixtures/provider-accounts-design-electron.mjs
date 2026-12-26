import { app, BrowserWindow } from 'electron';
import { configureFixtureWindow, settleFixtureAnimations, waitForFixture } from './electron-test-environment.mjs';
import { dragAccount, waitForAccountDrop } from './provider-account-drag.mjs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
app.setPath('userData', process.env.LINGXI_TEST_USER_DATA);
app.commandLine.appendSwitch('disable-gpu');
async function main() {
  await app.whenReady();
  const window = new BrowserWindow({ show: false, useContentSize: true, width: 1024, height: 900, webPreferences: { sandbox: true, backgroundThrottling: false } });
  try {
    window.webContents.on('console-message', event => { if (event.level === 'error') process.stderr.write(`renderer: ${event.message}\n`); });
    await window.loadURL(process.argv.find(value => value.startsWith('http://')));
    await configureFixtureWindow(window, { nativeInput: true });
    const js = source => window.webContents.executeJavaScript(source);
    const deadline = Date.now() + 10000;
    while (!await js('window.accountDesign?.ready()')) { if (Date.now() > deadline) throw new Error('Fixture not ready'); await new Promise(resolve => setTimeout(resolve, 20)); }
    await js('window.accountDesign.fiveAccounts(true)');
    if (process.env.LINGXI_DESIGN_SCREENSHOTS) {
      const { writeFile } = await import('node:fs/promises');
      const directory = process.env.LINGXI_DESIGN_SCREENSHOTS; await mkdir(directory, { recursive: true });
      const capture = async name => { await new Promise(resolve => setTimeout(resolve, 100)); await writeFile(join(directory, `${name}.png`), (await window.webContents.capturePage()).toPNG()); };
      await capture('accounts-light'); await js('window.accountDesign.show(true)'); await capture('accounts-dark');
      window.setContentSize(660, 900); await capture('accounts-narrow'); window.setContentSize(1024, 900);
      await js('window.accountDesign.show(false)'); await js('window.accountDesign.open()'); await capture('add-account');
      await js("document.querySelector('.pa-account-dialog[open] form footer button[type=button]').click()");
      await js("window.accountDesign.setLanguagePreference('en')");
      await js('window.accountDesign.show(false)'); await js('window.accountDesign.open()'); await capture('add-account-en');
      await js('window.accountDesign.show(true)'); await capture('add-account-dark');
      await js("document.querySelector('.pa-segment button:last-child').click()"); await capture('add-key-dark');
      await js("document.querySelector('.pa-account-dialog[open] form footer button[type=button]').click()");
      await js("window.accountDesign.setLanguagePreference('zh-Hans')");
      await js('window.accountDesign.show(false, true)'); await capture('providers');
      await js('window.accountDesign.show(true, true)');
      window.setContentSize(545, 900); await capture('providers-narrow-dark'); window.setContentSize(1024, 900);
      await js('window.accountDesign.show(false)');
    }
    await js('window.accountDesign.fiveAccounts(false)');
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    const dragWhileSaving = async (from, to, selector) => {
      await dragAccount(window.webContents, from, to, selector);
      await waitForFixture(window.webContents, 'window.accountDesign.reorderPending() && document.querySelector("button.pa-rank").disabled');
    };
    const first = () => js("document.querySelector('.pa-name').value");
    await js('window.accountDesign.running(true)');
    await js('window.accountDesign.holdRefresh()');
    const reads = await js('window.accountDesign.identityReads()');
    await dragWhileSaving(0, 1, '.pa-account-icon');
    if (await first() !== '备用 API') throw new Error('Old priority shown while saving');
    await js('window.accountDesign.finishReorder()');
    await waitForFixture(window.webContents, '!document.querySelector("button.pa-rank").disabled');
    await js('window.accountDesign.releaseRefresh()');
    await delay(80);
    if (await first() !== '备用 API') throw new Error('Dragging down did not update priority');
    await dragWhileSaving(1, 0, '.pa-meta');
    await js('window.accountDesign.finishReorder()');
    await js('window.accountDesign.running(false)');
    if (await first() !== '日常使用') throw new Error('Dragging up did not restore priority');
    await settleFixtureAnimations(window.webContents, '.pa-list');
    await js("document.querySelector('button.pa-rank').focus()");
    await waitForFixture(window.webContents, 'document.activeElement === document.querySelector("button.pa-rank")');
    for (const keyCode of ['Space', 'Down', 'Space']) {
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode });
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode });
      await delay(250);
    }
    await waitForAccountDrop(window.webContents);
    if (await first() !== '备用 API') throw new Error('Keyboard reorder failed');
    if (await js('window.accountDesign.identityReads()') !== reads) throw new Error('Reordering repeated the profile lookup');
    await js('window.accountDesign.run()');
    await dragAccount(window.webContents, 2, 0);
    await waitForFixture(window.webContents, '!document.querySelector("button.pa-rank").disabled');
    const names = await js("Array.from(document.querySelectorAll('.pa-name'), input => input.value)");
    if (names.join('|') !== 'OpenAI|备用 API|日常使用') throw new Error('Multi-row drag changed intervening priorities: ' + names);
    const result = await js('window.accountDesign.testActions()');
    if (process.env.LINGXI_DESIGN_SCREENSHOTS) {
      const { writeFile } = await import('node:fs/promises');
      await writeFile(join(process.env.LINGXI_DESIGN_SCREENSHOTS, 'first-account.png'), (await window.webContents.capturePage()).toPNG());
    }
    await new Promise(resolve => process.stdout.write(`${JSON.stringify(result)}\n`, resolve));
  } finally { window.destroy(); }
}
main().then(() => app.exit(0), error => { process.stderr.write(`${error.stack}\n`); app.exit(1); });
