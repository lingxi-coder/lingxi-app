import { runSettingsFixture as runFixture } from './settings-screen-process.mjs';
import { join } from 'node:path';
import { configureFixtureWindow, settleFixtureAnimations } from './electron-test-environment.mjs';
import { app, BrowserWindow } from 'electron';
import { writeFile } from 'node:fs/promises';
const url = process.argv.find(arg => arg.startsWith('http://'));
if (!url || !process.env.LINGXI_TEST_USER_DATA) throw new Error('fixture URL and isolated user data required');
app.disableHardwareAcceleration();
app.setPath('userData', process.env.LINGXI_TEST_USER_DATA);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function main() {
  await app.whenReady();
  const win = new BrowserWindow({ show: false, width: 1300, height: 700, webPreferences: { sandbox: true, backgroundThrottling: false } });
  try {
    const run = script => win.webContents.executeJavaScript(script);
    const waitFor = async script => {
      const deadline = Date.now() + 6000;
      while (!await run(script)) {
        if (Date.now() > deadline) throw new Error(`Fixture condition timed out: ${script}`);
        await delay(20);
      }
    };
    await win.loadURL(url);
    await configureFixtureWindow(win);
    // The host display may clamp the hidden window below the wide breakpoint.
    // Set the renderer viewport explicitly before measuring the side-by-side panel.
    const setViewport = async (width, height) => {
      win.setSize(width, height);
      await win.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await waitFor(`innerWidth === ${width} && innerHeight === ${height}`);
    };
    await setViewport(1300, 700);
    await waitFor('Boolean(document.querySelector(".turn-file-review"))');
    const result = await run(`({ files: document.querySelectorAll('.turn-file-summary li').length, initiallyClosed: !document.querySelector('#runtime-inspector'), inlineDiffs: document.querySelectorAll('main .turn-file-diffs').length })`);
    await waitFor(`document.querySelector('.turn-file-undo:enabled')?.textContent === 'Undo'`);
    if (process.env.LINGXI_TURN_PREVIEW) {
      await settleFixtureAnimations(win.webContents, '.turn-file-summary');
      const rect = await run(`document.querySelector('.turn-file-summary').getBoundingClientRect().toJSON()`);
      const bounds = Object.fromEntries(['x', 'y', 'width', 'height'].map(key => [key, Math.round(rect[key])]));
      await writeFile(process.env.LINGXI_TURN_PREVIEW, (await win.webContents.capturePage(bounds)).toPNG());
    }
    await run(`document.querySelector('.turn-file-undo').click()`);
    await waitFor(`document.querySelector('.turn-file-undo:enabled')?.textContent === 'Redo'`);
    await run(`document.querySelector('.turn-file-undo').click()`);
    await waitFor(`document.querySelector('.turn-file-undo:enabled')?.textContent === 'Undo'`);
    await run(`document.querySelector('.turn-file-review').click()`);
    await waitFor(`document.querySelector('#runtime-inspector-panel')?.textContent.includes('Historical stylesheet change')`);
    await settleFixtureAnimations(win.webContents, '#runtime-inspector');
    result.allFilesVisible = await run(`['Historical component change', 'Historical stylesheet change'].every(text => document.querySelector('#runtime-inspector-panel').textContent.includes(text))`);
    result.rightPanel = await run(`document.querySelector('#runtime-inspector').getBoundingClientRect().left >= document.querySelector('main').getBoundingClientRect().right - 1`);
    await writeFile(join(process.env.LINGXI_TEST_USER_DATA, 'lingxi-turn-files-light.png'), (await win.webContents.capturePage()).toPNG());
    await run(`document.querySelectorAll('.turn-file-path')[1].click()`);
    await waitFor(`!document.querySelector('#runtime-inspector-panel')?.textContent.includes('Historical component change')`);
    result.selectedFileOnly = await run(`document.querySelector('#runtime-inspector-panel').textContent.includes('Historical stylesheet change') && !document.querySelector('#runtime-inspector-panel').textContent.includes('Historical component change')`);
    await run(`document.querySelector('[role="tab"]').click()`);
    await delay(30);
    result.selectedFileSurvivesTab = await run(`!document.querySelector('#runtime-inspector-panel').textContent.includes('Historical component change')`);
    await run(`document.querySelectorAll('.turn-file-path')[1].click(); document.querySelector('.turn-file-review').click()`);
    await waitFor(`document.querySelector('#runtime-inspector-panel')?.textContent.includes('Historical component change')`);
    result.reviewResetsAll = await run(`['Historical component change', 'Historical stylesheet change'].every(text => document.querySelector('#runtime-inspector-panel').textContent.includes(text))`);
    result.tabCount = await run(`document.querySelectorAll('.runtime-inspector-tabs [role="tab"]').length`);
    await run(`document.querySelector('[aria-label="Toggle right panel"]').click()`);
    await waitFor(`!document.querySelector('#runtime-inspector')`);
    result.closedWithoutInlineDiffs = await run(`!document.querySelector('#runtime-inspector') && !document.querySelector('main .turn-file-diffs')`);
    await setViewport(360, 480);
    await win.loadURL(`${url}?dark`);
    await waitFor('Boolean(document.querySelector(".turn-file-review"))');
    await run(`document.querySelector('.turn-file-review').click()`);
    await waitFor(`document.querySelector('#runtime-inspector-panel')?.textContent.includes('Historical stylesheet change')`);
    await settleFixtureAnimations(win.webContents, '#runtime-inspector');
    result.darkNarrowVisible = await run(`document.querySelector('#runtime-inspector').getBoundingClientRect().right <= innerWidth + 1 && document.querySelector('#runtime-inspector').getBoundingClientRect().left >= -1`);
    result.darkHeadingMatchesTheme = await run(`getComputedStyle(document.querySelector('.turn-file-diffs h3')).color === getComputedStyle(document.querySelector('.turn-file-summary-heading strong')).color`);
    result.narrowOverflow = await run(`document.documentElement.scrollWidth > innerWidth`);
    await writeFile(join(process.env.LINGXI_TEST_USER_DATA, 'lingxi-turn-files-dark.png'), (await win.webContents.capturePage()).toPNG());
    for (const scenario of ['lost', 'conflict']) {
      await win.loadURL(`${url}?${scenario}`);
      await waitFor(`document.querySelector('.turn-file-undo:enabled')?.textContent === 'Undo'`);
      await run(`document.querySelector('.turn-file-undo').click()`);
      await waitFor(`document.querySelector('.turn-file-undo:enabled')?.textContent === 'Redo' && !document.querySelector('.turn-file-summary [role="alert"]')`);
    }
    await win.loadURL(`${url}?evict`);
    await waitFor(`document.querySelector('.turn-file-undo:enabled')?.textContent === 'Undo'`);
    await run(`document.querySelector('#toggle-turn').click()`);
    await waitFor(`!!document.querySelector('.turn-file-undo:disabled')`);
    await run(`document.querySelector('#toggle-turn').click()`);
    await waitFor(`!!document.querySelector('.turn-file-undo:disabled[title]')`);
    await win.loadURL(`${url}?partial`);
    await waitFor(`document.querySelector('.turn-file-undo:enabled')?.textContent === 'Undo'`);
    await run(`document.querySelector('.turn-file-undo').click()`);
    await waitFor(`document.querySelector('.turn-file-summary [role="alert"]')?.textContent.includes('src/recover.ts') && document.querySelector('.turn-file-undo').disabled`);
    await setViewport(1300, 700);
    await win.loadURL(`${url}?large`);
    await waitFor('Boolean(document.querySelector(".turn-file-review"))');
    await run("document.querySelector('.turn-file-review').click()");
    await waitFor("document.querySelector('.turn-file-diffs')?.textContent.includes('file-0-edit-0')");
    const outer = "document.querySelector('.turn-file-diffs')";
    const inner = "document.querySelector('.turn-file-diffs .mono-code > div:last-child')";
    result.mountedEdits = await run("document.querySelectorAll('[data-turn-edit]').length");
    result.mountedRows = await run(`(${outer}.textContent.match(/Review row /g) ?? []).length`);
    const twoFrames = 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))';
    await run(twoFrames);
    await run(twoFrames);
    await run(`window.reviewCommits = 0; ${inner}.scrollTop = 1`);
    await run(twoFrames);
    result.fineScrollCommits = await run(`window.reviewCommits`);
    await run(`${inner}.scrollTo(180, ${inner}.scrollHeight)`);
    await waitFor(`${inner}.textContent.includes('Review row 1199') && ${inner}.textContent.includes('⋯') && ${inner}.scrollLeft === 180`);
    await run(`${outer}.scrollTop = ${outer}.scrollHeight`);
    await waitFor(`${outer}.textContent.includes('file-74-edit-2') && !${outer}.textContent.includes('file-0-edit-0')`);
    await run(`${outer}.scrollTop = 0`);
    await waitFor(`${outer}.textContent.includes('file-0-edit-0') && ${inner}.textContent.includes('Review row 1199') && ${inner}.scrollLeft === 180`);
    result.restoredScroll = true;
    await run("document.querySelectorAll('.turn-file-path')[12].click()");
    await waitFor(`${outer}.textContent.includes('file-12-edit-0') && !${outer}.textContent.includes('file-0-edit-0')`);
    result.singleFileEdits = await run("document.querySelectorAll('[data-turn-edit]').length");
    return result;
  } finally {
    if (win.webContents.debugger.isAttached()) win.webContents.debugger.detach();
    win.destroy();
  }
}
void runFixture(app, main);
