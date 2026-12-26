import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// node:test isolates this file. Load the production policy before importing
// either host or renderer modules, exactly as Electron's bundler does.
Object.assign(globalThis, { __LINGXI_INTERNAL_BUILD__: false, React });

test('direct authoring IPC cannot open, create, recover or select app folders and leaves the project intact', async t => {
  const { desktopFeatures } = await import('../src/shared/releaseFeatures');
  assert.equal(desktopFeatures.localApps, false);
  const { HostController, CH_SESSION_NEW, CH_SESSION_OPEN } = await import('../src/main/host');
  const { SettingsStore } = await import('../src/main/settings');
  const { DiagnosticBuffer } = await import('../src/main/host-utils');
  const { CH_PROJECT_APPS_DEFAULT, CH_PROJECT_FOLDER_PICK } = await import('../src/shared/projectCreation');
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'lingxi-release-host-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  mkdirSync(project);
  const source = join(project, 'lingxi-app.json');
  writeFileSync(source, '{"name":"Saved app"}');
  const settings = new SettingsStore(join(root, 'settings'));
  settings.addProject(project);
  await settings.conversationSpaces.setMode('code');
  const before = settings.getPublic();
  const handlers = new Map<string, (...args: any[]) => any>();
  const ipc = { handle: (name: string, callback: (...args: any[]) => any) => handlers.set(name, callback),
    removeHandler: (name: string) => handlers.delete(name) };
  const host = new HostController(settings, { registerIpc() {}, registerWindow() {} } as never, new DiagnosticBuffer(),
    { productPaths: () => assert.fail('app directory queried') } as never, ipc as never);
  const sender = Object.assign(new EventEmitter(), { mainFrame: { url: 'app://desktop/index.html' }, isDestroyed: () => false, send() {} });
  const event = { sender, senderFrame: sender.mainFrame };
  host.registerWindow(sender as never, sender.mainFrame.url);
  host.registerIpc();
  try {
    const sessionId = '11111111-2222-4333-8444-555555555555';
    assert.equal(handlers.has(CH_PROJECT_APPS_DEFAULT), false);
    await assert.rejects(handlers.get(CH_PROJECT_FOLDER_PICK)!(event, 'local-app'), /LOCAL_APP_UNAVAILABLE/);
    for (const purpose of [{ kind: 'local-app', intent: { name: 'Recipe', setCurrent: false } }, { kind: 'recover-local-app', requestId: sessionId }]) {
      await assert.rejects(handlers.get(CH_SESSION_NEW)!(event, project, undefined, purpose), /LOCAL_APP_UNAVAILABLE/);
    }
    await assert.rejects(handlers.get(CH_SESSION_OPEN)!(event, project, sessionId, undefined, 'code', 'a' + 'a'.repeat(32), 4), /LOCAL_APP_UNAVAILABLE/);
    assert.deepEqual(settings.getPublic(), before);
    assert.equal(readFileSync(source, 'utf8'), '{"name":"Saved app"}');
  } finally { await host.dispose(); }
});

test('historical application cards preserve their name and summary without a launch control', async () => {
  const { LocalAppCard } = await import('../src/renderer/components/LocalApps');
  const { Theme } = await import('../src/renderer/theme/ThemeContext');
  const { tokens } = await import('../src/renderer/theme/tokens');
  const item = { tool: 'LocalApp', status: 'done', nativeOutput: {
    action: 'publish', id: 'a' + 'a'.repeat(32), name: 'Preserved recipe', summary: 'History retained', revision: 3,
  } };
  const html = renderToStaticMarkup(React.createElement(Theme.Provider, { value: tokens(true) },
    React.createElement(LocalAppCard, { item: item as never })));
  assert.match(html, /Preserved recipe/);
  assert.match(html, /History retained/);
  assert.match(html, /role="status"/);
  assert.doesNotMatch(html, /<button/);
});

test('application and management links stop before delivery, while Bot market handoffs stay available', async () => {
  const { DeepLinkQueue } = await import('../src/main/deepLinkQueue');
  const queue = new DeepLinkQueue();
  for (const url of ['lingxi://apps/legacy', 'lingxi://market/app-id', 'https://lingxios.net/open/market/app-id', 'lingxi://settings/datasets']) {
    assert.throws(() => queue.enqueue(url), { code: 'unsupported' });
    assert.equal(queue.hasPending, false);
  }
  assert.equal(queue.enqueue('lingxi://market/bot/bot-id')?.target.route, 'market/bot/bot-id');
});
