import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitService } from '../src/main/git';
import { collectTurnFileChanges } from '../src/renderer/model/turnFileChanges';
import type { ToolRunItem } from '../src/renderer/model/runItem';

function gate() {
  let signal!: () => void;
  const promise = new Promise<void>(resolve => { signal = resolve; });
  return { promise, signal };
}

function edit(path: string, snapshot: string): ToolRunItem {
  return {
    type: 'tool', id: 'reused', tool: 'Edit', status: 'done',
    view: { verb: 'update', label: 'Edit', title: 'Edit' },
    nativeOutput: { _lingxiTurnSnapshot: snapshot },
    result: { body_lines: 0, diff: { file_path: path, additions: 1, removals: 0, gutter_width: 1, truncated_rows: 0, rows: [] } },
  };
}

test('the same tool id in later turns keeps independent snapshots and paths', () => {
  const first = edit('a', 'first');
  const prior = collectTurnFileChanges([first], ['reused']);
  const next = collectTurnFileChanges([first, edit('b', 'second')], ['reused']);
  assert.equal(prior[0]?.snapshot, 'first');
  assert.equal(next[0]?.snapshot, 'second');
  assert.equal(next[0]?.path, 'b');
});

test('non-Git workspace aliases use the same busy guard and mutation queue', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'turn-undo-')));
  const alias = join(root, 'alias');
  await symlink(root, alias, 'junction');
  let active: string | undefined;
  const git = new GitService({ isBusy: path => path === active });
  t.after(async () => { git.dispose(); await rm(root, { recursive: true, force: true }); });
  active = await git.workspaceRoot(alias);
  assert.equal(active, root);
  const scope = { projectPath: root, sessionId: 'session' };
  await assert.rejects(git.changeTurnFiles(scope, async () => assert.fail('busy workspace')), /busy/);
  active = undefined;
  const entered = gate(), release = gate(), queued = gate();
  const first = git.changeTurnFiles(scope, async () => {
    entered.signal();
    await release.promise;
    return 'redo';
  });
  await entered.promise;
  assert.throws(() => git.assertTurnStartAllowed(alias), /restoring/);
  const queue = git as unknown as { serialize(key: string, run: () => Promise<string>): Promise<string> };
  const serialize = queue.serialize.bind(queue);
  let started = false;
  t.mock.method(queue, 'serialize', (key: string, run: () => Promise<string>) => {
    const pending = serialize(key, run);
    assert.equal(key, root);
    queued.signal();
    return pending;
  });
  const second = git.changeTurnFiles({ projectPath: alias, sessionId: 'other' }, async () => {
    started = true;
    return 'redo';
  });
  await queued.promise;
  assert.equal(started, false);
  release.signal();
  assert.deepEqual(await Promise.all([first, second]), ['redo', 'redo']);
  git.assertTurnStartAllowed(root);
});

test('active aliases need no Git subprocess, and a changing active set or uncertain path blocks restore', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'turn-active-')));
  const root = join(base, 'target'), other = join(base, 'other'), alias = join(base, 'alias');
  await mkdir(root);
  await mkdir(other);
  await symlink(other, alias, 'junction');
  let paths = Array(100).fill(alias).concat([other, join(base, 'deleted')]);
  let onScan: (() => void) | undefined;
  const git = new GitService({ activeWorkspaces: () => {
    const snapshot = paths;
    onScan?.();
    return snapshot;
  } });
  t.after(async () => { git.dispose(); await rm(base, { recursive: true, force: true }); });
  const calls = t.mock.method(git as unknown as { git: Function }, 'git');
  const scope = { projectPath: root, sessionId: 'session' };
  await git.changeTurnFiles(scope, async () => {
    git.assertTurnStartAllowed(alias);
    assert.throws(() => git.assertTurnStartAllowed(root), /restoring/);
  });
  assert.equal(calls.mock.callCount(), 1, 'only the target requires Git discovery');
  const mustNotRun = async () => assert.fail('unsafe admission');
  onScan = () => { paths = [root]; };
  await assert.rejects(git.changeTurnFiles(scope, mustNotRun), /busy/);
  onScan = undefined;
  paths = ['invalid\0path'];
  await assert.rejects(git.changeTurnFiles(scope, mustNotRun), /busy/);
  git.assertTurnStartAllowed(root);
});

