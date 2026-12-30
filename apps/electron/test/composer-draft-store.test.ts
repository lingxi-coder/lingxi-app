import assert from 'node:assert/strict';
import {
  copyFileSync, linkSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync,
  rmSync, statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ComposerDraftStore } from '../src/main/composerDraftStore.js';
import type { ComposerDraftContent } from '../src/shared/composerDraft.js';
import type { OwnedConversation } from '../src/shared/conversationSpaces.js';

const scope = 'user@example.com/../../workspace';
const message = (text: string): ComposerDraftContent => ({ parts: [{ kind: 'text', text }], images: [] });

function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'composer-drafts-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const userData = join(root, 'userData');
  const reopen = () => new ComposerDraftStore(userData, scope);
  const directory = () => join(userData, readdirSync(userData)[0]);
  const chat: OwnedConversation = {
    sessionId: '11111111-2222-4333-8444-55555555555a', projectPath: join(root, 'chat'), mode: 'chat', projectId: null,
  };
  const code: OwnedConversation = {
    sessionId: '22222222-3333-4444-8555-666666666666', projectPath: join(root, 'repo'), mode: 'code', projectId: join(root, 'repo'),
    handoff: { sourceSessionId: chat.sessionId, sourceProjectPath: chat.projectPath, sourceMode: 'chat', cutoff: 'last', requestId: 'req' },
  };
  return { root, userData, chat, code, reopen, directory, store: reopen() };
}

test('restart preserves independent Chat and Code selections, ownership, attachments and unsent content', (t) => {
  const { chat, code, reopen, store } = fixture(t);
  assert.deepEqual(store.list(), []);
  store.select('chat', chat.sessionId.toUpperCase());
  assert.equal(store.selected('chat'), undefined);
  const first = store.save(chat, message('继续讨论'), true);
  const content = message('修改文件 ');
  content.parts.push({ kind: 'file', path: join(code.projectPath, 'index.ts') });
  content.images.push({
    name: '截图.png', media_type: 'image/png',
    base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  });
  const second = store.save(code, content, true);
  store.select('code', code.sessionId);

  const restored = reopen();
  assert.equal(restored.selected('chat'), chat.sessionId);
  assert.equal(restored.selected('code'), code.sessionId);
  assert.deepEqual(restored.get(chat.sessionId.toUpperCase()), first);
  assert.deepEqual(restored.get(code.sessionId), second);
  const headers = restored.list();
  assert.equal(headers.length, 2);
  assert.equal(headers.some(header => 'content' in header), false);
  assert.equal(headers.find(row => row.owner.mode === 'chat')?.preview, '继续讨论');
  headers.find(row => row.owner.mode === 'code')!.owner.handoff!.requestId = 'edited';
  assert.deepEqual(restored.list().find(row => row.owner.mode === 'code')?.owner, code);
});

test('clearing, replacing or submitting a selected draft cannot resurrect it or clear another selection', (t) => {
  const { chat, code, reopen, store } = fixture(t);
  const other = { ...chat, sessionId: '33333333-4444-4555-8666-777777777777' };
  for (const owner of [chat, code, other]) store.save(owner, message('draft'), true);
  store.select('chat', other.sessionId);
  store.select('code', code.sessionId);
  store.remove(chat.sessionId);
  assert.equal(reopen().selected('chat'), other.sessionId);
  store.save(other, message('follow-up'), false);
  const restored = reopen();
  assert.equal(restored.get(chat.sessionId), undefined);
  assert.equal(restored.selected('chat'), undefined);
  assert.deepEqual(restored.get(other.sessionId)?.content, message('follow-up'));
  assert.equal(restored.selected('code'), code.sessionId);
  restored.select('code', null);
  assert.equal(reopen().selected('code'), undefined);
  restored.select('chat', code.sessionId);
  assert.equal(reopen().selected('chat'), undefined);
  restored.select('code', code.sessionId);
  restored.remove(code.sessionId);
  restored.save(code, message('new'), true);
  assert.equal(reopen().selected('code'), undefined);
});

