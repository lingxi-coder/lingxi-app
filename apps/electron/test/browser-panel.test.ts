import { randomUUID, createHash } from 'node:crypto';
import { browserOwner } from '../src/main/sessionIdentity.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BrowserIntegration } from '../src/main/browserIntegration.js';
import type { ComputerDevicePolicy } from '../src/shared/computerSettings.js';
import { isPanelCommand, type PanelCommand } from '../src/shared/browserPanel.js';

test('panel accepts only bounded user input on a specific document', () => {
  assert.equal(isPanelCommand({ action: 'click', document: '1:d', x: 0, y: 0 }), true);
  for (const cmd of [
    null,
    { action: 'cdp' },
    { action: 'release' },
    { action: 'release', lease: randomUUID(), noteDocument: '' },
    { action: 'type', document: 'old', text: 'test', x: 0, y: 1 },
    { action: 'type', text: 'test' },
    { action: 'pick', x: 960, y: 0, document: '1:d' },
    { action: 'scroll', x: 1, y: 1, delta: Infinity, document: '1:d' },
    { action: 'type', text: 'x'.repeat(65537), document: '1:d' },
  ])
    assert.equal(isPanelCommand(cmd), false);
});

test(
  'shared Chrome: site approval, takeover, same document handback and annotation',
  { skip: process.env.LINGXI_PANEL_SMOKE !== '1' },
  async () => {
    let forbiddenHits = 0;
    const site = createServer((req, res) => {
      if (req.url === '/forbidden') forbiddenHits++;
      if (req.url === '/nested') {
        res.setHeader('Content-Type', 'text/html');
        res.end('<iframe src="' + url.replace('127.0.0.1', 'localhost') + '/forbidden"></iframe>');
        return;
      }
      res.setHeader('Content-Type', 'text/html');
      res.end('<input id="postal" oninput="document.querySelector(\'p\').textContent=this.value"><p>Checkout</p>');
    });
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + (site.address() as { port: number }).port;
    const root = mkdtempSync(join(tmpdir(), 'lx-panel-'));
    const policy: ComputerDevicePolicy = {
      enabled: true,
      revision: '1',
      apps: [],
      browser: {
        selectedBrowser: 'chrome',
        history: 'deny',
        defaultBrowsing: 'ask',
        defaultDownloads: 'deny',
        sites: [],
        fullCdp: false,
        siteTools: false,
      },
    };
    const service = new BrowserIntegration({
      policy: () => policy,
      descriptorPath: join(root, 'descriptor'),
      nativeHostPath: join(root, 'host'),
      nativeMessagingRoot: root,
      bridgeExecutable: process.execPath,
      extensionDirectory: root,
    });
    const session = randomUUID();
    const owner = browserOwner(session);
    const runtimeOwner = createHash('sha256')
      .update('sess:' + session + ':main')
      .digest('hex');
    const instance = ':sess:' + randomUUID();
    const panel = async (cmd: PanelCommand) => (await service.panel(owner, cmd, () => {}))!;
    try {
      const legacy = await service.start();
      const transport = service.openRuntime(owner);
      const agent = JSON.parse(readFileSync(transport.path, 'utf8'));
      const other = service.openRuntime('b'.repeat(64));
      const foreign = JSON.parse(readFileSync(other.path, 'utf8'));
      const call = async (action: string, args = {}, id = runtimeOwner, auth = agent) =>
        (await (
          await fetch(auth.url + '/agent', {
            method: 'POST',
            headers: { authorization: 'Bearer ' + auth.token },
            body: JSON.stringify({ sessionId: id + instance, action, ...args }),
          })
        ).json()) as any;
      await panel({ action: 'open' });
      assert.equal((await call('status')).result.connected, true);
      assert.equal((await call('status', {}, 'b'.repeat(64), foreign)).result.connected, false);
      for (const auth of [legacy, foreign]) assert.match((await call('tabs', {}, runtimeOwner, auth)).error, /identity/);
      assert.match((await call('tabs', { sessionId: owner + ':sess:invalid' })).error, /identity/);
      assert.match((await call('tabs', {}, 'b'.repeat(64))).error, /identity/);
      await assert.rejects(panel({ action: 'navigate', url: 'file:///tmp' }));
      const first = (await panel({ action: 'navigate', url })).approval!;
      assert.equal(first.origin, url);
      await assert.rejects(panel({ action: 'navigate', url: url + '/other', approvalToken: first.token }), /expired/);
      const approvalToken = (await panel({ action: 'navigate', url })).approval!.token;
      await panel({ action: 'navigate', url, approvalToken });
      await assert.rejects(panel({ action: 'navigate', url, approvalToken }), /expired/);
      const { tabId, document: initialDocument, jpeg } = await panel({ action: 'frame' });
      assert.ok(initialDocument && jpeg?.startsWith('/9j'));
      assert.equal((await call('tabs')).result.tabs[0].id, tabId);
      assert.match(JSON.stringify(await call('read_page', { tabId })), /textbox/);
      assert.ok((await call('screenshot', { tabId })).result.image);
      const waiting = call('computer', { tabId, operation: 'wait', duration: 8 });
      const queued = call('type', { tabId, text: 'STALE' });
      await new Promise((resolve) => setTimeout(resolve, 150));
      const start = Date.now();
      const { document, lease } = await panel({ action: 'take' });
      assert.ok(lease && document && document !== initialDocument);
      assert.ok((await queued).error);
      assert.ok(Date.now() - start < 3000);
      assert.ok((await waiting).error);
      assert.match((await call('type', { tabId, text: 'blocked' })).error, /taken control/);
      const args = { document, x: 25, y: 16 };
      await panel({ action: 'click', ...args });
      await panel({ action: 'type', document, text: '94105' });
      const { note } = await panel({ action: 'pick', ...args });
      assert.equal(note?.selector, '#postal');
      assert.ok(!JSON.stringify(note).includes('94105'));
      await assert.rejects(panel({ action: 'release', lease, noteDocument: initialDocument }), /Page changed/);
      await panel({ action: 'release', lease, noteDocument: document });
      assert.match((await call('click', { x: 25, y: 16, tabId })).error, /fresh screenshot/);
      await assert.rejects(panel({ action: 'click', ...args }));
      assert.match(JSON.stringify(await call('get_page_text', { tabId })), /94105/);
      assert.equal((await call('type', { tabId, text: '6' })).result.ok, true);
      assert.match(JSON.stringify(await call('get_page_text', { tabId })), /941056/);
      const secondOwner = 'b'.repeat(64);
      const sibling = async (cmd: PanelCommand) => (await service.panel(secondOwner, cmd, () => {}))!;
      await sibling({ action: 'open' });
      const challenge = (await sibling({ action: 'navigate', url })).approval!;
      assert.ok(challenge && challenge.token !== approvalToken);
      await sibling({ action: 'navigate', url, approvalToken: challenge.token });
      const siblingTab = (await sibling({ action: 'frame' })).tabId;
      assert.match(JSON.stringify(await call('get_page_text', { tabId: siblingTab }, secondOwner, foreign)), /Checkout/);
      assert.ok((await call('get_page_text', { tabId }, secondOwner, foreign)).error);
      const siblingControl = await sibling({ action: 'take' });
      await sibling({ action: 'navigate', url: url + '/new-page' });
      await assert.rejects(sibling({ action: 'click', document: siblingControl.document!, x: 25, y: 16 }), /current page/);
      await assert.rejects(
        sibling({ action: 'release', lease: siblingControl.lease!, noteDocument: siblingControl.document! }),
        /Page changed/,
      );
      assert.match(JSON.stringify(await call('get_page_text', { tabId })), /941056/);
      await sibling({ action: 'navigate', url: url + '/nested' });
      for (let i = 0; i < 20 && !(await sibling({ action: 'frame' })).blocked; i++)
        await new Promise((resolve) => setTimeout(resolve, 50));
      assert.match((await sibling({ action: 'frame' })).blocked ?? '', /blocked/);
      assert.equal(forbiddenHits, 0);
      await sibling({ action: 'close' });
      const second = (await call('tabs_create_mcp')).result.tabId;
      assert.notEqual(second, tabId);
      assert.equal((await call('tabs')).result.tabs[0].id, second);
      assert.equal((await call('navigate', { tabId: second, url: url + '/ai' })).result.url, url + '/ai');
      assert.equal((await panel({ action: 'frame' })).tabs.find((t) => t.id === second)?.url, url + '/ai');
      const secondLease = (await panel({ action: 'take' })).lease!;
      await assert.rejects(panel({ action: 'release', lease }), /Control changed/);
      await assert.rejects(panel({ action: 'click', ...args }), /current page/);
      await panel({ action: 'release', lease: secondLease });
      assert.equal((await panel({ action: 'frame' })).tabId, second);
      await panel({ action: 'remove', tabId: second });
      assert.equal((await panel({ action: 'frame' })).document, initialDocument);
      await panel({ action: 'close' });
      assert.match((await call('type', { text: 'late' })).error, /closed/);
      assert.equal((await call('status')).result.connected, false);
      await panel({ action: 'open' });
      const oldTabApproval = await call('navigate', { url });
      await panel({ action: 'new' });
      assert.match(
        (await call('navigate', { url, approved: true, approvalNonce: oldTabApproval.approval.nonce })).error,
        /expired/,
      );
      const stale = await call('navigate', { url });
      const thirdLease = (await panel({ action: 'take' })).lease!;
      await panel({ action: 'release', lease: thirdLease });
      assert.match((await call('navigate', { url, approved: true, approvalNonce: stale.approval.nonce })).error, /expired/);
      const pending = await call('navigate', { url });
      assert.ok(pending.approval.nonce);
      assert.equal(
        (await call('navigate', { url, approved: true, approvalNonce: pending.approval.nonce })).result.url,
        url + '/',
      );
      for (const action of ['history', 'download', 'site_tools', 'cdp', 'read_console_messages', 'resize_window'])
        assert.match((await call(action)).error, /Unsupported/);
      transport.dispose();
      assert.equal(existsSync(transport.path), false);
      assert.ok((await call('tabs')).error);
      service.policyChanged();
      await assert.rejects(panel({ action: 'frame' }));
    } finally {
      await service.close();
      site.closeAllConnections();
      site.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
