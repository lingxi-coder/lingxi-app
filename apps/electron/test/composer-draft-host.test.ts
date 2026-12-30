import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { SessionRuntime } from '../src/main/bridge';
import { CH_BOOTSTRAP, CH_PROJECT_REMOVE, CH_SESSION_NEW, HostController } from '../src/main/host';
import { DiagnosticBuffer } from '../src/main/host-utils';
import { SessionRuntimeManager } from '../src/main/sessionRuntimeManager';
import { SettingsStore } from '../src/main/settings';
import {
  CH_COMPOSER_DRAFT_READ, CH_COMPOSER_DRAFT_SAVE, CH_CONVERSATION_SPACE, type OwnedConversation,
} from '../src/shared/conversationSpaces';

const content = { parts: [{ kind: 'text', text: '待发送的内容' }], images: [] };

function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'composer-host-')));
  const userData = join(root, 'settings'), project = join(root, 'project');
  mkdirSync(project);
  const start = t.mock.method(SessionRuntime.prototype, 'start', async () => {});

  // Keep the real host, IPC sender checks, registry and runtime draft map.
  // Only the native runtime and Electron process are absent in this test.
  function open(namespace = 'workspace') {
    const settings = new SettingsStore(userData);
    const manager = new SessionRuntimeManager({
      launchConfig: ref => ({ workspace: ref.projectPath, sessionId: ref.sessionId, trusted: true }),
      onFirstPromptSent: (ref, active) => {
        if (active) settings.setActiveSession(ref);
        void host.commitConversationDraft(ref);
      },
    });
    let captureDraft: Parameters<SessionRuntimeManager['registerIpc']>[0];
    manager.registerIpc = capture => { captureDraft = capture; };
    const handlers = new Map<string, (...args: any[]) => any>();
    const host = new HostController(settings, manager, new DiagnosticBuffer(), { invalidate() {} } as any, {
      handle: (channel: string, handler: (...args: any[]) => any) => { handlers.set(channel, handler); },
      removeHandler: (channel: string) => { handlers.delete(channel); },
    });
    const sender = Object.assign(new EventEmitter(), {
      mainFrame: { url: 'app://desktop/index.html' }, isDestroyed: () => false, send() {},
    });
    const event = { sender, senderFrame: sender.mainFrame };
    host.enableComposerDrafts(userData, namespace);
    host.registerWindow(sender as any, sender.mainFrame.url);
    host.registerIpc();
    const invoke = async (channel: string, ...args: unknown[]) => handlers.get(channel)!(event, ...args);
    const snapshot = async () => (await invoke(CH_BOOTSTRAP)).conversationSpaces;
    const create = async (path: string | null = null): Promise<OwnedConversation> => {
      if (path) {
        settings.addProject(path);
        await settings.conversationSpaces.addProject(path, settings.conversationSpaces.activeMode);
      }
      return (await invoke(CH_SESSION_NEW, path)).activeSession;
    };
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await host.flushConversationSpaces();
      await host.dispose();
      await manager.dispose();
    };
    t.after(close);
    return { settings, manager, host, invoke, snapshot, create, close,
      dispatch: (id: string, scope: string) => captureDraft!(id, scope)! };
  }
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { project, start, open, userData };
}

test('a fresh host discovers the original UUID and selection without starting an engine', async t => {
  const { open, start } = fixture(t);
  const first = open();
  const owner = await first.create();
  const scope = (await first.snapshot()).composer.scope;
  await first.invoke(CH_COMPOSER_DRAFT_SAVE, scope, owner.sessionId, content);
  await first.close();
  const calls = start.mock.callCount();

  const second = open();
  const spaces = await second.snapshot();
  assert.deepEqual(spaces.composer.entries, [{ sessionId: owner.sessionId, preview: '待发送的内容' }]);
  assert.deepEqual(spaces.navigation.chat.session, owner);
  assert.deepEqual(spaces.drafts, [owner]);
  assert.equal(second.manager.hasOwnedDraft(owner), true);
  assert.deepEqual(await second.invoke(CH_COMPOSER_DRAFT_READ, spaces.composer.scope, owner.sessionId), content);
  assert.equal(start.mock.callCount(), calls);
  assert.equal(second.manager.size, 0);
  await second.invoke(CH_COMPOSER_DRAFT_SAVE, spaces.composer.scope, owner.sessionId, null);
  await second.close();
  const third = open();
  assert.deepEqual((await third.snapshot()).composer.entries, []);
  assert.equal(third.manager.hasOwnedDraft(owner), false);
});

