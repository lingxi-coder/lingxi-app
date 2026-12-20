import { app, BrowserWindow } from 'electron';
import { configureFixtureWindow } from './electron-test-environment.mjs';
const url = process.argv.find(value => value.startsWith('http://'));
app.setPath('userData', process.env.LINGXI_TEST_USER_DATA);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function main() {
  await app.whenReady();
  const window = new BrowserWindow({ show: false, width: 1100, height: 800, webPreferences: { sandbox: true } });
  try {
    await window.loadURL(url);
    await configureFixtureWindow(window);
    const run = script => window.webContents.executeJavaScript(script);
    const wait = async expression => {
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline) { if (await run(expression)) return; await delay(20); }
      throw new Error(`Timed out: ${expression}\n${await run('document.body.innerText')}`);
    };
    const login = `document.querySelector('main[aria-label="Sign In"]')`;
    const google = `${login}?.querySelector('button')`;
    const draft = `document.querySelector('[aria-label="Workspace draft"]')`;
    const click = async selector => {
      const point = await run(`(() => { const r = (${selector}).getBoundingClientRect(); return { x: Math.round(r.x + r.width/2), y: Math.round(r.y + r.height/2) }; })()`);
      window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point });
      window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point });
    };
    await wait(`window.accountGateFixture && ${draft}`);
    await run('window.accountGateFixture.lock()');
    await wait(`${login}?.querySelector('[role="status"]') && !${google} && !${draft}.getClientRects().length`);
    await run('window.accountGateFixture.unlock()');
    await wait(`!${login} && ${draft}.getClientRects().length && ${draft}.value === 'Retain this local draft'`);
    await run('window.accountGateFixture.expire()');
    await wait(`${google} && !${google}.disabled && document.activeElement === ${login}`);
    const result = {};
    result.fullScreen = await run(`(() => { const r = ${login}.getBoundingClientRect(); return r.x === 0 && r.y === 0 && r.width === innerWidth && r.height === innerHeight; })()`);
    result.backgroundHidden = await run(`${draft}.getClientRects().length === 0 && document.querySelector('[aria-label="Workspace"]').getClientRects().length === 0`);
    // Wait for each native Tab to reach the renderer before sending the next.
    for (const target of [google, `${login}.querySelector('[aria-label="Email"]')`]) {
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' });
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' });
      await wait(`document.activeElement === ${target}`);
    }
    result.keyboardNavigation = await run(`document.activeElement?.getAttribute('aria-label') === 'Email' && window.accountGateFixture.backgroundTabs === 0`);
    await click(google);
    await wait('window.accountGateFixture.oauthCalls === 1');
    result.nativeClick = true;
    await run('window.accountGateFixture.timeout()');
    await wait(`!${google}.disabled`);
    await click(google);
    await wait('window.accountGateFixture.oauthCalls === 2');
    result.retryAfterTimeout = true;
    await run('window.accountGateFixture.finishOldReply()');
    await delay(50);
    result.lateReplyIgnored = await run(`${google}.disabled && !document.body.innerText.includes('Stale timeout')`);
    await run('window.accountGateFixture.succeed()');
    await wait(`!${login} && ${draft}.getClientRects().length > 0`);
    result.draftPreserved = await run(`${draft}.value === 'Retain this local draft'`);
    const trigger = `document.querySelector('.desktop-rail-settings')`;
    const menu = `document.querySelector('.sidebar-account-menu:popover-open')`;
    await wait(`${trigger}?.textContent === 'FO'`);
    await click(trigger);
    await wait(menu + ' !== null');
    window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    await wait(`!${menu} && document.activeElement === ${trigger}`);
    for (const [index, page] of ['account', 'usage', 'appearance', 'settings', 'about'].entries()) {
      await click(trigger);
      await wait(`${menu}?.innerText.includes('owner@example.test') && ${menu}.getBoundingClientRect().bottom <= ${trigger}.getBoundingClientRect().top`);
      await click(`${menu}.querySelectorAll('button')[${index}]`);
      await wait(`!${menu} && document.body.dataset.settings === '${page}' && document.activeElement === ${trigger}`);
    }
    await click(trigger);
    await wait(menu + ' !== null');
    await click(`${menu}.querySelector('button:last-of-type')`);
    await wait(`!${menu} && ${trigger}.getAttribute('aria-label') === 'Sign In'`);
    await click(`document.querySelector('[aria-label="Workspace"] button')`);
    await wait(`${google} && !${google}.disabled`);
    result.manualSignInFullScreen = await run(`${draft}.getClientRects().length === 0`);
    console.log(JSON.stringify(result));
  } catch (error) { console.error(error); process.exitCode = 1; }
  finally { window.destroy(); app.quit(); }
}
void main().catch(error => { console.error(error); app.exit(1); });
