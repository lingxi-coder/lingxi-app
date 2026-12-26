import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitService } from '../src/main/git';
import { collectTurnFileChanges } from '../src/renderer/model/turnFileChanges';
import type { ToolRunItem } from '../src/renderer/model/runItem';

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
  let inFlight = 0;
  const run = async () => {
    assert.equal(++inFlight, 1);
    await new Promise(resolve => setTimeout(resolve, 25));
    inFlight--;
    return 'redo';
  };
  assert.deepEqual(await Promise.all([git.changeTurnFiles(scope, run),
    git.changeTurnFiles({ projectPath: alias, sessionId: 'other' }, run)]), ['redo', 'redo']);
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
});
