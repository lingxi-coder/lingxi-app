import assert from 'node:assert/strict';
import { app, BrowserWindow } from 'electron';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, extname } from 'node:path';
const url = process.argv.find((arg) => arg.startsWith('http://'));
if (!url || !process.env.LINGXI_TEST_USER_DATA) throw new Error('isolated fixture required');
app.setPath('userData', process.env.LINGXI_TEST_USER_DATA);
async function main() {
  await app.whenReady();
  const win = new BrowserWindow({ show: false, width: 900, height: 600, webPreferences: { sandbox: true } });
  const evaluate = (code) => win.webContents.executeJavaScript(code);
  const wait = () => new Promise((resolve) => setTimeout(resolve, 100));
  const state = () => evaluate(`({
    disclosure: document.querySelector('.transcript-activity-trigger')?.getAttribute('aria-expanded') === 'true',
    legacyToggle: Boolean(document.querySelector('[role="switch"]')),
    thinking: Boolean(document.querySelector('.transcript-activity[data-active="true"]')),
    animated: Boolean(document.querySelector('.transcript-activity-label.running-sweep')),
    summary: document.querySelector('.transcript-activity-trigger')?.getAttribute('aria-label'),
    text: document.querySelector('.desktop-stage').textContent
  })`);
  const assertAgentRows = async () => {
    const rows = await evaluate(`Array.from(document.querySelectorAll('.transcript-agent-row[data-agent-id]')).map(row => {
      const { top, bottom, left, right } = row.getBoundingClientRect();
      return { top, bottom, left, right };
    })`);
    assert.equal(rows.length, 2);
    assert.ok(rows[1].top >= rows[0].bottom, 'expanded members have individually reachable rows');
    assert.equal(rows[0].left, rows[1].left);
    assert.ok(await evaluate(`Array.from(document.querySelectorAll('.transcript-agent-row')).every(row => row.scrollWidth <= row.clientWidth)`), 'agent rows do not overflow');
  };
  try {
    await win.loadURL(url);
    for (let n = 0; n < 80 && !await evaluate('Boolean(window.thoughtFixture)'); n++) await wait();
    assert.equal(await evaluate(`document.querySelectorAll('.transcript-agent-group-trigger').length`), 1);
    await evaluate(`document.querySelector('.transcript-agent-group-trigger').click()`); await wait();
    await assertAgentRows();
    await evaluate(`document.querySelector('[data-agent-id="explorer"]').click()`); await wait();
    assert.equal(await evaluate(`document.querySelector('[data-opened-agent]').dataset.openedAgent`), 'explorer');
    await evaluate(`document.querySelector('[data-agent-id="reviewer"]').click()`); await wait();
    assert.equal(await evaluate(`document.querySelector('[data-opened-agent]').dataset.openedAgent`), 'reviewer');
    const live = await state();
    assert.equal(live.disclosure, false);
    assert.doesNotMatch(live.text, /Stage.tsx/);
    assert.doesNotMatch(live.text, /npm run typecheck|Streaming reasoning/);
    assert.equal(live.legacyToggle, false);
    assert.equal(live.thinking, true);
    assert.equal(live.animated, true);
    assert.equal(live.summary, 'Read files, Run commands · Running');
    const toggle = async () => {
      await evaluate("document.querySelector('.transcript-activity-trigger').click()"); await wait();
    };
    await toggle();
    const details = await state();
    assert.equal(details.disclosure, true);
    assert.match(details.text, /Stage\.tsx/);
    assert.match(details.text, /npm run typecheck/);
    assert.match(details.text, /Streaming reasoning/);
    assert.ok(details.text.indexOf('Checking the project.') < details.text.indexOf('Streaming reasoning'));
    assert.ok(details.text.indexOf('Streaming reasoning') < details.text.indexOf('Following message.'));
    await evaluate('window.thoughtFixture.changeLegacyPreference()'); await wait();
    assert.equal((await state()).thinking, true);
    assert.match((await state()).text, /Streaming reasoning/);
    await evaluate('window.thoughtFixture.stream("Checking the transcript spacing")'); await wait();
    assert.match((await state()).text, /Checking the transcript spacing/);
    assert.doesNotMatch((await state()).text, /Streaming reasoning/);
    await evaluate('window.thoughtFixture.finishTools()'); await wait();
    assert.equal((await state()).disclosure, true, 'tool completion keeps the same activity open');
    assert.equal((await state()).summary, 'Read files, Ran commands · Thinking');
    assert.match((await state()).text, /npm run typecheck/);
    await toggle();
    assert.doesNotMatch((await state()).text, /Stage\.tsx|npm run typecheck|Checking the transcript spacing/);
    await evaluate('window.thoughtFixture.finish()'); await wait();
    assert.equal((await state()).thinking, false);
    assert.doesNotMatch((await state()).text, /Finished reasoning/);
    await evaluate('window.thoughtFixture.restart()'); await wait();
    assert.equal((await state()).thinking, true);
    await evaluate('window.thoughtFixture.stop()'); await wait();
    assert.equal((await state()).thinking, false);
    await evaluate('window.thoughtFixture.restart()'); await wait();
    await toggle();
    assert.equal((await state()).disclosure, true);
    await evaluate('window.thoughtFixture.switchSession()'); await wait();
    assert.equal((await state()).thinking, false, 'history never renders unfinished reasoning as active');
    assert.equal(await evaluate(`document.querySelector('.transcript-activity-trigger').getAttribute('aria-expanded')`), 'false', 'new session resets tool group expansion');
    assert.equal(await evaluate(`document.querySelector('.transcript-agent-group-trigger').getAttribute('aria-expanded')`), 'false', 'new session resets agent group expansion');
    await evaluate(`document.querySelector('.transcript-agent-group-trigger').click()`); await wait();
    await evaluate('window.thoughtFixture.restart()'); await wait();
    await evaluate('window.thoughtFixture.waitWithoutReasoning()'); await wait();
    assert.equal((await state()).thinking, true, 'waiting indicator works without reasoning deltas');
    assert.doesNotMatch((await state()).text, /Finished reasoning/);
    assert.equal((await state()).summary, 'Read files, Ran commands · Thinking');
    await evaluate('window.thoughtFixture.restart()'); await wait();
    const screenshotBase = process.env.LINGXI_THOUGHT_SCREENSHOT;
    const capture = async (suffix) => {
      if (!screenshotBase) return;
      const extension = extname(screenshotBase) || '.png';
      const stem = extname(screenshotBase) ? screenshotBase.slice(0, -extension.length) : screenshotBase;
      const path = suffix ? `${stem}-${suffix}${extension}` : screenshotBase;
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, (await win.webContents.capturePage()).toPNG());
    };
    await capture('');
    await capture('light');
    await evaluate(`document.querySelector('[data-appearance-option="dark"]').click()`); await wait();
    assert.equal(await evaluate(`document.querySelector('[data-appearance-option="dark"]').getAttribute('aria-pressed')`), 'true');
    await assertAgentRows();
    await capture('dark');
    win.setSize(440, 650); await wait();
    const dimensions = () => evaluate(`(() => {
      const row = document.querySelector('.transcript-activity');
      const label = row.querySelector('.transcript-activity-label');
      return { height: row.getBoundingClientRect().height, fits: row.scrollWidth <= row.clientWidth,
        ellipsis: getComputedStyle(label).textOverflow, title: label.title, text: label.textContent };
    })()`);
    const before = await dimensions();
    const streamed = '核对 thinking 与工具调用的间距。'.repeat(40);
    await evaluate(`window.thoughtFixture.stream(${JSON.stringify(streamed)})`); await wait();
    await assertAgentRows();
    const narrowThinking = await dimensions();
    assert.equal(narrowThinking.height, before.height, 'long streamed content must not grow the collapsed activity');
    assert.equal(narrowThinking.fits, true);
    assert.equal(narrowThinking.ellipsis, 'ellipsis');
    assert.equal(narrowThinking.title, narrowThinking.text);
    await toggle();
    assert.ok((await state()).text.includes(streamed), 'full streamed content remains available on expansion');
    await capture('narrow');
    process.stdout.write(JSON.stringify({ passed: true }) + '\n');
  } finally { win.destroy(); app.quit(); }
}
main().catch((error) => { console.error(error); app.exit(1); });
