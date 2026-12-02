// Run against a Vite production preview with playwright-cli run-code --filename.
async page => {
  const origin = new URL(page.url()).origin;
  const browser = page.context().browser();
  const packFile = /\/assets\/(en|zh-Hans|zh-Hant|ja|ko)\.generated-[\w-]+\.js$/;
  const assert = (ok, message) => { if (!ok) throw new Error(message); };

  async function visit(locale, run) {
    const context = await browser.newContext();
    try {
      await context.addInitScript(locale => {
        if (!localStorage.getItem('lingxi.web.locale')) localStorage.setItem('lingxi.web.locale', JSON.stringify(locale));
      }, locale);
      const tab = await context.newPage();
      tab.setDefaultTimeout(8000);
      const packs = [];
      tab.on('request', request => {
        const url = new URL(request.url());
        const pack = url.pathname.match(packFile);
        if (url.origin === origin && pack) packs.push(pack[1]);
      });
      return await run(tab, packs);
    } finally {
      await context.close();
    }
  }

  const home = await visit('zh', async (tab, packs) => {
    await tab.goto(origin);
    await tab.locator('main h1').first().waitFor();
    assert(packs.length === 0, `home requested ${packs.join(', ')}`);
    return packs;
  });
  async function checkRoute(locale, path, pack, ready) {
    return visit(locale, async (tab, packs) => {
      await tab.goto(origin + path);
      await ready(tab).waitFor();
      assert(packs.join() === pack, `${path} requested ${packs.join(', ')} for ${locale}`);
      return packs;
    });
  }
  const en = await checkRoute('en', '/teams', 'en', tab => tab.getByRole('heading', { name: 'Teams', exact: true }));
  const zh = await checkRoute('zh', '/friends', 'zh-Hans', tab => tab.getByRole('heading', { name: '好友', exact: true }));
  const inbox = await checkRoute('zh', '/inbox', 'zh-Hans', tab => tab.getByText('登录后继续对话', { exact: true }));
  const switching = await visit('en', async (tab, packs) => {
    await tab.goto(origin + '/remote');
    const before = tab.getByRole('heading', { name: 'Remote Control', exact: true });
    await before.waitFor();
    const handle = await before.elementHandle();
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const selected = /\/assets\/zh-Hans\.generated-[\w-]+\.js$/;
    await tab.route(selected, async route => {
      await held;
      await route.continue();
    });
    try {
      await Promise.all([tab.waitForRequest(selected), tab.getByRole('button', { name: '中文', exact: true }).click()]);
      assert(await before.isVisible(), 'the active page disappeared while the catalog was loading');
      assert(await tab.evaluate(() => JSON.parse(localStorage.getItem('lingxi.web.locale'))) === 'en', 'preference changed before the catalog arrived');
    } finally {
      release();
    }
    await tab.getByRole('heading', { name: '远程控制', exact: true }).waitFor();
    assert(await handle.evaluate(node => node.isConnected && node.textContent === '远程控制'), 'language switch remounted the active page');
    await tab.getByRole('button', { name: 'EN', exact: true }).click();
    await before.waitFor();
    assert(packs.join() === 'en,zh-Hans', `switch requested ${packs.join(', ')}`);
    return packs;
  });
  const retry = await visit('zh', async (tab, packs) => {
    const selected = /\/assets\/zh-Hans\.generated-[\w-]+\.js$/;
    await tab.route(selected, route => route.abort());
    await tab.goto(origin + '/teams');
    await tab.getByRole('alert').filter({ hasText: '无法加载语言包' }).waitFor();
    await tab.unroute(selected);
    await tab.getByRole('button', { name: '重试', exact: true }).click();
    await tab.getByRole('heading', { name: '团队', exact: true }).waitFor();
    assert(packs.join() === 'zh-Hans,zh-Hans', `retry requested ${packs.join(', ')}`);
    return 'PASS';
  });
  return { home, en, zh, inbox, switching, retry };
}