test('repeated edits keep ordered detached diffs and never reinstate a mismatched snapshot', () => {
  const items = Array.from({ length: 2000 }, (_, i) => ({ ...edit('same', i === 100 ? 'other' : 'token'), id: String(i) }));
  const ids = items.map(item => item.id);
  const [change] = collectTurnFileChanges(items, ids);
  assert.equal(change.snapshot, undefined);
  assert.deepEqual(change.toolIds, ids);
  assert.equal(change.additions, 2000);
  assert.equal(change.diffs.length, 2000);
  assert.notEqual(change.diffs[0], items[0].result?.diff);
});

test('a new zero-byte file stays in the complete turn even without diff rows', () => {
  const empty: ToolRunItem = {
    ...edit('unused', 'token'), id: 'empty', tool: 'Write', result: { body_lines: 0 },
    nativeOutput: { filePath: 'new.txt', content: '', originalFile: null, _lingxiTurnSnapshot: 'token' },
  };
  const files = collectTurnFileChanges([empty, edit('other', 'token')], ['empty', 'reused']);
  assert.deepEqual(files.map(file => [file.path, file.snapshot, file.toolIds]), [
    ['new.txt', 'token', ['empty']], ['other', 'token', ['reused']],
  ]);
  assert.equal(files[0]?.diffs.length, 0);
});

test('host checks current session again after waiting for the workspace queue', async t => {
  const { HostController } = await import('../src/main/host');
  const { DiagnosticBuffer } = await import('../src/main/host-utils');
  const { CH_GIT_REQUEST } = await import('../src/shared/git');
  const { randomUUID } = await import('node:crypto');
  const projectPath = await realpath(await mkdtemp(join(tmpdir(), 'turn-ipc-')));
  const scope = { projectPath, sessionId: randomUUID() };
  let activeSession = scope;
  let calls = 0;
  const runtime = { projectPath, turnActive: false, hasActiveAgents: false,
    async turnFiles() { calls++; return { turnAction: 'redo' }; } };
  const bridge = {
    registerWindow() {}, registerIpc() {}, runtimeSummaries: [], isProjectClosing: () => false,
    get: (id: string) => id === scope.sessionId ? runtime : undefined,
  };
  const handlers = new Map();
  const ipc = { handle: (key: string, handler: Function) => handlers.set(key, handler), removeHandler() {} };
  const settings = { getPublic: () => ({ activeSession }), isSessionArchived: () => false, isTrustedWorkspace: () => true };
  const host = new HostController(settings as any, bridge as any, new DiagnosticBuffer(), undefined, ipc as any);
  const frame = { url: 'http://127.0.0.1:4242' };
  const sender = { mainFrame: frame, isDestroyed: () => false, once() {}, send() {} };
  let switchSession = true;
  const service = new GitService({ isBusy: () => {
    if (switchSession) activeSession = { projectPath, sessionId: randomUUID() };
    return false;
  } });
  t.after(async () => { await host.dispose(); service.dispose(); await rm(projectPath, { recursive: true, force: true }); });
  host.registerWindow(sender as any, frame.url);
  host.attachGit(service);
  host.registerIpc();
  const op = { kind: 'turnFiles', action: 'undo', snapshot: randomUUID(), ids: ['one'] };
  const request = () => handlers.get(CH_GIT_REQUEST)({ sender, senderFrame: frame }, scope, op);
  await assert.rejects(request(), /Session changed or busy/);
  assert.equal(calls, 0);
  switchSession = false;
  activeSession = scope;
  runtime.hasActiveAgents = true;
  await assert.rejects(request(), /Session changed or busy/);
  assert.equal(calls, 0);
  runtime.hasActiveAgents = false;
  assert.deepEqual(await request(), { turnAction: 'redo' });
  assert.equal(calls, 1);
  op.ids = ['中'.repeat(171)];
  assert.deepEqual(await request(), { turnAction: 'unavailable' });
  assert.equal(calls, 1);
  const batch = { kind: 'turnFileStates', entries: [op] };
  await assert.rejects(handlers.get(CH_GIT_REQUEST)({ sender, senderFrame: frame }, scope, batch), /Invalid snapshot keys/);
});
