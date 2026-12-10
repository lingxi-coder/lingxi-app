import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import type { DesktopTeamsApi } from '../../../packages/teams';
import { isVisualizationRead } from '../src/shared/teamVisualizationRead';
import { desktopTeamsApi } from '../src/renderer/bridge/desktopTeamsApi';

const read = { action: 'teamVisualization', request: { action: 'readPart', index: 1 } };
const watch = { action: 'teamVisualization', request: { action: 'data', request: { action: 'changes', wait: true } } };
const initial = { action: 'teamVisualization', request: { action: 'data', request: { action: 'read', watch: true } } };
const write = { action: 'teamVisualization', request: { action: 'data', request: { action: 'patch' } } };

test('renderer cancellation targets the outstanding visualization read and leaves write calls alone', async () => {
  let active: { uid: string; id?: string; reject(error: Error): void } | undefined;
  const desktop = {
    datasets<T>(uid: string, request: unknown, id?: string) {
      if (request === write) { assert.equal(id, undefined); return Promise.resolve({ ok: true } as T); }
      return new Promise<T>((_, reject) => { active = { uid, id, reject }; });
    },
    async cancelVisualizationRead(uid: string, id: string) {
      assert.equal(uid, active?.uid);
      assert.equal(id, active?.id);
      active!.reject(new Error('SERVICE_UNAVAILABLE'));
    },
  } as DesktopTeamsApi;
  const api = desktopTeamsApi(desktop, 'alice');
  for (const request of [read, initial, watch]) {
    const controller = new AbortController();
    const running = api.datasets!(request, controller.signal);
    assert.match(active!.id!, /^[a-f0-9-]{36}$/u);
    assert.deepEqual(await api.datasets!(write, controller.signal), { ok: true });
    controller.abort(new Error('viewer closed'));
    await assert.rejects(running, /viewer closed/);
    await assert.rejects(api.datasets!(request, controller.signal), /viewer closed/);
  }
});

test('Team IPC scopes cancellation to window and account, and aborts reads on navigation and teardown', async () => {
  const source = ts.transpileModule(readFileSync(new URL('../src/main/teams/ipc.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const window = (id: number) => {
    const webContents = Object.assign(new EventEmitter(), { id, mainFrame: {} });
    return { webContents, event: { sender: webContents, senderFrame: webContents.mainFrame } };
  };
  const windows = [window(1), window(2)];
  type Handler = (event: typeof windows[number]['event'], input: unknown) => Promise<{ value?: unknown; error?: string }>;
  let handle!: Handler;
  const exported = {} as { installTeamsIpc(service: unknown, windows: () => unknown[]): () => void };
  const ipcMain = { handle: (_: string, handler: Handler) => { handle = handler; }, removeHandler() {} };
  vm.runInNewContext(source, { exports: exported, Error, AbortController, require(id: string) {
    if (id === 'electron') return { ipcMain };
    if (id.includes('teamVisualizationRead')) return { isVisualizationRead };
    if (id.includes('datasetTasks')) return {};
    throw new Error(id);
  } });
  const signals: AbortSignal[] = [];
  const observe = () => () => {};
  const stop = exported.installTeamsIpc({
    datasets: (_: string, request: unknown, signal?: AbortSignal) => {
      if (!signal) return 'normal';
      signals.push(signal);
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('CANCELLED')), { once: true }));
    },
    releaseMessageWatches() {}, releaseRosterWatches() {}, close() {},
    onChanged: observe, onMessageSnapshot: observe, onRosterSnapshot: observe, onMessagesChanged: observe,
  }, () => windows);
  const invoke = (command: Record<string, unknown>, index = 0) => handle(windows[index]!.event, command);
  const scope = { uid: 'alice', readId: 'read-0001' };
  const command = { ...scope, type: 'datasets', request: watch };
  const cancel = { ...scope, type: 'cancelVisualizationRead' };
  try {
    assert.equal((await invoke({ ...command, request: write })).error, 'INVALID_INPUT');
    assert.equal((await invoke({ ...command, request: write, readId: undefined })).value, 'normal');
    const first = invoke(command);
    assert.equal((await invoke(command)).error, 'INVALID_INPUT');
    await invoke(cancel, 1); await invoke({ ...cancel, uid: 'other' });
    assert.equal(signals[0]!.aborted, false);
    await invoke(cancel);
    assert.equal((await first).error, 'CANCELLED');
    const next = invoke(command);
    windows[0]!.webContents.emit('did-start-navigation', {}, 'app', false, true);
    assert.equal((await next).error, 'CANCELLED');
    const last = invoke(command);
    windows[0]!.webContents.emit('destroyed');
    assert.equal((await last).error, 'CANCELLED');
    const onQuit = invoke(command, 1);
    stop();
    assert.equal((await onQuit).error, 'CANCELLED');
  } finally {
    if (!signals.at(-1)?.aborted) stop();
  }
});
