import { app, BrowserWindow } from 'electron';
import { runSettingsFixture } from './settings-screen-process.mjs';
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
    const captureDialog = async name => {
      const directory = process.env.LINGXI_DESIGN_SCREENSHOTS;
      if (!directory) return;
      const { writeFile } = await import('node:fs/promises');
      await mkdir(directory, { recursive: true });
      await settleFixtureAnimations(window.webContents, '.pa-account-dialog[open]');
      const bounds = await js(`(() => {
        const rect = document.querySelector('.pa-account-dialog[open]').getBoundingClientRect();
        return { x: Math.floor(rect.x) - 24, y: Math.floor(rect.y) - 24, width: Math.ceil(rect.width) + 48, height: Math.ceil(rect.height) + 48 };
      })()`);
      await writeFile(join(directory, name + '.png'), (await window.webContents.capturePage(bounds)).toPNG());
    };
    await js("window.accountDesign.setLanguagePreference('en')");
    await js('window.accountDesign.signIn()');
    await captureDialog('browser-en');
    await js("window.accountDesign.progress('exchanging')");
    await captureDialog('verifying-en');
    await window.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [
      { name: 'prefers-reduced-motion', value: 'reduce' }, { name: 'prefers-contrast', value: 'more' },
    ] });
    window.setContentSize(360, 640);
    await js("document.documentElement.style.fontSize = '18px'");
    await waitForFixture(window.webContents, `innerWidth <= 360 && getComputedStyle(document.querySelector('.pa-sign-in-indicator svg')).display !== 'none'`);
    if (!await js(`(() => {
      const dialog = document.querySelector('.pa-account-dialog');
      return dialog.scrollWidth === dialog.clientWidth && dialog.getBoundingClientRect().width <= innerWidth &&
        !dialog.getAnimations({subtree:true}).some(animation => animation.effect.getComputedTiming().iterations === Infinity);
    })()`)) throw new Error('Narrow sign-in overflowed or ignored reduced motion');
    await captureDialog('verifying-narrow');
    await js("document.documentElement.style.removeProperty('font-size')");
    window.setContentSize(1024, 900);
    await window.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] });
    await js("window.accountDesign.progress('saving')");
    await js('window.accountDesign.saveSignIn()');
    await js('window.accountDesign.finishDelivery(false)');
    await js("window.accountDesign.setLanguagePreference('zh-Hans')");
    await js('window.accountDesign.show(true)');
    await js('window.accountDesign.signIn()');
    await captureDialog('browser-dark');
    await js("window.accountDesign.progress('exchanging')");
    await js("window.accountDesign.progress('saving')");
    await captureDialog('saving-dark');
    await js('window.accountDesign.saveSignIn()');
    await js('window.accountDesign.finishDelivery(true)');
    await js('window.accountDesign.show(false)');
    await js('window.accountDesign.fiveAccounts(false)');
    await js('window.accountDesign.fiveAccounts(true)');
    await js(`(() => {
      const rows = document.querySelectorAll('.pa-account');
      rows[3].style.minHeight = '215px';
      rows[4].scrollIntoView({block:'end'}); window.scrollBy(0, 130);
    })()`);
    await dragAccount(window.webContents, 3, 4, undefined, 'bottom', () => js('window.accountDesign.refreshDuringDrag()'));
    await waitForFixture(window.webContents, '!document.querySelector("button.pa-rank").disabled');
    const order = await js('window.accountDesign.priority()');
    if (order !== '0,1,2,4,3') throw new Error('Bottom drop was not committed: ' + order + ' visual ranks: ' + await js("Array.from(document.querySelectorAll('button.pa-rank'), b=>b.textContent).join(',')"));
    await js("document.querySelectorAll('.pa-account')[4].scrollIntoView({block:'end'})");
    await dragAccount(window.webContents, 4, 3);
    if (await js('window.accountDesign.priority()') !== '0,1,2,3,4') throw new Error('Upward drop was not committed');
    await js("document.querySelectorAll('.pa-account')[4].scrollIntoView({block:'end'}); window.scrollBy(0, 130)");
    await dragAccount(window.webContents, 3, 4, undefined, 'bottom', () => js('window.accountDesign.refreshDuringDrag(true)'));
    const ranks = await js("Array.from(document.querySelectorAll('button.pa-rank'), b => b.textContent).join(',')");
    if (ranks !== '1,2,3,4,5' || await js('window.accountDesign.priority()') !== '0,1,2,3,4') throw new Error('A replacement must discard both the gesture and its visual preview');
    await js("document.querySelectorAll('.pa-account')[3].style.minHeight = ''; window.scrollTo(0,0)");
    await js('window.accountDesign.pendingIdentityRefresh()');
    if (process.env.LINGXI_DESIGN_SCREENSHOTS) {
      const { writeFile } = await import('node:fs/promises');
      const directory = process.env.LINGXI_DESIGN_SCREENSHOTS; await mkdir(directory, { recursive: true });
      const capture = async name => { await new Promise(resolve => setTimeout(resolve, 100)); await writeFile(join(directory, `${name}.png`), (await window.webContents.capturePage()).toPNG()); };
      await capture('accounts-light'); await js('window.accountDesign.show(true)'); await capture('accounts-dark');
      window.setContentSize(660, 900); await capture('accounts-narrow'); window.setContentSize(1024, 900);
      await js('window.accountDesign.show(false)'); await js('window.accountDesign.open()'); await capture('add-account');
      await captureDialog('account-zh');
      await js("document.querySelector('.pa-account-dialog[open] form footer button[type=button]').click()");
      await js("window.accountDesign.setLanguagePreference('en')");
      await js('window.accountDesign.show(false)'); await js('window.accountDesign.open()'); await capture('add-account-en');
      await captureDialog('account-en');
      await js('window.accountDesign.show(true)'); await capture('add-account-dark');
      await js("document.querySelector('.pa-segment button:last-child').click()"); await capture('add-key-dark');
      await captureDialog('key-dark');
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
    await dragAccount(window.webContents, 2, 0, undefined, true);
    await waitForFixture(window.webContents, '!document.querySelector("button.pa-rank").disabled');
    const names = await js("Array.from(document.querySelectorAll('.pa-name'), input => input.value)");
    if (names.join('|') !== 'OpenAI|备用 API|日常使用') throw new Error('Multi-row drag changed intervening priorities: ' + names);
    const result = await js('window.accountDesign.testActions()');
    if (process.env.LINGXI_DESIGN_SCREENSHOTS) {
      const { writeFile } = await import('node:fs/promises');
      await writeFile(join(process.env.LINGXI_DESIGN_SCREENSHOTS, 'first-account.png'), (await window.webContents.capturePage()).toPNG());
    }
    return result;
  } finally { window.destroy(); }
}
runSettingsFixture(app, main);
