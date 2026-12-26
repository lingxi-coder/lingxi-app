import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { SessionRuntime } from '../src/main/bridge.js';

function fixture(prepareAccounts?: () => Promise<string | undefined>) {
  const workspace = '/prompt-admission';
  const runtime = new SessionRuntime({ launchConfig: () => ({ workspace, trusted: true }), ...(prepareAccounts ? { resolveProviderAccounts: async () => undefined } : {}) });
  if (prepareAccounts) runtime.refreshProviderAccounts = async () => { await prepareAccounts(); };
  const prompts: Array<{ text: string; turnId?: number }> = [];
  const cancels: Array<number | undefined> = [];
  const client = new EventEmitter() as EventEmitter & { sendPrompt(text: string, options: { turnId?: number }): void; cancel(id?: number): void; close(): void };
  client.sendPrompt = (text, options) => prompts.push({ text, turnId: options.turnId });
  client.cancel = (id) => cancels.push(id);
  client.close = () => undefined;
  const internal = runtime as any;
  internal.activeWorkspace = workspace; internal.activeWorkspaceTrusted = true; internal.client = client;
  internal.selectedModelReference = 'anthropic/model'; internal.credentialRoutingSettings = {};
  internal.wireClient(client, internal.generation);
  internal.setState({ status: 'connected' });
  return { runtime, internal, client, prompts, cancels };
}

test('prompt admission preserves its renderer turn ID before turn_started arrives', async (t) => {
  const h = fixture(); t.after(() => h.runtime.dispose());
  h.runtime.sendPrompt('voice prompt', [], 12345);
  assert.deepEqual(h.prompts, [{ text: 'voice prompt', turnId: 12345 }]);
  assert.equal(h.internal.activeTurnId, 12345);
  h.runtime.cancelTurn(12345);
  assert.deepEqual(h.cancels, [12345]);
  assert.equal(h.internal.cancellingTurn, true);
  assert.throws(() => h.runtime.sendPrompt('invalid identity', [], -1), /turn id/i);
});

test('a voice conversation snapshots Now for typed and spoken prompts without changing other turns', async t => {
  const h = fixture(); t.after(() => h.runtime.dispose());
  const sent: Array<string | undefined> = [];
  const flow = { sender: {} as any, leaseId: 'current' };
  let live = true;
  h.internal.opts.getPendingMessagePriority = (id: string, owner: unknown) =>
    live && id === h.runtime.sessionId && owner === flow ? 'now' : 'next';
  h.client.sendPrompt = (_, opts: any) => sent.push(opts.queuePriority);
  await h.runtime.sendComposerPrompt(Promise.resolve(), 'before', [], 40, undefined);
  h.client.emit('event', { type: 'turn_started', turn_id: 40 });
  await h.runtime.sendComposerPrompt(Promise.resolve(), 'spoken', [], 41, undefined, flow);
  const typed = h.runtime.sendComposerPrompt(Promise.resolve(), 'typed', [], 42, undefined, flow);
  live = false;
  await typed;
  await h.runtime.sendComposerPrompt(Promise.resolve(), 'after', [], 43, undefined, flow);
  assert.deepEqual(sent, ['next', 'now', 'now', 'next']);
});

test('the main composer snapshots priority at submission, and Next consumption retires only that prompt', async t => {
  const h = fixture(); t.after(() => h.runtime.dispose());
  const sent: any[] = [], incorporated: number[] = [];
  let priority = 'next';
  h.internal.opts.getPendingMessagePriority = () => priority;
  h.client.sendPrompt = (_, opts) => { sent.push(opts); };
  h.internal.broadcast = (channel: string, value: any) => {
    if (channel === 'lingxi:promptIncorporated') incorporated.push(value.turnId);
  };
  h.runtime.sendPrompt('other source', [], 20);
  h.client.emit('event', { type: 'turn_started', turn_id: 20 });
  const next = h.runtime.sendComposerPrompt(Promise.resolve(), 'repeated', [], 21, undefined);
  priority = 'now';
  await next;
  await h.runtime.sendComposerPrompt(Promise.resolve(), 'repeated', [], 22, undefined);
  priority = 'later';
  await h.runtime.sendComposerPrompt(Promise.resolve(), 'repeated', [], 23, undefined);
  assert.deepEqual(sent.map(s => s.queuePriority), [undefined, 'next', 'now', 'later']);
  h.client.emit('promptIncorporated', 21);
  h.client.emit('promptIncorporated', 21);
  assert.deepEqual(incorporated, [21]);
  h.internal.replayPromptOverflow = true;
  h.client.emit('promptIncorporated', 19);
  assert.deepEqual(incorporated, [21, 19]);
  assert.equal(await h.runtime.withdrawPendingPrompt(21), false);
  assert.equal(h.internal.activeTurnId, 20);
  assert.deepEqual([...h.internal.unconsumedReplayPrompts.values()].map(p => p.turnId), [22, 23]);
  assert.deepEqual(h.cancels, []);
});