test('cold navigation restores the selected Code draft and switching back reopens the same Chat draft', async t => {
  const { open } = fixture(t);
  const first = open();
  const chat = await first.create();
  const scope = (await first.snapshot()).composer.scope;
  await first.invoke(CH_COMPOSER_DRAFT_SAVE, scope, chat.sessionId, content);
  const code = (await first.invoke(CH_CONVERSATION_SPACE, 'code')).activeSession;
  const codeContent = { parts: [{ kind: 'text', text: '检查文件' }], images: [] };
  await first.invoke(CH_COMPOSER_DRAFT_SAVE, scope, code.sessionId, codeContent);
  await first.close();

  const second = open();
  const restoring = second.host.restoreConversationNavigation();
  assert.deepEqual(second.settings.getPublic().activeSession, code, 'early typing sees the selected owner before startup finishes');
  await restoring;
  assert.deepEqual(second.settings.getPublic().activeSession, code);
  assert.equal(second.manager.size, 1);
  const fresh = (await second.snapshot()).composer.scope;
  assert.deepEqual(await second.invoke(CH_COMPOSER_DRAFT_READ, fresh, code.sessionId), codeContent);
  const back = await second.invoke(CH_CONVERSATION_SPACE, 'chat');
  assert.deepEqual(back.activeSession, chat);
  assert.deepEqual(await second.invoke(CH_COMPOSER_DRAFT_READ, fresh, chat.sessionId), content);
});

test('stale scope and unknown owners cannot read or overwrite a draft across host restarts', async t => {
  const { open } = fixture(t);
  const first = open();
  const owner = await first.create();
  const scope = (await first.snapshot()).composer.scope;
  await first.invoke(CH_COMPOSER_DRAFT_SAVE, scope, owner.sessionId, content);
  await first.close();
  const other = open('another-workspace');
  assert.deepEqual((await other.snapshot()).composer.entries, []);
  assert.equal(other.manager.hasOwnedDraft(owner), false);
  await other.close();

  const second = open();
  const fresh = (await second.snapshot()).composer.scope;
  const missing = '11111111-2222-4333-8444-555555555555';
  await assert.rejects(second.invoke(CH_COMPOSER_DRAFT_SAVE, scope, owner.sessionId, null));
  await assert.rejects(second.invoke(CH_COMPOSER_DRAFT_READ, scope, owner.sessionId));
  await assert.rejects(second.invoke(CH_COMPOSER_DRAFT_SAVE, fresh, missing, content));
  await assert.rejects(second.invoke(CH_COMPOSER_DRAFT_READ, fresh, missing));
  assert.deepEqual(await second.invoke(CH_COMPOSER_DRAFT_READ, fresh, owner.sessionId), content);
});

test('a login change and locked account revoke the previous renderer scope', async t => {
  const { open } = fixture(t);
  const f = open();
  const owner = await f.create();
  let account: { user: { uid: string }; storageLocked?: boolean } = { user: { uid: 'first' } };
  let changed!: (state: typeof account) => void;
  f.host.attachAccount({
    snapshot: () => account,
    onChanged: (listener: typeof changed) => { changed = listener; return () => {}; },
    dispose() {},
  } as any);
  changed(account);
  const original = (await f.snapshot()).composer.scope;
  await f.invoke(CH_COMPOSER_DRAFT_SAVE, original, owner.sessionId, content);
  account = { user: { uid: 'second' } };
  changed(account);
  const snapshot = await f.snapshot();
  const other = snapshot.composer;
  assert.deepEqual(other.entries, []);
  assert.ok(!snapshot.drafts.some((draft: OwnedConversation) => draft.sessionId === owner.sessionId));
  assert.notEqual(snapshot.navigation.chat.session?.sessionId, owner.sessionId);
  await assert.rejects(f.invoke(CH_COMPOSER_DRAFT_READ, other.scope, owner.sessionId));
  await assert.rejects(f.invoke(CH_COMPOSER_DRAFT_SAVE, other.scope, owner.sessionId, content));
  assert.throws(() => f.dispatch(owner.sessionId, original));
  await assert.rejects(f.invoke(CH_COMPOSER_DRAFT_SAVE, original, owner.sessionId, null));
  account = { user: { uid: 'first' }, storageLocked: true };
  changed(account);
  assert.deepEqual((await f.snapshot()).composer.entries, []);
  await assert.rejects(f.invoke(CH_COMPOSER_DRAFT_READ, original, owner.sessionId));
  account = { user: { uid: 'first' } };
  changed(account);
  const fresh = (await f.snapshot()).composer.scope;
  assert.notEqual(fresh, original);
  assert.deepEqual(await f.invoke(CH_COMPOSER_DRAFT_READ, fresh, owner.sessionId), content);
});

test('a saved draft cannot be read by a different registered owner with the same UUID', async t => {
  const { open, userData } = fixture(t);
  const first = open();
  const owner = await first.create();
  await first.invoke(CH_COMPOSER_DRAFT_SAVE, (await first.snapshot()).composer.scope, owner.sessionId, content);
  await first.close();
  const file = join(userData, 'conversation-spaces.v2.json');
  const registry = JSON.parse(readFileSync(file, 'utf8'));
  registry.sessions[0].mode = 'code';
  writeFileSync(file, JSON.stringify(registry));
  const second = open();
  const spaces = await second.snapshot();
  assert.deepEqual(spaces.composer.entries, []);
  assert.equal(second.manager.hasOwnedDraft(owner), false);
  assert.equal(await second.invoke(CH_COMPOSER_DRAFT_READ, spaces.composer.scope, owner.sessionId), null);
});

