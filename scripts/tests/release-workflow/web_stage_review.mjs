import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

export async function runStageReview({ origin, teamId, conversationId, cardTitle, channelLabel, login,
  note, message, postgres = false, screenshotPath }) {
  assert.match(origin, /^https:\/\/lx-release-qa-[a-f0-9]{7,12}\.web\.app$/u);
  assert.match(teamId, /^team_(mobile|sched)_[a-f0-9]{7,12}$/u);
  assert.match(conversationId, /^chan_(mobile|sched)_[a-f0-9]{7,12}$/u);
  assert.match(login.email, /^lingxi-(release|schedule)-[a-f0-9]{7,12}-(owner|member)@example\.test$/u);
  const teamUrl = new URL('/teams', origin);
  teamUrl.searchParams.set('team', teamId);
  teamUrl.searchParams.set('chat', conversationId);
  const require = createRequire(import.meta.url);
  const { chromium } = require(process.env.LINGXI_QA_PLAYWRIGHT_MODULE ?? 'playwright');
  const chrome = process.env.LINGXI_QA_CHROME;
  const browser = await chromium.launch({ headless: true, ...(chrome ? { executablePath: chrome } : {}) });
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1360, height: 900 } });
  const patches = new Map();

  const bodyFor = request => request.url() === origin + '/v1/teams/visualizations' && request.method() === 'POST'
    ? request.postDataJSON() : undefined;
  const isPatch = body => body?.action === 'data' && body?.request?.action === 'patch';
  try {
    page.setDefaultTimeout(30_000);
    page.on('request', request => {
      const body = bodyFor(request);
      if (!isPatch(body) || (message && body.message !== message)) return;
      const updates = patches.get(body.alias) ?? [];
      updates.push({ action: body.action, alias: body.alias, operation: body.operation, request: body.request });
      patches.set(body.alias, updates);
    });
    page.on('response', response => {
      const body = bodyFor(response.request());
      if (body && (!message || message === body.message)) {
        console.log('Stage visualization', body.action, body.request?.action ?? '', response.status());
      }
    });
    await page.goto(teamUrl.href);
    await page.locator('form.login-form input[type=email]').fill(login.email);
    await page.locator('form.login-form input[type=password]').fill(login.password);
    await page.locator('form.login-form button').click();
    await page.getByRole('button', { name: channelLabel }).click();
    const card = page.locator('.tw-visualization').filter({ has: page.getByText(cardTitle, { exact: true }) }).first();
    await card.scrollIntoViewIfNeeded();
    if (postgres) await card.getByRole('button', { name: /^(Expand|展开)$/u }).click();
    const report = card.frameLocator('iframe.tw-visualization-frame');
    await report.locator('#review-note').fill(note);
    const confirmation = /^(Confirm data changes|确认数据更改)$/u;
    const dialog = card.getByRole('dialog', { name: confirmation });
    const destinations = [['reviewDataset', 'Save to Dataset']];
    if (postgres) destinations.push(['orderDatabase', 'Save to PostgreSQL']);

    for (const [alias, button] of destinations) {
      const save = report.getByRole('button', { name: button, exact: true });
      await save.click();
      await dialog.getByText(alias + ' · order_7', { exact: true }).waitFor({ state: 'visible' });
      await dialog.getByRole('button', { name: /^(Cancel|取消)$/u }).click();
      await report.getByText('Review cancelled', { exact: true }).waitFor({ state: 'visible' });
      assert.equal(patches.has(alias), false, alias + ' sent a patch after cancellation');

      await save.click();
      await dialog.getByText(alias + ' · order_7', { exact: true }).waitFor({ state: 'visible' });
      const response = page.waitForResponse(reply => {
        const body = bodyFor(reply.request());
        return isPatch(body) && body.alias === alias && (!message || body.message === message);
      });
      await dialog.getByRole('button', { name: /^(Apply changes|提交更改)$/u }).click();
      assert.ok((await response).ok(), alias + ' write request was rejected');
      const outcome = alias === 'orderDatabase' ? /^(Review saved|Waiting for Local App)$/u : 'Review saved';
      await report.getByText(outcome, { exact: true }).waitFor({ state: 'visible' });
      assert.equal(patches.get(alias)?.length, 1);
      assert.equal(patches.get(alias)[0].request.changes.review_note, note);
      console.log('Stage Web Release', alias, 'cancellation sent no patch; confirmation sent one patch');
    }
    if (screenshotPath) await page.screenshot({ path: screenshotPath });
    return Object.fromEntries([...patches].map(([alias, responses]) => [alias, responses[0]]));
  } catch (error) {
    const frames = page.locator('iframe.tw-visualization-frame');
    const frameCount = await frames.count();
    if (frameCount) {
      console.log('Stage visualization frames', frameCount, 'first frame loading', await frames.first().getAttribute('aria-busy'));
      if (screenshotPath) await page.screenshot({ path: screenshotPath.replace(/\.png$/u, '-failed.png') });
    }
    throw error;
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [accountsFile, fixtureFile, screenshotPath] = process.argv.slice(2);
  assert.ok(accountsFile && fixtureFile);
  assert.equal(statSync(accountsFile).mode & 0o077, 0);
  const accountConfig = JSON.parse(readFileSync(accountsFile, 'utf8'));
  assert.equal(accountConfig.project, 'lxi-data-https-stg-261119-e3d7');
  assert.match(accountConfig.run, /^[a-f0-9]{7,12}$/u);
  const { owner } = accountConfig.accounts;
  assert.equal(owner.uid, 'release_qa_' + accountConfig.run + '_owner');
  const fixture = JSON.parse(readFileSync(fixtureFile, 'utf8'));
  assert.match(fixture.teamId, /^team_mobile_[0-9a-f]{12}$/u);
  assert.match(fixture.conversationId, /^chan_mobile_[0-9a-f]{12}$/u);
  await runStageReview({ origin: 'https://lx-release-qa-' + accountConfig.run + '.web.app',
    teamId: fixture.teamId, conversationId: fixture.conversationId, cardTitle: 'QA order review report',
    channelLabel: /^Mobile reports(?:\s|$)/u, login: owner, note: 'web-release-reviewed', screenshotPath });
}