test('a Next receipt reaches the desktop window with a top-level turnId during an active turn', async t => {
  const h = fixture(); t.after(() => h.runtime.dispose());
  // SessionRuntimeManager enables envelopes. Exercise the real IPC serialization
  // since preload forwards this channel unchanged to onPromptIncorporated.
  h.internal.opts.envelopeEvents = true;
  h.internal.opts.getPendingMessagePriority = () => 'next';
  const receipts: unknown[] = [];
  h.runtime.registerWindow({
    isDestroyed: () => false,
    send(channel: string, payload: unknown) {
      if (channel === 'lingxi:promptIncorporated') receipts.push(payload);
    },
  } as Parameters<SessionRuntime['registerWindow']>[0], 'http://localhost:5173');
  h.runtime.sendPrompt('start', [], 20);
  h.client.emit('event', { type: 'turn_started', turn_id: 20 });
  await h.runtime.sendComposerPrompt(Promise.resolve(), 'follow up', [], 21, undefined);
  await h.runtime.sendComposerPrompt(Promise.resolve(), 'follow up', [], 22, undefined);
  assert.deepEqual(receipts, []);
  h.client.emit('promptIncorporated', 21);
  assert.deepEqual(receipts, [{ sessionId: h.runtime.sessionId, turnId: 21 }]);
  assert.equal(h.internal.activeTurnId, 20);
  assert.deepEqual([...h.internal.unconsumedReplayPrompts.values()].map(p => p.turnId), [22]);
});

test('targeted cancel during credential hydration drops only the matching prompt', async (t) => {
  let complete!: (value: string | undefined) => void;
  const credentials = new Promise<string | undefined>((resolve) => { complete = resolve; });
  const h = fixture(() => credentials); t.after(() => h.runtime.dispose());
  const first = Promise.resolve(h.runtime.sendPrompt('cancelled voice prompt', [], 123));
  const rejected = assert.rejects(first, /interrupted/);
  const second = Promise.resolve(h.runtime.sendPrompt('other admitted prompt', [], 456));
  h.runtime.cancelTurn(123);
  complete(undefined);
  await rejected;
  await second;
  assert.deepEqual(h.prompts, [{ text: 'other admitted prompt', turnId: 456 }]);
  assert.deepEqual(h.cancels, [123]);
  assert.equal(h.internal.activeTurnId, 456);
  assert.equal(h.internal.cancellingTurn, false);
});

test('a stale targeted cancel does not clear another pending prompt hydration', async (t) => {
  let complete!: (value: string | undefined) => void;
  const credentials = new Promise<string | undefined>((resolve) => { complete = resolve; });
  const h = fixture(() => credentials); t.after(() => h.runtime.dispose());
  const prompt = Promise.resolve(h.runtime.sendPrompt('current voice prompt', [], 456));
  h.runtime.cancelTurn(123);
  assert.equal(h.runtime.turnActive, true);
  complete(undefined);
  await prompt;
  assert.deepEqual(h.prompts, [{ text: 'current voice prompt', turnId: 456 }]);
});

test('withdrawal before readiness or during compact prevents dispatch without a send failure', async t => {
  const h = fixture(); t.after(() => h.runtime.dispose());
  const starting = h.runtime.sendComposerPrompt(Promise.resolve(), 'during startup', [], 20, undefined);
  assert.equal(await h.runtime.withdrawPendingPrompt(20), true);
  assert.equal(await starting, 'withdrawn');
  h.internal.setCompactionActive(true);
  const waiting = h.runtime.sendComposerPrompt(Promise.resolve(), 'during compact', [], 21, undefined);
  const other = h.runtime.sendComposerPrompt(Promise.resolve(), 'keep this one', [], 22, undefined);
  await Promise.resolve();
  assert.equal(h.internal.pendingPromptHydrations.size, 2);
  assert.equal(await h.runtime.withdrawPendingPrompt(21), true);
  assert.equal(h.internal.pendingPromptHydrations.size, 1);
  assert.equal(await h.runtime.withdrawPendingPrompt(21), false);
  h.internal.setCompactionActive(false);
  assert.equal(await waiting, 'withdrawn');
  await other;
  assert.deepEqual(h.prompts, [{ text: 'keep this one', turnId: 22 }]);
  assert.deepEqual(h.cancels, []);
});

