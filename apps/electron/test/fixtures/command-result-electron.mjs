import { app, BrowserWindow } from 'electron';
import { mkdir, writeFile } from 'node:fs/promises';
import { configureFixtureWindow, settleFixtureAnimations, waitForFixture } from './electron-test-environment.mjs';

const url = process.argv.find((arg) => arg.startsWith('http://'));
app.setPath('userData', process.env.LINGXI_TEST_USER_DATA);

async function main() {
  await app.whenReady();
  const window = new BrowserWindow({ show: false, width: 1000, height: 850, webPreferences: { sandbox: true } });
  try {
    await window.loadURL(url);
    await configureFixtureWindow(window);
    const wc = window.webContents;
    const waitFor = (expression) => waitForFixture(wc, expression);
    const closed = '!document.querySelector("[role=dialog]")';
    const closedWithPromptFocus = closed + ' && document.activeElement.id === "prompt"';
    async function openPanel() {
      await waitFor('Boolean(document.querySelector("#open"))');
      await wc.executeJavaScript('document.querySelector("#open").focus(); document.querySelector("#open").click()');
      await waitFor('Boolean(document.querySelector("[role=dialog]"))');
    }
    async function press(key, windowsVirtualKeyCode) {
      const input = { key, code: key, windowsVirtualKeyCode };
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', { ...input, type: 'keyDown' });
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', { ...input, type: 'keyUp' });
    }
    const waitForTab = (label) => waitFor(`(() => {
      const tab = document.querySelector('[role=tab][aria-selected=true]');
      const panel = document.querySelector('[role=tabpanel]:not([hidden])');
      return tab?.textContent === ${JSON.stringify(label)} && document.activeElement === tab
        && panel?.getAttribute('aria-labelledby') === tab.id;
    })()`);
    await openPanel();
    await waitFor('document.querySelector("[role=dialog]")?.textContent.includes("947 lines added")');
    await settleFixtureAnimations(wc, '[role=dialog]');
    const inspect = () => wc.executeJavaScript(`(() => { const dialog = document.querySelector('[role=dialog]'); const box = dialog.getBoundingClientRect(); const composer = document.querySelector('#composer').getBoundingClientRect(); return { open: !!dialog, nonModal: !document.querySelector(':modal'), anchored: Math.abs(box.left - composer.left) < 1 && Math.abs(box.bottom + 9 - composer.top) < 1 && box.top >= 60, inputAvailable: !document.querySelector('#prompt').closest('[inert]'), text: dialog.textContent, focus: document.activeElement.id, overflow: dialog.scrollWidth > dialog.clientWidth, truncated: [...dialog.querySelectorAll('dd')].some(e => e.scrollWidth > e.clientWidth) }; })()`);
    const desktop = await inspect();
    const screenshotDir = process.env.LINGXI_COMMAND_SCREENSHOTS;
    if (screenshotDir) { await mkdir(screenshotDir, { recursive: true }); await writeFile(screenshotDir + '/usage-desktop.png', (await wc.capturePage()).toPNG()); }
    window.setContentSize(375, 850);
    await waitFor('window.innerWidth === 375');
    const narrow = await inspect();
    if (screenshotDir) await writeFile(screenshotDir + '/usage-narrow.png', (await wc.capturePage()).toPNG());
    await press('Escape', 27);
    await waitFor(closedWithPromptFocus);
    const dismissed = await wc.executeJavaScript('({ closed: !document.querySelector("[role=dialog]"), focus: document.activeElement.id })');
    await openPanel();
    await wc.executeJavaScript(`document.querySelector('[aria-label="Close command result"]').click()`);
    await waitFor(closedWithPromptFocus);
    const buttonClosed = await wc.executeJavaScript('!document.querySelector("[role=dialog]")');
    await openPanel();
    await wc.executeJavaScript('document.querySelector("#outside").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); document.querySelector("#outside").focus(); document.querySelector("#outside").click()');
    await waitFor(closed + ' && document.activeElement.id === "outside" && document.body.dataset.outsideClicked === "true"');
    const outside = await wc.executeJavaScript('({ closed: !document.querySelector("[role=dialog]"), focus: document.activeElement.id, acted: document.body.dataset.outsideClicked === "true" })');
    const sessions = {};
    for (const kind of ['api_key', 'oauth']) {
      const target = new URL(url);
      target.searchParams.set('session', kind);
      target.searchParams.set('theme', kind === 'oauth' ? 'light' : 'dark');
      const width = kind === 'oauth' ? 850 : 390;
      window.setContentSize(width, 790);
      await window.loadURL(target.href);
      await configureFixtureWindow(window);
      await waitFor(`window.innerWidth === ${width}`);
      await openPanel();
      await waitForTab('Usage');
      await settleFixtureAnimations(wc, '[role=dialog]');
      if (kind === 'oauth') await waitFor('Boolean(document.querySelector("[role=tabpanel]:not([hidden]) meter"))');
      const visible = () => wc.executeJavaScript('document.querySelector("[role=tabpanel]:not([hidden])").innerText');
      const contextCount = () => wc.executeJavaScript('Number(document.body.dataset.contextRequests ?? 0)');
      const contextReady = 'document.querySelector("[role=tabpanel]:not([hidden])")?.textContent.includes("65%")';
      const usage = await visible();
      const selected = await wc.executeJavaScript('document.activeElement.textContent');
      const contextRequestsBeforeTab = await contextCount();
      if (screenshotDir) {
        await settleFixtureAnimations(wc, '[role=dialog]');
        const rect = await wc.executeJavaScript("(() => { const {x,y,width,height} = document.querySelector('[role=dialog]').getBoundingClientRect(); return { x: Math.floor(x), y: Math.floor(y), width: Math.ceil(width), height: Math.ceil(height) }; })()");
        await writeFile(screenshotDir + '/session-' + kind + '.png', (await wc.capturePage(rect)).toPNG());
      }
      await press('ArrowLeft', 37);
      await waitForTab('Context');
      if (kind === 'oauth') {
        await waitFor('document.body.dataset.contextRequests === "1" && Boolean(document.querySelector("[role=tabpanel]:not([hidden]) [role=status]"))');
        await wc.executeJavaScript('document.dispatchEvent(new Event("fixture-context-ready"))');
      }
      await waitFor(contextReady);
      const context = await visible();
      await press('End', 35);
      await waitForTab('Session info');
      const info = await visible();
      const queried = await wc.executeJavaScript('document.body.dataset.queried ?? null');
      const overflow = await wc.executeJavaScript('Array.from(document.querySelectorAll("[role=tabpanel]:not([hidden]), .session-usage-tabs")).some(el => el.scrollWidth > el.clientWidth + 1)');
      await press('Home', 36);
      await waitForTab('Context');
      await waitFor(contextReady);
      let expired, reconnect;
      if (kind === 'oauth') {
        await press('ArrowRight', 39);
        await waitForTab('Usage');
        await waitFor('Boolean(document.querySelector(".session-usage-week meter"))');
        // Advance the renderer clock beyond the fixture quota's one-minute reset.
        // This is the last account so earlier screenshots use the real clock.
        await wc.debugger.sendCommand('Emulation.setVirtualTimePolicy', { policy: 'advance', budget: 61_000 });
        const status = 'document.querySelector(".session-usage-week [role=status]")';
        await waitFor(status + '?.textContent.includes("Awaiting updated limit") && !document.querySelector(".session-usage-week meter")');
        expired = await wc.executeJavaScript(status + '.innerText');
        await wc.executeJavaScript(status + '.querySelector("button").click()');
        await wc.debugger.sendCommand('Emulation.setVirtualTimePolicy', { policy: 'advance' });
        await waitFor(status + '?.textContent.includes("Reconnect required")');
        reconnect = await wc.executeJavaScript(status + '.innerText');
      }
      await press('Escape', 27);
      await waitFor(closedWithPromptFocus);
      sessions[kind] = {
        usage, context, info, selected, queried, overflow, contextRequestsBeforeTab, expired, reconnect,
        weekRequests: await wc.executeJavaScript('Number(document.body.dataset.weekRequests ?? 0)'),
        contextRequests: await contextCount(),
        contextRevision: await wc.executeJavaScript('JSON.parse(document.body.dataset.contextRevision ?? "null")'),
        focus: await wc.executeJavaScript('document.activeElement.id'),
      };
    }
    console.log(JSON.stringify({ desktop, narrow, dismissed, buttonClosed, outside, sessions }));
  } finally { window.destroy(); }
}
main().then(() => app.exit(0), (error) => { console.error(error); app.exit(1); });
