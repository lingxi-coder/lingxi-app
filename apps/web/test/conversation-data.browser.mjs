// The browser gets only a loopback fixture and the public visualization descriptor.
// The test driver owns the Firebase emulator identity. Never expose it to the iframe.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { build } from 'esbuild';

const { chromium } = createRequire(import.meta.url)('playwright');
const web = fileURLToPath(new URL('..', import.meta.url));
const origin = 'http://127.0.0.1:38196';
const entry = [
  "import React from 'react';",
  "import {createRoot} from 'react-dom/client';",
  "import {registerTeamsCatalog} from '../../packages/teams/i18n';",
  "import {text} from '../../packages/teams/i18n/en.generated';",
  "import {text as zh} from '../../packages/teams/i18n/zh-Hans.generated';",
  "import {VisualizationMessage} from '../../packages/teams/VisualizationMessage';",
  "import '../../packages/teams/workspace.css';",
  "registerTeamsCatalog('en',text);",
  "registerTeamsCatalog('zh-Hans',zh);",
  "const api={datasets: value => window.fixtureRequest(value)};",
  "const locale=location.search.includes('zh-Hans')?'zh-Hans':'en';",
  "createRoot(document.querySelector('main')).render(<VisualizationMessage {...window.payload} api={api} locale={locale} online={true} conversationTitle='Expenses'/>);",
].join('\n');
const files = build({ stdin: { loader: 'tsx', resolveDir: web, contents: entry }, jsx: 'automatic', platform: 'browser',
  // Match Vite's React deduplication when shared packages also resolve Electron dependencies.
  alias: { react: resolve(web, 'node_modules/react'), 'react-dom': resolve(web, 'node_modules/react-dom') },
  bundle: true, format: 'esm', write: false, outdir: 'fixture', nodePaths: [resolve(web, 'node_modules')],
  define: { __LINGXI_INTERNAL_BUILD__: 'false', 'process.env.NODE_ENV': '"production"' } }).then(async out => ({
    '/': ['text/html; charset=utf-8', '<!doctype html><meta charset=utf-8><link rel=stylesheet href=/style.css>' +
      '<style>body{max-width:640px;margin:24px auto;font:14px system-ui;padding:8px}</style>' +
      '<main class=tw-scope></main><script type=module src=/app.js></script>'],
    '/style.css': ['text/css', out.outputFiles.find(f => f.path.endsWith('.css')).contents],
    '/app.js': ['text/javascript', out.outputFiles.find(f => f.path.endsWith('.js')).contents],
    '/resources/team-visualization/assets/team-visualization.html': ['text/html',
      await readFile(resolve(web, '../../resources/team-visualization/assets/team-visualization.html'))],
  }));

export async function saveInBrowser({ scope, visualization, perform, edit }) {
  const assets = await files;
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const writes = [];
  const controller = new AbortController();
  try {
    const page = await browser.newPage({ viewport: { width: 840, height: 790 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(30000);
    page.on('pageerror', error => console.error('Browser rendering error', error.name, error.message.slice(0, 180)));
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin || !Object.hasOwn(assets, url.pathname)) return route.abort();
      const [contentType, body] = assets[url.pathname];
      return route.fulfill({ contentType, body: typeof body === 'string' ? body : Buffer.from(body) });
    });
    await page.addInitScript(props => { if (window.top === window) window.payload = props; }, { visualization, scope });
    await page.exposeBinding('fixtureRequest', async ({ frame }, { action, request }) => {
      assert.ok(frame === page.mainFrame() && new URL(frame.url()).origin === origin);
      assert.equal(action, 'teamVisualization');
      assert.equal(request.teamId, scope.teamId);
      assert.equal(request.conversationId, scope.conversationId);
      assert.ok(['open', 'readPart', 'checkBatch', 'state', 'data'].includes(request.action));
      if (['insert', 'patch'].includes(request.request?.action)) writes.push(request);
      try { return await perform(request, controller.signal); }
      catch (error) {
        if (!controller.signal.aborted) console.error('Failed card request', request.action, request.request?.action, error.message.slice(0, 180));
        throw error;
      }
    });
    await page.goto(origin);
    console.log('Opened the published card for', edit ? 'edit' : 'insert');
    const frame = page.frameLocator('iframe');
    const total = async (value, prefix = 'Total ') => {
      try { await frame.getByText(prefix + value, { exact: true }).waitFor(); }
      catch (error) {
        for (const view of page.frames()) console.error('Test frame', (await view.locator('body').innerText()).slice(0, 240));
        throw error;
      }
    };
    await total(edit ? 53 : 32);
    if (edit) await frame.getByRole('row').filter({ hasText: '咖啡' }).getByRole('button', { name: 'Edit' }).click();
    else await frame.getByRole('button', { name: 'Add' }).click();
    const form = page.locator('.tw-record-fields');
    const amount = form.getByRole('spinbutton'), description = form.getByRole('textbox');
    const save = page.getByRole('button', { name: 'Save', exact: true });
    await form.waitFor();
    assert.ok(await save.isDisabled());
    if (edit) {
      assert.equal(await description.inputValue(), '咖啡');
      assert.equal(await amount.inputValue(), '18');
    } else await description.fill('咖啡');
    await amount.fill(edit ? '20' : '18');
    assert.equal(writes.length, 0);
    await save.click();
    await total(edit ? 55 : 50);
    assert.equal(writes.length, 1);
    const saved = writes[0];
    if (edit) assert.deepEqual(saved.request.changes, { amount: 20 });
    else assert.deepEqual(saved.request.value, { name: '咖啡', amount: 18 });
    // Remount the card in Chinese to rule out reliance on in-memory editor state.
    await page.goto(origin + '/?locale=zh-Hans');
    await total(edit ? 55 : 50, '合计 ');
    assert.equal(await frame.getByRole('button', { name: '修改', exact: true }).count(), 2);
    assert.equal(writes.length, 1);
    if (process.env.LINGXI_CARD_SCREENSHOTS) {
      const dir = resolve(process.env.LINGXI_CARD_SCREENSHOTS);
      await mkdir(dir, { recursive: true });
      await page.locator('main').screenshot({ path: resolve(dir, edit ? 'cloud-55.png' : 'cloud-50.png') });
    }
    console.log('PASS Chrome single Save and reload, two rows totaling ' + (edit ? 55 : 50));
    return saved;
  } finally {
    controller.abort();
    await browser.close();
  }
}
