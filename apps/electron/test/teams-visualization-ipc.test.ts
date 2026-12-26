import * as releaseFeatures from '../src/shared/releaseFeatures.js';
import * as datasetAvailability from '../src/main/teams/datasetAvailability.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import type { DesktopTeamsApi } from '../../../packages/teams';
import { DesktopRoomMedia } from '../src/main/teams/roomMedia';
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
  let broadcast!: (signal: object) => void;
  const sent: number[] = [];
  const window = (id: number) => {
    const webContents = Object.assign(new EventEmitter(), { id, mainFrame: {}, send: () => sent.push(id) });
    return { isDestroyed: () => false, webContents, event: { sender: webContents, senderFrame: webContents.mainFrame } };
  };
  const windows = [window(1), window(2)];
  type Handler = (event: typeof windows[number]['event'], input: unknown) => Promise<{ value?: unknown; error?: string }>;
  let handle!: Handler;
  const exported = {} as { installTeamsIpc(service: unknown, windows: () => unknown[]): () => void };
  const ipcMain = { handle: (_: string, handler: Handler) => { handle = handler; }, removeHandler() {} };
  vm.runInNewContext(source, { exports: exported, Error, AbortController, require(id: string) {
    if (id.includes('releaseFeatures')) return releaseFeatures;
    if (id.includes('datasetAvailability')) return datasetAvailability;
    if (id === 'electron') return { ipcMain };
    if (id === './roomMedia.js') return { DesktopRoomMedia };
    if (id.includes('teamVisualizationRead')) return { isVisualizationRead };
    if (id.includes('datasetTasks')) return {};
    throw new Error(id);
  } });
  const signals: AbortSignal[] = [], released: string[] = [];
  const observe = () => () => {};
  const stop = exported.installTeamsIpc({
    datasets: (_: string, request: unknown, signal?: AbortSignal) => {
      if (!signal) return 'normal';
      signals.push(signal);
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('CANCELLED')), { once: true }));
    },
    messages: (_: unknown, uid: string, signal: AbortSignal) => {
      assert.equal(uid, 'alice');
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('CANCELLED')), { once: true }));
    },
    heartbeat() { throw Object.assign(new Error('RATE_LIMITED'), { retryAfterMs: 22750 }); },
    releaseMessageWatches() {}, releaseRosterWatches(prefix: string) { released.push(prefix); }, close() {},
    onChanged: observe, onMessageSnapshot: observe, onRosterSnapshot: observe, onMessagesChanged(callback: typeof broadcast) { broadcast = callback; return () => {}; },
    watchesBotTeam(prefix: string, team: string, generation: number) {
      return prefix === '1:' && team === 'team-test' && generation === 1;
    },
  }, () => windows);
  broadcast({ bots: true, botTeam: 'team-test', botGeneration: 1 });
  broadcast({ bots: true, botTeam: 'team-test', botGeneration: 2 });
  assert.deepEqual(sent, [1]);
  const invoke = (command: Record<string, unknown>, index = 0) => handle(windows[index]!.event, command);
  const scope = { uid: 'alice', readId: 'read-0001' };
  const command = { ...scope, type: 'datasets', request: watch };
  const cancel = { ...scope, type: 'cancelVisualizationRead' };
  try {
    const desktop = { heartbeat: async (uid: string) => (await invoke({ type: 'heartbeat', uid })).value } as DesktopTeamsApi;
    await assert.rejects(desktopTeamsApi(desktop, 'alice').heartbeat!(), { message: 'RATE_LIMITED', retryAfterMs: 22750 });
    assert.equal((await invoke({ ...command, request: write })).error, 'INVALID_INPUT');
    assert.equal((await invoke({ ...command, request: write, readId: undefined })).value, 'normal');
    const first = invoke(command);
    assert.equal((await invoke(command)).error, 'INVALID_INPUT');
    await invoke(cancel, 1); await invoke({ ...cancel, uid: 'other' });
    assert.equal(signals[0]!.aborted, false);
    await invoke(cancel);
    assert.equal((await first).error, 'CANCELLED');
    const readBots = { ...scope, type: 'messages', command: { action: 'listSharedBots' } };
    assert.equal((await invoke({ ...readBots, command: { action: 'submit' } })).error, 'INVALID_INPUT');
    const bots = invoke(readBots);
    await invoke({ ...scope, type: 'cancelBotRead' });
    assert.equal((await bots).error, 'CANCELLED');
    const crashed = invoke(command);
    const other = invoke(command, 1);
    windows[0]!.webContents.emit('render-process-gone');
    assert.equal((await crashed).error, 'CANCELLED');
    assert.deepEqual(released, ['1:']);
    assert.equal(signals.at(-1)?.aborted, false);
    await invoke(cancel, 1);
    assert.equal((await other).error, 'CANCELLED');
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

test('the visual edit worker claims only its own tool and rechecks the active account before execution', async () => {
  const { dispatchVisualizationAction } = await import('../src/main/teams/visualizationActions');
  const scope = { teamId: 't', conversationId: 'c', owner: 'owner', appId: 'app', releaseDigest: 'f'.repeat(64), tool: 'app_' + 'b'.repeat(64) };
  const actor = { uid: scope.owner, epoch: 1 };
  let tool = scope.tool, switched = false, called = 0, finished = 0;
  const dispatch = () => dispatchVisualizationAction(scope, {
    account: () => ({ ...actor }),
    apps: {
      mcpTools: () => [{ name: scope.tool, inputSchema: { type: 'object' } }],
      mcpCall: async request => {
        called++;
        assert.equal(request.name, scope.tool);
        return { content: [], structuredContent: { status: 'applied' } };
      },
    },
    async command<T>(_uid: string, body: Record<string, unknown>) {
      const request = body.request as Record<string, unknown>;
      if (request.action === 'finishAppAction') { finished++; return {} as T; }
      assert.equal(request.action, 'claimAppAction');
      assert.equal(request.tool, scope.tool);
      if (switched) actor.epoch++;
      return { action: { tool, lease: 'lease', job: 'job', record: 'r', partition: 'east', revision: 1, actor: 'editor', changes: { x: 'y' } } } as T;
    },
  }, new AbortController().signal);
  await dispatch();
  tool = 'app_' + 'c'.repeat(64);
  await dispatch();
  tool = scope.tool;
  switched = true;
  await dispatch();
  assert.deepEqual({ called, finished }, { called: 1, finished: 1 });
});