test('account and workspace scopes have private, independent storage even for the same session ID', (t) => {
  const { userData, chat, store, reopen, directory } = fixture(t);
  const first = store.save(chat, message('private'), true);
  store.select('chat', chat.sessionId);
  assert.equal(readdirSync(userData).length, 1);
  assert.ok(!directory().includes('user@example.com'));
  if (process.platform !== 'win32') {
    assert.equal(statSync(directory()).mode & 0o777, 0o700);
    for (const file of readdirSync(directory())) assert.equal(statSync(join(directory(), file)).mode & 0o777, 0o600);
  }
  const second = new ComposerDraftStore(userData, 'different-account');
  assert.deepEqual(second.list(), []);
  assert.equal(second.selected('chat'), undefined);
  assert.equal(second.get(chat.sessionId), undefined);
  second.save(chat, message('other'), true);
  assert.deepEqual(reopen().get(chat.sessionId), first);
});

test('invalid writes and path traversal leave the previous record intact', (t) => {
  const { chat, store, reopen, directory } = fixture(t);
  const first = store.save(chat, message('previous'), true);
  assert.throws(() => store.save(chat, message('  '), true));
  assert.throws(() => store.save({ ...chat, projectPath: 'relative' }, message('bad'), true));
  assert.throws(() => store.save({ ...chat, sessionId: '../x' }, message('bad'), true));
  assert.throws(() => store.select('chat', '../x'));
  assert.throws(() => store.select('../x' as 'chat', chat.sessionId));
  assert.throws(() => store.get('../x'));
  assert.throws(() => store.remove('../x'));
  assert.deepEqual(reopen().get(chat.sessionId), first);
  const last = store.save(chat, message('latest'), true);
  assert.deepEqual(reopen().get(chat.sessionId), last);
  assert.deepEqual(readdirSync(directory()), [chat.sessionId + '.draft']);
});

test('a truncated, mismatched or corrupted body stays isolated and content is validated lazily', (t) => {
  const { chat, code, store, reopen, directory } = fixture(t);
  store.save(chat, message('bad'), true);
  store.select('chat', chat.sessionId);
  const good = store.save(code, message('good'), true);
  const file = join(directory(), chat.sessionId + '.draft');
  const bytes = readFileSync(file);
  bytes[bytes.length - 1] ^= 1;
  writeFileSync(file, bytes);
  const restored = reopen();
  assert.equal(restored.list().length, 2);
  assert.equal(restored.get(chat.sessionId), undefined);
  assert.equal(restored.selected('chat'), undefined);
  assert.deepEqual(restored.list().map(row => row.owner), [code]);
  truncateSync(file, 2);
  assert.deepEqual(reopen().list().map(row => row.owner), [code]);
  copyFileSync(join(directory(), code.sessionId + '.draft'), file);
  assert.equal(reopen().get(chat.sessionId), undefined);
  assert.deepEqual(reopen().get(code.sessionId), good);
});

test('drafts refuse linked files and redirected storage directories', { skip: process.platform === 'win32' }, (t) => {
  const { chat, root, userData, store, reopen, directory } = fixture(t);
  store.save(chat, message('original'), true);
  const dir = directory();
  const file = join(dir, chat.sessionId + '.draft');
  const outside = join(root, 'outside');
  renameSync(file, outside);
  const before = readFileSync(outside);
  for (const link of [symlinkSync, linkSync]) {
    link(outside, file);
    assert.deepEqual(reopen().list(), []);
    assert.equal(store.get(chat.sessionId), undefined);
    assert.throws(() => store.save(chat, message('changed'), true));
    assert.throws(() => store.remove(chat.sessionId));
    assert.deepEqual(readFileSync(outside), before);
    unlinkSync(file);
  }
  const marker = join(dir, 'selected-chat');
  symlinkSync(outside, marker);
  assert.throws(() => store.select('chat', chat.sessionId));
  assert.throws(() => store.select('chat', null));
  assert.deepEqual(readFileSync(outside), before);
  unlinkSync(marker);
  const target = join(root, 'redirect');
  renameSync(dir, target);
  symlinkSync(target, dir, 'dir');
  assert.throws(() => store.save(chat, message('unsafe'), true));
  assert.throws(() => store.select('chat', chat.sessionId));
  assert.deepEqual(readdirSync(target), []);
  const redirected = join(root, 'user-link');
  symlinkSync(userData, redirected, 'dir');
  assert.throws(() => new ComposerDraftStore(redirected, scope));
});
