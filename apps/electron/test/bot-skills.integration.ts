/** Run explicitly with LINGXI_BRIDGE_SERVER_BIN pointing at a freshly built bridge-server. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BotService } from '../src/main/bots/service.js';
import { ProjectSessionCatalog } from '../src/main/session-catalog.js';
import { SessionRuntimeManager } from '../src/main/sessionRuntimeManager.js';
import { DiagnosticBuffer } from '../src/main/host-utils.js';
import { botFixture } from './bot-helpers.js';

test('an isolated Bot gets its own model-facing skill set across live template changes', { timeout: 120_000 }, async t => {
  const serverBin = process.env.LINGXI_BRIDGE_SERVER_BIN;
  assert.ok(serverBin, 'Set LINGXI_BRIDGE_SERVER_BIN to the test build');
  const f = botFixture(t);
  const catalogs: ProjectSessionCatalog[] = [];
  const warnings: string[] = [];
  const diagnostics = new DiagnosticBuffer();
  // Run with the Desktop's process-local credential policy and no account material.
  symlinkSync(dirname(serverBin), join(f.root, 'bin'), 'dir');
  const manager: SessionRuntimeManager = new SessionRuntimeManager({
    isPackaged: true, resourcesPath: f.root, diagnostics, bridgeRoot: join(f.root, 'bridge'), lockfileTimeoutMs: 45_000,
    launchConfig: ref => ({ workspace: ref.projectPath, trusted: true }),
    workspaceSettings: (path, ref) => service.launchSettings(path, ref.sessionId),
  });
  const service = new BotService({
    store: f.store, runtimes: manager, sandbox: () => ({ available: true }),
    warn: message => warnings.push(message),
    catalogFor: configHome => {
      const catalog = new ProjectSessionCatalog({ configHome, serverBin });
      catalogs.push(catalog);
      return catalog;
    },
  });
  try {
    const folder = f.folder('project');
    const one = service.create({ name: 'Test 1', workspaces: [{ path: folder, mode: 'read' }], sandbox: { enabled: false, allowedDomains: [] } });
    const two = service.create({ name: 'Test 2', sandbox: { enabled: false, allowedDomains: [] } });
    for (const [root, name] of [[f.store.homeDir(one.bot_id), 'bot-notes'], [join(folder, '.lingxi'), 'folder-notes'],
      [f.defaultConfigHome, 'private-owner-only']] as const) {
      const path = join(root, 'skills', name);
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, 'SKILL.md'), '---\ndescription: Summarize notes\nsession-modes: chat, code\n---\nPrivate test content.');
    }
    const preview = await service.skillCatalog(one.bot_id);
    assert.equal(preview.sessions, 0);
    assert.ok(preview.entries.some(entry => entry.name === 'bot-notes'));
    assert.ok(preview.entries.some(entry => entry.name === 'folder-notes'));
    assert.ok(preview.entries.every(entry => !entry.loaded && entry.name !== 'private-owner-only'));
    assert.equal(manager.size, 0);
    const chat = await service.openSession(one.bot_id);
    let sessions = 1;
    const loaded = async () => {
      const catalog = await service.skillCatalog(one.bot_id);
      assert.equal(catalog.incomplete, false, JSON.stringify(warnings));
      assert.equal(catalog.sessions, sessions, JSON.stringify(warnings));
      assert.equal(manager.get(chat.sessionId)?.sessionMode, 'code');
      return catalog.entries.filter(row => row.loaded).map(row => row.name);
    };
    const code = await loaded();
    assert.ok(code.includes('simplify') && code.includes('local-app') && code.includes('bot-notes'));
    assert.ok(!code.includes('folder-notes'), 'a directory grant alone does not activate project skills');
    assert.ok(!code.includes('private-owner-only'));
    await service.openSession(one.bot_id, undefined, undefined, true, one.workspaces[0]!.id);
    sessions = 2;
    const both = await service.skillCatalog(one.bot_id);
    assert.equal(both.sessions, 2);
    if (process.env.LINGXI_BOT_SETTINGS_SHOTS) {
      writeFileSync(join(process.env.LINGXI_BOT_SETTINGS_SHOTS, 'skills-live.json'), JSON.stringify(both));
    }
    assert.equal(both.entries.find(row => row.name === 'folder-notes')?.loaded, 1);
    assert.equal(both.entries.find(row => row.name === 'bot-notes')?.loaded, 2);
    const updated = await service.update(one.bot_id, one.revision, { skillProfile: { mode: 'chat' } });
    await service.settled();
    const chatNames = await loaded();
    assert.ok(chatNames.includes('bot-notes') && chatNames.includes('document-authoring'));
    assert.ok(!chatNames.includes('simplify') && !chatNames.includes('local-app'));
    const custom = await service.update(one.bot_id, updated.revision, { skillProfile: { mode: 'custom', enabled: ['bot-notes', 'simplify'] } });
    await service.settled();
    assert.deepEqual(await loaded(), ['bot-notes', 'simplify']);
    await service.update(one.bot_id, custom.revision, { skillProfile: { mode: 'custom', enabled: [] } });
    await service.settled();
    assert.deepEqual(await loaded(), []);
    assert.equal(service.get(two.bot_id).skillProfile, undefined);
    assert.ok(!(await service.skillCatalog(two.bot_id)).entries.some(entry => entry.name === 'bot-notes'));
    t.diagnostic(`Loadable: ${preview.entries.length}. Code: ${code.length}. Chat: ${chatNames.length}. Custom: 2 then 0.`);
  } catch (error) {
    for (const row of diagnostics.snapshot().slice(-10)) t.diagnostic(row.message);
    throw error;
  } finally {
    await manager.dispose();
    await Promise.all(catalogs.map(catalog => catalog.dispose()));
  }
});