test('closing the renderer before the send acknowledgement cannot resurrect an accepted draft', async t => {
  const { open } = fixture(t);
  const first = open();
  const owner = await first.create();
  const scope = (await first.snapshot()).composer.scope;
  await first.invoke(CH_COMPOSER_DRAFT_SAVE, scope, owner.sessionId, content);
  const delivered = first.dispatch(owner.sessionId, scope);
  assert.equal((first.manager as any).runtimeOptions(owner).onFirstPromptSent(), true);
  delivered();
  await first.close();
  assert.deepEqual((await open().snapshot()).composer.entries, []);
});

test('a main process acknowledgement cannot remove a second edit with the same text', async t => {
  const { open } = fixture(t);
  const first = open();
  const owner = await first.create();
  const scope = (await first.snapshot()).composer.scope;
  await first.invoke(CH_COMPOSER_DRAFT_SAVE, scope, owner.sessionId, content);
  const delivered = first.dispatch(owner.sessionId, scope);
  await first.invoke(CH_COMPOSER_DRAFT_SAVE, scope, owner.sessionId, content);
  assert.equal((first.manager as any).runtimeOptions(owner).onFirstPromptSent(), true);
  delivered();
  await first.close();
  const second = open();
  const spaces = await second.snapshot();
  assert.deepEqual(spaces.drafts, []);
  assert.deepEqual(await second.invoke(CH_COMPOSER_DRAFT_READ, spaces.composer.scope, owner.sessionId), content);
});

test('first prompt and renderer acknowledgement retire a sent draft permanently', async t => {
  const { open } = fixture(t);
  const first = open();
  const owner = await first.create();
  const scope = (await first.snapshot()).composer.scope;
  await first.invoke(CH_COMPOSER_DRAFT_SAVE, scope, owner.sessionId, content);
  const callbacks = (first.manager as any).runtimeOptions(owner);
  assert.equal(callbacks.onFirstPromptSent(), true);
  await first.invoke(CH_COMPOSER_DRAFT_SAVE, scope, owner.sessionId, null);
  await first.close();
  const second = open();
  assert.deepEqual((await second.snapshot()).composer.entries, []);
  assert.equal(second.manager.hasOwnedDraft(owner), false);
});

test('a follow-up on an existing conversation restores its content without claiming a new session', async t => {
  const { open } = fixture(t);
  const first = open();
  const owner = await first.create();
  const scope = (await first.snapshot()).composer.scope;
  assert.equal((first.manager as any).runtimeOptions(owner).onFirstPromptSent(), true);
  await first.invoke(CH_COMPOSER_DRAFT_SAVE, scope, owner.sessionId, content);
  await first.close();
  const second = open();
  const spaces = await second.snapshot();
  assert.equal(second.manager.hasOwnedDraft(owner), false);
  assert.deepEqual(spaces.drafts, []);
  assert.deepEqual(await second.invoke(CH_COMPOSER_DRAFT_READ, spaces.composer.scope, owner.sessionId), content);
});

test('removing a project and adding it back cannot resurrect its draft', async t => {
  const { open, project } = fixture(t);
  const first = open();
  const owner = await first.create(project);
  const scope = (await first.snapshot()).composer.scope;
  await first.invoke(CH_COMPOSER_DRAFT_SAVE, scope, owner.sessionId, content);
  await first.invoke(CH_PROJECT_REMOVE, project);
  first.settings.addProject(project);
  await first.settings.conversationSpaces.addProject(project, 'chat');
  await first.close();
  const second = open();
  assert.deepEqual((await second.snapshot()).composer.entries, []);
  assert.equal(second.manager.hasOwnedDraft(owner), false);
});

test('removing a shared project from Code preserves only its Chat draft after restart', async t => {
  const { open, project } = fixture(t);
  const first = open();
  const chat = await first.create(project);
  const scope = (await first.snapshot()).composer.scope;
  await first.invoke(CH_COMPOSER_DRAFT_SAVE, scope, chat.sessionId, content);
  await first.invoke(CH_CONVERSATION_SPACE, 'code');
  const code = await first.create(project);
  await first.invoke(CH_COMPOSER_DRAFT_SAVE, scope, code.sessionId, content);
  await first.invoke(CH_PROJECT_REMOVE, project);
  await assert.rejects(first.invoke(CH_COMPOSER_DRAFT_SAVE, scope, code.sessionId, content));
  await first.settings.conversationSpaces.addProject(project, 'code');
  await first.close();
  const second = open();
  assert.deepEqual((await second.snapshot()).composer.entries, [{ sessionId: chat.sessionId, preview: '待发送的内容' }]);
  assert.equal(second.manager.hasOwnedDraft(chat), true);
  assert.equal(second.manager.hasOwnedDraft(code), false);
});