test('only a confirmed queued withdrawal drops its journal entry and leaves the foreground running', async t => {
  const h = fixture(); t.after(() => h.runtime.dispose());
  const requests: number[] = [];
  h.internal.client.withdrawQueuedPrompt = async (id: number) => { requests.push(id); return id === 43; };
  h.runtime.sendPrompt('active', [], 41);
  h.client.emit('event', { type: 'turn_started', turn_id: 41 });
  await h.runtime.sendComposerPrompt(Promise.resolve(), 'same', [], 42, undefined);
  await h.runtime.sendComposerPrompt(Promise.resolve(), 'same', [], 43, undefined);
  assert.equal(await h.runtime.withdrawPendingPrompt(41), false);
  assert.equal(await h.runtime.withdrawPendingPrompt(43), true);
  assert.equal(await h.runtime.withdrawPendingPrompt(43), false);
  assert.equal(await h.runtime.withdrawPendingPrompt(42), false);
  assert.deepEqual(requests, [43, 42]);
  assert.deepEqual(h.runtime.remoteView().prompts.map(row => row.turnId), [41, 42]);
  assert.deepEqual([...h.internal.unconsumedReplayPrompts.values()].map(prompt => prompt.turnId), [42]);
  assert.equal(h.internal.activeTurnId, 41);
  assert.equal(h.internal.cancellingTurn, false);
  assert.deepEqual(h.cancels, []);
});

test('a display-only slash terminal releases the slot after its waiting prompt was withdrawn', async t => {
  const h = fixture(); t.after(() => h.runtime.dispose());
  h.internal.client.sendCommand = () => {};
  h.internal.client.withdrawQueuedPrompt = async (id: number) => id === 82;
  await h.runtime.dispatchCommand({ type: 'run_slash_command', raw: '/local', images: [], turn_id: 81 });
  await h.runtime.sendComposerPrompt(Promise.resolve(), 'intervening input', [], 82, undefined);
  assert.equal(h.internal.activeTurnId, 82);
  assert.equal(await h.runtime.withdrawPendingPrompt(82), true);
  assert.equal(h.internal.activeTurnId, undefined);
  assert.equal(h.runtime.foregroundTurnActive, false);
  assert.equal(h.runtime.hasActiveWork, true, 'the slash command still owns its own work');
  h.client.emit('event', { type: 'slash_command_result', turn_id: 81, display: 'local result', is_error: false });
  assert.equal(h.runtime.hasActiveWork, false);
  assert.deepEqual(h.cancels, []);
});

test('manager IPC forwards the captured session and admission turn identity', async (t) => {
  const { SessionRuntimeManager } = await import('../src/main/sessionRuntimeManager.js');
  const { ipcMain, CH_SEND_PROMPT, CH_WITHDRAW_PROMPT, CH_CANCEL } = await import('../src/main/bridgeIpc.js');
  const handles = new Map<string, (...args: any[]) => any>();
  const previousHandle = ipcMain.handle;
  const previousRemove = ipcMain.removeHandler;
  ipcMain.handle = ((channel: string, handler: (...args: any[]) => any) => { handles.set(channel, handler); }) as any;
  ipcMain.removeHandler = ((channel: string) => { handles.delete(channel); }) as any;
  const manager = new SessionRuntimeManager({ launchConfig: (ref) => ({ workspace: ref.projectPath, sessionId: ref.sessionId, trusted: true }) });
  t.after(async () => { await manager.dispose(); ipcMain.handle = previousHandle; ipcMain.removeHandler = previousRemove; });
  const ref = { projectPath: '/prompt-admission', sessionId: '11111111-2222-4333-8444-555555555555' };
  const runtime = await manager.ensure(ref, false);
  const internal = runtime as any;
  const calls: any[] = [];
  internal.activeWorkspace = ref.projectPath; internal.activeWorkspaceTrusted = true;
  internal.client = { sendPrompt: (text: string, options: unknown) => calls.push({ text, options }), cancel: (id: number) => calls.push({ cancel: id }), close: () => undefined, removeAllListeners: () => undefined };
  internal.setState({ status: 'connected' });
  const window = new EventEmitter() as any;
  window.mainFrame = { url: 'app://desktop/index.html' }; window.isDestroyed = () => false; window.send = () => undefined;
  manager.registerWindow(window, window.mainFrame.url);
  manager.registerIpc();
  const event = { sender: window, senderFrame: window.mainFrame };
  const preparing = handles.get(CH_SEND_PROMPT)!(event, ref.sessionId, 'edit during startup', [], 986);
  assert.deepEqual(await handles.get(CH_WITHDRAW_PROMPT)!(event, ref.sessionId, 986), { foregroundActive: false });
  assert.equal(await preparing, 'withdrawn');
  internal.setCompactionActive(true);
  const compactWait = handles.get(CH_SEND_PROMPT)!(event, ref.sessionId, 'edit while compacting', [], 988);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runtime.summary.turnActive, true);
  assert.deepEqual(await handles.get(CH_WITHDRAW_PROMPT)!(event, ref.sessionId, 988), { foregroundActive: false });
  internal.setCompactionActive(false);
  assert.equal(await compactWait, 'withdrawn');
  assert.equal(runtime.turnActive, false);
  await handles.get(CH_SEND_PROMPT)!(event, ref.sessionId, 'owned voice prompt', [], 987);
  handles.get(CH_CANCEL)!(event, ref.sessionId, 987);
  assert.deepEqual(calls, [{ text: 'owned voice prompt', options: { images: [], turnId: 987 } }, { cancel: 987 }]);
  assert.equal(internal.cancellingTurn, true);
});
