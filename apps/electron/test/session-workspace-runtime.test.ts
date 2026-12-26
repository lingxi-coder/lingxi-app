import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { BridgeClient, BridgeEventValidationError, SessionMetadataUnconfirmedError, TurnFileUnconfirmedError } from '@lingxi/bridge-client';
import type { ClientEvent, SetWorkingDirectoryRequest } from '@lingxi/bridge-client';

import { SessionRuntime } from '../src/main/bridge';
import { GitService } from '../src/main/git';
import { FUSION_AVAILABLE } from '../src/shared/fusionAvailability';
import { isRuntimeRemovedState } from '../src/renderer/bridge/bridgeRuntimeState';
import type { WorkspaceLaunchSettings } from '../src/main/bridgeTypes';
import { SessionRuntimeManager } from '../src/main/sessionRuntimeManager';

const sessionId = '11111111-2222-4333-8444-555555555555';
const secondId = '22222222-3333-4444-8555-666666666666';

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (cause: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));

test('superseded audio initialization cannot create an unowned Bridge connection', async (t) => {
  const connect = BridgeClient.prototype.connect;
  let connections = 0;
  BridgeClient.prototype.connect = async function () { connections++; throw new Error('must not connect'); };
  t.after(() => { BridgeClient.prototype.connect = connect; });
  for (const interruption of ['restart', 'dispose'] as const) {
    const audioReady = deferred<void>();
    const runtime = new SessionRuntime({ sessionId, projectPath: '/project',
      launchConfig: () => ({ workspace: '/project', trusted: true, sessionId }),
      audioService: { getCapabilities: () => undefined, onEvent: () => () => {},
        initializeCapabilities: () => audioReady.promise } as any });
    const internal = runtime as any;
    const connecting = internal.connectBridgeClient('/unused', internal.generation, false);
    const rejected = assert.rejects(connecting, /superseded/);
    if (interruption === 'dispose') await runtime.dispose();
    else await internal.stopBridge();
    audioReady.resolve(undefined);
    await rejected;
    assert.equal(internal.client, null);
    await runtime.dispose();
  }
  assert.equal(connections, 0);
});

test('a superseded hello closes its own client without overwriting the replacement capability or state', async (t) => {
  const connect = BridgeClient.prototype.connect, close = BridgeClient.prototype.close;
  const hello = deferred<any>(), connected: BridgeClient[] = [], closed: BridgeClient[] = [];
  BridgeClient.prototype.connect = function () { connected.push(this); return hello.promise; };
  BridgeClient.prototype.close = function () { closed.push(this); };
  t.after(() => { BridgeClient.prototype.connect = connect; BridgeClient.prototype.close = close; });
  const runtime = new SessionRuntime({ sessionId, projectPath: '/project',
    launchConfig: () => ({ workspace: '/project', trusted: true, sessionId }) });
  const internal = runtime as any;
  const connecting = internal.connectBridgeClient('/unused', internal.generation, false);
  const rejected = assert.rejects(connecting, /superseded/);
  await nextTurn();
  assert.equal(connected.length, 1);
  const replacement = new EventEmitter();
  internal.generation++;
  internal.wireClient(replacement, internal.generation);
  internal.verifiedRealtimeAudio = true;
  internal.setState({ status: 'connected' });
  hello.resolve({ server_name: 'old', protocol_version: 'old', capabilities: { realtime_audio: false } });
  await rejected;
  assert.deepEqual(closed, connected);
  assert.equal(internal.client, replacement);
  assert.equal(runtime.realtimeAudioSupported, true);
  assert.equal(runtime.connectionState.status, 'connected');
  internal.client = null;
  await runtime.dispose();
});

class WorkspaceClient extends EventEmitter {
  calls: unknown[] = [];
  closes = 0;
  cwd = '/project';
  directories: string[] = [];
  close() { this.closes++; }
  sendPrompt(...args: unknown[]) { this.calls.push(['prompt', ...args]); }
  sendCommand(command: unknown) { this.calls.push(['command', command]); }
  async getWorkspaceState() { return { cwd: this.cwd, additional_directories: [...this.directories] }; }
  async setWorkingDirectory(request: SetWorkingDirectoryRequest) {
    this.calls.push(['cd', request]); this.cwd = request.path;
    return { status: 'ok' as const, cwd: this.cwd, changed: true, transcript_relocated: true };
  }
  async addWorkingDirectory(path: string) {
    this.calls.push(['add-dir', path]); this.directories.push(path);
    return this.getWorkspaceState();
  }
}

function connectedRuntime(t: TestContext) {
  const runtime = new SessionRuntime({ sessionId, projectPath: '/project', launchConfig: () => ({ workspace: '/project', trusted: true, sessionId }) });
  const client = new WorkspaceClient();
  Object.assign(runtime as any, { client, activeWorkspace: '/project', activeWorkspaceTrusted: true });
  (runtime as any).setState({ status: 'connected' });
  t.after(() => runtime.dispose());
  return { runtime, client };
}

test('a rejected tool result preserves the live turn and allows the next prompt after turn end', async t => {
  const { runtime, client } = connectedRuntime(t);
  const internal = runtime as any;
  internal.wireClient(client, internal.generation);
  await runtime.sendPrompt('first', [], 71);
  client.emit('event', { type: 'turn_started', turn_id: 71 });
  client.emit('error', new BridgeEventValidationError('tool_use_result', new Error('invalid tool result display body')));
  assert.equal(runtime.connectionState.status, 'connected');
  assert.equal(runtime.hasActiveWork, true);
  client.emit('event', { type: 'turn_ended', outcome: { type: 'end_turn' }, cost: { total_usd: 0 } });
  await nextTurn();
  assert.equal(runtime.hasActiveWork, false);
  await runtime.sendPrompt('next', [], 72);
  assert.deepEqual(client.calls.filter((row: any) => row[0] === 'prompt').map((row: any) => row[1]), ['first', 'next']);
  client.emit('error', new Error('transport failure'));
  assert.equal(runtime.connectionState.status, 'error');
});

test('audio admission and workspace/archive lifecycle exclude one another on the same runtime', t => {
  const { runtime } = connectedRuntime(t);
  const release = runtime.retainAudioOperation();
  assert.equal(runtime.hasActiveWork, true);
  assert.throws(() => runtime.beginWorkspaceChange(), /active work/);
  assert.throws(() => runtime.beginArchive(), /active work/);
  release(); release();
  assert.equal(runtime.hasActiveWork, false);
  const endChange = runtime.beginWorkspaceChange();
  assert.throws(() => runtime.retainAudioOperation(), /changing/);
  endChange();
  const endArchive = runtime.beginArchive();
  assert.throws(() => runtime.retainAudioOperation(), /changing/);
  endArchive();
});

test('audio admitted while a restart callback waits prevents stopping the owner', async t => {
  const { runtime } = connectedRuntime(t), entered = deferred<void>(), finish = deferred<void>();
  const restarting = runtime.restart(async () => { entered.resolve(undefined); await finish.promise; });
  await entered.promise;
  const release = runtime.retainAudioOperation();
  finish.resolve(undefined);
  await assert.rejects(restarting, /Stop audio/);
  assert.equal(runtime.connectionState.status, 'connected');
  release();
});

test('manager close and project removal preserve an owner with admitted audio', async t => {
  const manager = new SessionRuntimeManager({ launchConfig: ref => ({ workspace: ref.projectPath, sessionId: ref.sessionId, trusted: true }) });
  t.after(() => manager.dispose());
  const ref = { projectPath: '/project', sessionId };
  const runtime = await manager.ensure(ref, false);
  (runtime as any).setState({ status: 'connected' });
  const release = runtime.retainAudioOperation();
  await assert.rejects(manager.closeSession(ref), /active work/);
  await assert.rejects(manager.closeProject(ref.projectPath), /active turns/);
  assert.equal(manager.get(sessionId), runtime);
  release();
  await manager.closeSession(ref);
  assert.equal(manager.get(sessionId), undefined);
});

function selectedResumeRuntime(t: TestContext, timeoutMs = 1500, envelopeEvents = false) {
  const runtime = new SessionRuntime({ sessionId, projectPath: '/project', sessionResumeTimeoutMs: timeoutMs,
    envelopeEvents, launchConfig: () => ({ workspace: '/project', trusted: true, sessionId }) });
  const acknowledgement = deferred<void | { historyBefore?: string }>(), restored: string[] = [];
  const client = Object.assign(new WorkspaceClient(), {
    resumeSessionFromTranscript: (id: string, path: string) => {
      client.calls.push(['resume-selected', id, path]);
      return acknowledgement.promise;
    },
  });
  runtime.sessionMode = 'code';
  const internal = runtime as any;
  Object.assign(internal, { client, activeWorkspace: '/project', activeWorkspaceTrusted: true, generation: 1,
    ensureModelProviderCredential: async () => {},
    restoreModel: async () => { restored.push('model'); },
    restorePermissionMode: async () => { restored.push('permission'); },
    restoreFastMode: async () => { restored.push('fast'); },
  });
  internal.wireClient(client, 1);
  internal.setState({ status: 'connected' });
  t.after(() => runtime.dispose());
  return { runtime, client, acknowledgement, restored };
}

function resumeProof(client: WorkspaceClient, id = sessionId) {
  client.emit('event', { type: 'session_resumed', mode: 'code', session_id: id, messages: [] });
  client.emit('event', { type: 'model_changed', model: 'anthropic/restored-model' });
}

test('selected resume installs its native display cursor before publishing the replay base', async t => {
  const { runtime, client, acknowledgement } = selectedResumeRuntime(t, 1500, true);
  const uuid = '11111111-2222-4333-8444-555555555556';
  const opening = runtime.resumeOwnedSession('/saved/session.jsonl');
  resumeProof(client);
  assert.equal(runtime.needsSessionResume, true);
  assert.equal(runtime.replaySnapshot().some(row => row.event.type === 'session_resumed'), false);
  acknowledgement.resolve({ historyBefore: uuid });
  await opening;
  assert.equal(runtime.needsSessionResume, false);
  assert.deepEqual(runtime.replaySnapshot().find(row => row.event.type === 'session_resumed')?.historyBefore, { uuid });
  assert.deepEqual(runtime.remoteView().historyBefore, { uuid });
});

test('cold resume publishes display history while the action gate and selected resume are still pending', async t => {
  const f = selectedResumeRuntime(t);
  type Preview = Extract<ClientEvent, { type: 'session_resumed' }>;
  const display = deferred<Preview>();
  const previews: Preview[] = [];
  Object.assign(f.client, { captureColdResumePreview: (id: string, path: string, mode: string) => {
    f.client.calls.push(['preview', id, path, mode]);
    return display.promise;
  } });
  const selectedPath = '/saved/selected.jsonl';
  const resuming = f.runtime.resumeOwnedSession(selectedPath, preview => previews.push(preview));
  assert.deepEqual(f.client.calls.slice(0, 2), [
    ['preview', sessionId, selectedPath, 'code'],
    ['resume-selected', sessionId, selectedPath],
  ]);
  const excerpt = { type: 'session_resumed', session_id: sessionId, mode: 'code', messages: [] } satisfies Preview;
  display.resolve(excerpt);
  await nextTurn();
  assert.deepEqual(previews, [excerpt]);
  assert.equal(f.runtime.needsSessionResume, true);
  assert.deepEqual(f.restored, []);
  await assert.rejects(f.runtime.dispatchCommand({ type: 'get_conversation_controls' }), /being resumed/);

  resumeProof(f.client);
  f.acknowledgement.resolve(undefined);
  await resuming;
  assert.deepEqual(previews, [excerpt]);
  assert.deepEqual(f.restored, ['model', 'permission', 'fast']);
  assert.equal(f.runtime.needsSessionResume, false);
});

test('rejecting a selected resume fences off its late display preview', async t => {
  const f = selectedResumeRuntime(t);
  type Preview = Extract<ClientEvent, { type: 'session_resumed' }>;
  const display = deferred<Preview>();
  let previews = 0;
  Object.assign(f.client, { captureColdResumePreview: () => display.promise });
  const resuming = f.runtime.resumeOwnedSession('/saved/selected.jsonl', () => { previews++; });
  const rejected = assert.rejects(resuming, /source changed/);
  f.acknowledgement.reject(new Error('source changed'));
  await rejected;
  display.resolve({ type: 'session_resumed', session_id: sessionId, mode: 'code', messages: [] });
  await nextTurn();
  assert.equal(previews, 0);
  assert.equal(f.runtime.needsSessionResume, true);
});

test('history resume completes while account hydration remains pending', async t => {
  const f = selectedResumeRuntime(t), internal = f.runtime as any;
  const credentials = deferred<void>();
  let waiting = false;
  internal.opts.resolveProviderAccounts = async () => { waiting = true; await credentials.promise; return undefined; };
  delete internal.ensureModelProviderCredential;
  const hydration = f.runtime.refreshProviderAccounts();
  assert.equal(waiting, true);
  const resuming = f.runtime.resumeOwnedSession('/saved/selected.jsonl');
  resumeProof(f.client); f.acknowledgement.resolve(undefined);
  await resuming;
  assert.equal(f.runtime.needsSessionResume, false);
  assert.deepEqual(f.restored, ['model', 'permission', 'fast']);
  credentials.resolve(undefined); await hydration;
});

test('a prompt joins background credential hydration and dispatches only after engine acknowledgement', async t => {
  const f = connectedRuntime(t), internal = f.runtime as any;
  const credentials = deferred<any>();
  let reads = 0;
  internal.opts.resolveProviderAccounts = () => { reads++; return credentials.promise; };
  internal.credentialRoutingSettings = {};
  internal.selectedModelReference = 'provider/model';
  const warmup = f.runtime.refreshProviderAccounts();
  const prompt = f.runtime.sendPrompt('hello');
  await nextTurn();
  assert.equal(reads, 1);
  assert.equal(f.client.calls.length, 0, 'no prompt can reach the engine before account hydration');
  credentials.resolve({ providerAccounts: { accounts: [] }, providerAccountCredentials: {} });
  await nextTurn();
  const update = f.client.calls.find((row: any) => row[1]?.type === 'provider_accounts') as any;
  assert.ok(update);
  assert.equal(f.client.calls.some((row: any) => row[0] === 'prompt'), false);
  f.client.emit('event', { type: 'provider_accounts_updated', operation_id: update[1].operation_id });
  await warmup; await prompt;
  assert.equal(f.client.calls.filter((row: any) => row[0] === 'prompt').length, 1);
});

test('account hydration cannot inject into a replacement connection after an asynchronous read', async t => {
  const f = connectedRuntime(t), internal = f.runtime as any;
  const credentials = deferred<any>();
  internal.opts.resolveProviderAccounts = () => credentials.promise;
  const hydration = f.runtime.refreshProviderAccounts();
  const rejected = assert.rejects(hydration, /interrupted/);
  internal.generation++;
  internal.client = new WorkspaceClient();
  credentials.resolve({ providerAccounts: { accounts: [] }, providerAccountCredentials: {} });
  await rejected;
  assert.deepEqual(f.client.calls, []);
  assert.deepEqual(internal.client.calls, []);
});

test('an account mutation refreshes after an older background read instead of reusing stale credentials', async t => {
  const f = connectedRuntime(t), internal = f.runtime as any;
  const oldCredentials = deferred<any>();
  const launch = (revision: number) => ({ providerAccounts: { accounts: [], configRevision: revision }, providerAccountCredentials: {} });
  let reads = 0;
  internal.opts.resolveProviderAccounts = () => ++reads === 1 ? oldCredentials.promise : Promise.resolve(launch(2));
  const send = f.client.sendCommand.bind(f.client);
  f.client.sendCommand = (command: any) => {
    send(command);
    if (command.type === 'provider_accounts') queueMicrotask(() => f.client.emit('event', { type: 'provider_accounts_updated', operation_id: command.operation_id }));
  };
  const warmup = f.runtime.refreshProviderAccounts();
  const changed = f.runtime.refreshProviderAccounts(true);
  assert.equal(reads, 1);
  oldCredentials.resolve(launch(1));
  await warmup; await changed;
  assert.equal(reads, 2);
  assert.deepEqual(f.client.calls.map((row: any) => JSON.parse(row[1].request_json).configRevision), [1, 2]);
});

test('a manager-captured source is used by automatic recovery of that runtime', async (t) => {
  const ref = { projectPath: '/project', sessionId, mode: 'code' as const };
  const selectedPath = '/saved/selected-copy.jsonl', selectedCalls: string[] = [];
  const manager = new SessionRuntimeManager({
    launchConfig: () => ({ workspace: ref.projectPath, trusted: true, sessionId }),
    captureSessionSource: async (owner, runtime, scheduled) => {
      assert.equal(owner.sessionId, sessionId);
      assert.equal(runtime, manager.get(sessionId));
      assert.equal(scheduled, false);
      return selectedPath;
    },
  });
  t.after(() => manager.dispose());
  const runtime = await manager.ensure(ref, false, undefined, undefined, 'code');
  const internal = runtime as any;
  assert.equal(internal.opts.onFirstPromptSent(), true);
  await (manager as any).sourceCapturePending.get(sessionId);
  assert.equal((manager as any).sessionTranscriptPaths.get(sessionId), selectedPath);

  const child = new EventEmitter(), client = new WorkspaceClient();
  Object.assign(client, { resumeSessionFromTranscript: (id: string, path: string) => {
    selectedCalls.push(path);
    queueMicrotask(() => resumeProof(client, id));
    return Promise.resolve();
  } });
  Object.assign(internal, {
    child, desiredRunning: true, sessionHasHistory: true, draftSessionMode: undefined,
    draftModeRestorationRequired: false, activeWorkspace: ref.projectPath, activeWorkspaceTrusted: true,
    ensureModelProviderCredential: async () => {}, restoreModel: async () => {},
    restorePermissionMode: async () => {}, restoreFastMode: async () => {}, requestAudioSessionContext: () => {},
    stopBridge: async () => { internal.child = null; internal.client = null; ++internal.generation; },
    startInternal: async (publishConnected: boolean) => {
      assert.equal(publishConnected, false);
      internal.child = new EventEmitter();
      internal.wireClient(client, internal.generation);
    },
  });
  internal.setState({ status: 'connected' });
  internal.managedChildExited(child, 1, null, true);
  await runtime.start();
  assert.deepEqual(selectedCalls, [selectedPath]);
  assert.ok(!client.calls.some((call: any) => call[0] === 'command' && call[1].type === 'resume_session'));
  assert.equal(runtime.needsSessionResume, false);
  assert.equal(runtime.connectionState.status, 'connected');
});

test('a delayed source capture cannot retarget a replacement runtime', async (t) => {
  const ref = { projectPath: '/project', sessionId, mode: 'code' as const };
  const capture = deferred<string>(), entered = deferred<void>();
  const manager = new SessionRuntimeManager({
    launchConfig: () => ({ workspace: ref.projectPath, trusted: true, sessionId }),
    captureSessionSource: async () => { entered.resolve(undefined); return capture.promise; },
  });
  t.after(() => manager.dispose());
  const old = await manager.ensure(ref, false, undefined, undefined, 'code');
  assert.equal((old as any).opts.onFirstPromptSent(), true);
  await entered.promise;
  const pending = (manager as any).sourceCapturePending.get(sessionId) as Promise<void>;
  await manager.closeSession(ref);
  const replacement = await manager.ensure(ref, false, undefined, undefined, 'code');
  (replacement as any).setState({ status: 'connected' });
  await manager.openSession(ref, false, undefined, false, '/saved/new-copy.jsonl');
  capture.resolve('/saved/old-copy.jsonl');
  await pending;
  assert.equal(manager.get(sessionId), replacement);
  assert.equal((manager as any).sessionTranscriptPaths.get(sessionId), '/saved/new-copy.jsonl');
  assert.equal((replacement as any).ownedTranscriptPath, '/saved/new-copy.jsonl');
});

test('a durable draft capture binds the exact source to its new runtime', async (t) => {
  const ref = { projectPath: '/project', sessionId, mode: 'code' as const };
  const originalStart = SessionRuntime.prototype.start;
  SessionRuntime.prototype.start = async function () { (this as any).setState({ status: 'connected' }); };
  const manager = new SessionRuntimeManager({
    launchConfig: () => ({ workspace: ref.projectPath, trusted: true, sessionId }),
    captureSessionSource: async (_owner, _runtime, scheduled) => {
      assert.equal(scheduled, true);
      return '/saved/durable-draft.jsonl';
    },
  });
  t.after(async () => { SessionRuntime.prototype.start = originalStart; await manager.dispose(); });
  const runtime = await manager.openSession(ref, true, undefined, false, undefined, undefined, 'Scheduled task');
  assert.equal((manager as any).sessionTranscriptPaths.get(sessionId), '/saved/durable-draft.jsonl');
  assert.equal((runtime as any).ownedTranscriptPath, '/saved/durable-draft.jsonl');
});

test('a delayed durable draft capture cannot replace or remove a new runtime', async (t) => {
  const ref = { projectPath: '/project', sessionId, mode: 'code' as const };
  const capture = deferred<string>(), entered = deferred<void>();
  const originalStart = SessionRuntime.prototype.start;
  SessionRuntime.prototype.start = async function () { (this as any).setState({ status: 'connected' }); };
  const manager = new SessionRuntimeManager({
    launchConfig: () => ({ workspace: ref.projectPath, trusted: true, sessionId }),
    captureSessionSource: async () => { entered.resolve(undefined); return capture.promise; },
  });
  t.after(async () => { SessionRuntime.prototype.start = originalStart; await manager.dispose(); });
  const opening = manager.openSession(ref, true, undefined, false, undefined, undefined, 'Scheduled task');
  const rejected = assert.rejects(opening, /session runtime changed/);
  await entered.promise;
  await manager.closeSession(ref);
  const replacement = await manager.ensure(ref, false, undefined, undefined, 'code');
  (manager as any).sessionTranscriptPaths.set(sessionId, '/saved/new-copy.jsonl');
  replacement.rememberTranscriptSelection('/saved/new-copy.jsonl');
  capture.resolve('/saved/old-copy.jsonl');
  await rejected;
  assert.equal(manager.get(sessionId), replacement);
  assert.equal((manager as any).sessionTranscriptPaths.get(sessionId), '/saved/new-copy.jsonl');
  assert.equal((replacement as any).ownedTranscriptPath, '/saved/new-copy.jsonl');
});

test('a failed owned restore cannot be reused as ready and retries require full engine proof', async t => {
  for (const firstOperation of ['open', 'restart'] as const) {
    await t.test(firstOperation, async t => {
      const manager = new SessionRuntimeManager({ resolveSavedTranscript: async () => ({ path: '/saved/session.jsonl', mode: 'code' as const }), launchConfig: ref => ({ workspace: ref.projectPath, trusted: true, sessionId: ref.sessionId }) });
      t.after(() => manager.dispose());
      const ref = { projectPath: '/project', sessionId }, runtime = await manager.ensure({ ...ref, mode: 'code' }, false), internal = runtime as any;
      let requests = 0;
      const acknowledgement = deferred<void>();
      const client = Object.assign(new WorkspaceClient(), {
        resumeSessionFromTranscript: async () => {
          if (++requests === 1) throw new Error('selected transcript RPC transient failure');
          await acknowledgement.promise;
        },
      });
      Object.assign(internal, { activeWorkspace: '/project', activeWorkspaceTrusted: true, ownedTranscriptPath: '/saved/session.jsonl',
        sessionHasHistory: firstOperation === 'restart', ensureModelProviderCredential: async () => {},
        restoreModel: async () => {}, restorePermissionMode: async () => {}, restoreFastMode: async () => {} });
      internal.wireClient(client, internal.generation);
      runtime.start = async () => { internal.setState({ status: 'connected' }); };
      runtime.restart = async () => { internal.setState({ status: 'connected' }); };
      if (firstOperation === 'restart') internal.setState({ status: 'connected' });
      await assert.rejects(firstOperation === 'open' ? manager.openSession(ref) : manager.restart(ref), /RPC transient failure/);
      assert.equal(runtime.connectionState.status, 'connected');
      assert.equal(runtime.needsSessionResume, true);
      assert.throws(() => runtime.sendPrompt('must not overwrite unrestored history'), /Resume this chat/);
      await assert.rejects(runtime.dispatchCommand({ type: 'list_models' }), /Resume this chat/);
      assert.throws(() => runtime.beginWorkspaceChange(), /Resume this chat/);
      await assert.rejects(runtime.manageCron({ action: 'list' }), /Resume this chat/);
      await assert.rejects(runtime.runScheduledTurn('run', { automation: { model: 'test/model' } } as any), /must be resumed/);
      // Reconnecting the same process also cannot certify the failed restore.
      internal.liveConnectionRecovered = true;
      let ready = false;
      const retry = manager.openSession(ref).then(() => { ready = true; });
      await nextTurn();
      assert.equal(requests, 2);
      assert.equal(ready, false);
      resumeProof(client); await nextTurn();
      assert.equal(ready, false, 'matching UUID/model alone do not acknowledge the selected transcript RPC');
      acknowledgement.resolve(undefined); await retry;
      assert.equal(runtime.needsSessionResume, false);
      assert.equal(ready, true);
      await runtime.dispatchCommand({ type: 'list_models' });
    });
  }
});

test('opening during a restart waits for its real resume without issuing a second restore', async t => {
  const manager = new SessionRuntimeManager({ launchConfig: ref => ({ workspace: ref.projectPath, trusted: true, sessionId: ref.sessionId }) });
  t.after(() => manager.dispose());
  const ref = { projectPath: '/project', sessionId }, runtime = await manager.ensure({ ...ref, mode: 'code' }, false), internal = runtime as any;
  let requests = 0;
  const acknowledgement = deferred<void>();
  const client = Object.assign(new WorkspaceClient(), { resumeSessionFromTranscript: () => { requests++; return acknowledgement.promise; } });
  Object.assign(internal, { activeWorkspace: '/project', activeWorkspaceTrusted: true, ownedTranscriptPath: '/saved/session.jsonl',
    sessionHasHistory: true, ensureModelProviderCredential: async () => {},
    restoreModel: async () => {}, restorePermissionMode: async () => {}, restoreFastMode: async () => {} });
  internal.wireClient(client, internal.generation); internal.setState({ status: 'connected' });
  runtime.restart = async guard => { guard?.(); };
  const restarting = manager.restart(ref);
  await nextTurn(); assert.equal(requests, 1);
  let ready = false;
  const opening = manager.openSession(ref).then(() => { ready = true; });
  await nextTurn(); assert.equal(ready, false);
  resumeProof(client); await nextTurn(); assert.equal(ready, false);
  acknowledgement.resolve(undefined); await restarting; await opening;
  assert.equal(requests, 1);
  assert.equal(ready, true);
  await assert.rejects(manager.restart(ref, () => { throw new Error('restart refused'); }), /restart refused/);
  assert.equal(await manager.openSession(ref), runtime, 'a refused restart retains the healthy restored owner');
});

test('a restart arriving during a cold open joins its owned restore without a second resume or process', async t => {
  const manager = new SessionRuntimeManager({ resolveSavedTranscript: async () => ({ path: '/saved/session.jsonl', mode: 'code' as const }), launchConfig: ref => ({ workspace: ref.projectPath, trusted: true, sessionId: ref.sessionId }) });
  t.after(() => manager.dispose());
  const ref = { projectPath: '/project', sessionId }, runtime = await manager.ensure({ ...ref, mode: 'code' }, false), internal = runtime as any;
  const start = deferred<void>(), acknowledgement = deferred<void>();
  let requests = 0, restarts = 0;
  const client = Object.assign(new WorkspaceClient(), { resumeSessionFromTranscript: () => {
    requests++;
    if (requests === 1) return acknowledgement.promise;
    queueMicrotask(() => resumeProof(client));
    return Promise.resolve();
  } });
  Object.assign(internal, { activeWorkspace: '/project', activeWorkspaceTrusted: true, ownedTranscriptPath: '/saved/session.jsonl',
    sessionHasHistory: true, ensureModelProviderCredential: async () => {},
    restoreModel: async () => {}, restorePermissionMode: async () => {}, restoreFastMode: async () => {} });
  internal.wireClient(client, internal.generation);
  runtime.start = async () => { await start.promise; internal.setState({ status: 'connected' }); };
  runtime.restart = async guard => { guard?.(); restarts++; };
  const opening = manager.openSession(ref), restarting = manager.restart(ref);
  start.resolve(undefined); await nextTurn();
  assert.equal(requests, 1); assert.equal(restarts, 0);
  resumeProof(client); acknowledgement.resolve(undefined);
  await opening; await restarting;
  assert.equal(requests, 1); assert.equal(restarts, 0);
});

function resumeInteractions(t: TestContext, timeoutMs = 1500) {
  const f = selectedResumeRuntime(t, timeoutMs), internal = f.runtime as any;
  const scopes = new Map<number, ReturnType<typeof deferred<{ request_id: number; background_owned: boolean }>>>();
  const sent: Array<{ channel: string; payload: any }> = [], decisions: unknown[] = [];
  Object.assign(f.client, {
    requestPermissionScope: (id: number) => {
      const scope = deferred<{ request_id: number; background_owned: boolean }>(); scopes.set(id, scope); return scope.promise;
    },
    approvePermission: (id: number, response: unknown) => decisions.push(['approve', id, response]),
    denyPermission: (id: number) => decisions.push(['deny', id]),
    approveComputerAccess: (id: number, response: unknown) => decisions.push(['computer', id, response]),
    denyComputerAccess: (id: number) => decisions.push(['deny-computer', id]),
    answerAskUserQuestion: (id: number, answers: unknown) => decisions.push(['answer', id, answers]),
    cancelAskUserQuestion: (id: number) => decisions.push(['cancel-question', id]),
  });
  internal.broadcast = (channel: string, payload: unknown) => sent.push({ channel, payload });
  const request = (id: number) => ({ request_id: id, kind: { type: 'tool_use_confirm' as const,
    tool_name: 'Bash', tool_input_json: '{"command":"echo deferred"}', default_allow: false } });
  const receive = (id: number) => internal.receivePermissionRequest(f.client, 1, request(id)) as Promise<void>;
  const scope = async (id: number, background_owned: boolean) => {
    assert.ok(scopes.has(id), 'the real permission path must query SDK ownership');
    scopes.get(id)!.resolve({ request_id: id, background_owned }); await nextTurn();
  };
  const computer = (id: number) => f.client.emit('computerAccess', { request_id: id, reason: 'resume deferred automation',
    apps: [{ label: 'Terminal' }], tier: 'full', clipboard_read: false, clipboard_write: false, system_key_combos: false });
  const question = (id: number) => f.client.emit('event', { type: 'ask_user_question', request: { request_id: id,
    questions: [{ question: 'Resume mode?', header: 'Mode', options: [{ label: 'Safe', description: 'Keep safeguards' }], multi_select: false }] } });
  return { ...f, internal, scopes, sent, decisions, receive, request, scope, computer, question };
}

test('selected resume foreground permissions are broadcast and answerable without inventing a prompt turn', async (t) => {
  for (const allow of [true, false]) {
    const f = resumeInteractions(t), pending = f.runtime.resumeOwnedSession('/saved/selected.jsonl');
    void pending.catch(() => undefined);
    assert.equal(f.runtime.turnActive, false);
    const receiving = f.receive(7);
    assert.equal(f.internal.permissionScopeChecks.size, 1);
    assert.equal(f.sent.some(entry => entry.channel === 'lingxi:permission'), false);
    await f.scope(7, false); await receiving;
    const forwarded = f.sent.find(entry => entry.channel === 'lingxi:permission')?.payload;
    assert.equal(forwarded?.request_id, 7);
    assert.equal(forwarded?.backgroundOwned, false);
    assert.equal(f.runtime.pendingInteractions, 1);
    assert.equal(f.runtime.turnActive, false);
    if (allow) f.runtime.approvePermission(7); else f.runtime.denyPermission(7);
    assert.deepEqual(f.decisions, allow ? [['approve', 7, { type: 'allow_once' }]] : [['deny', 7]]);
    assert.equal(f.runtime.pendingInteractions, 0);
    resumeProof(f.client); f.acknowledgement.resolve(undefined); await pending;
    assert.equal(f.runtime.turnActive, false);
  }
});

test('resume approvals can cross multiple ordinary deadlines and complete after the user answers', async (t) => {
  const f = resumeInteractions(t, 15);
  let complete = false;
  const pending = f.runtime.resumeOwnedSession('/saved/selected.jsonl').then(() => { complete = true; });
  void pending.catch(() => undefined);
  const receiving = f.receive(7); await f.scope(7, false); await receiving;
  resumeProof(f.client); f.acknowledgement.resolve(undefined);
  await new Promise(resolve => setTimeout(resolve, 65));
  assert.equal(complete, false, 'waiting for a human decision must not consume the ordinary resume deadline');
  assert.equal(f.internal.pendingPermissionIds.has(7), true);
  assert.deepEqual(f.restored, []);
  f.runtime.approvePermission(7);
  await pending;
  assert.equal(complete, true);
  assert.deepEqual(f.restored, ['model', 'permission', 'fast']);
});

test('resume tool, question and computer approval events remain owned after proof until RPC acknowledgement and tool completion', async (t) => {
  const f = resumeInteractions(t);
  let complete = false;
  const pending = f.runtime.resumeOwnedSession('/saved/selected.jsonl').then(() => { complete = true; });
  void pending.catch(() => undefined);
  f.client.emit('event', { type: 'tool_use_started', id: 'deferred-shell', tool: 'Bash', input_json: '{}',
    header: { verb: 'shell', label: 'Running shell command', title: 'Running shell command' } });
  resumeProof(f.client); await nextTurn();
  assert.equal(complete, false);
  assert.deepEqual(f.restored, []);
  f.client.emit('permission', f.request(7)); await f.scope(7, false);
  f.computer(8); f.question(9);
  assert.equal(f.runtime.pendingInteractions, 3);
  assert.equal(f.runtime.turnActive, false);
  assert.equal(f.sent.some(entry => entry.payload?.type === 'tool_use_started' && entry.payload.id === 'deferred-shell'), true);
  assert.equal(f.sent.some(entry => entry.payload?.type === 'ask_user_question' && entry.payload.request.request_id === 9), true);
  assert.equal(f.sent.some(entry => entry.channel === 'lingxi:computerAccess' && entry.payload.request_id === 8), true);
  f.runtime.approvePermission(7);
  const computerAnswer = { granted_apps: ['Terminal'], clipboard_read: false, clipboard_write: false, system_key_combos: false };
  f.runtime.approveComputerAccess(8, computerAnswer);
  f.runtime.answerAskUserQuestion(9, { 'Resume mode?': 'Safe' });
  assert.deepEqual(f.decisions, [
    ['approve', 7, { type: 'allow_once' }], ['computer', 8, computerAnswer], ['answer', 9, { 'Resume mode?': 'Safe' }],
  ]);
  f.acknowledgement.resolve(undefined); await nextTurn();
  assert.equal(complete, false, 'RPC acknowledgement cannot release a tool which has not finished');
  assert.deepEqual(f.restored, []);
  f.client.emit('event', { type: 'tool_use_result', id: 'deferred-shell', tool: 'Bash', result_json: '"ok"',
    is_error: false, display: { body_lines: 1 } });
  await pending;
  assert.equal(f.sent.some(entry => entry.payload?.type === 'tool_use_result' && entry.payload.id === 'deferred-shell'), true);
  assert.deepEqual(f.restored, ['model', 'permission', 'fast']);
  assert.equal(f.runtime.turnActive, false);
});

test('a deferred foreground permission scope cannot attach after resume rejection, timeout, connection or owner replacement', async (t) => {
  for (const interruption of ['rejection', 'timeout', 'connection', 'generation', 'client'] as const) {
    const f = resumeInteractions(t);
    const pending = f.runtime.resumeOwnedSession('/saved/selected.jsonl');
    const rejected = assert.rejects(pending, /rejected|timed out|disconnected|interrupted/);
    const receiving = f.receive(7);
    if (interruption === 'rejection') f.acknowledgement.reject(new Error('selected copy rejected'));
    else if (interruption === 'timeout') f.acknowledgement.reject(new Error('selected transcript RPC timed out'));
    else if (interruption === 'connection') f.client.emit('close', 1006, 'lost connection');
    else if (interruption === 'generation' || interruption === 'client') {
      if (interruption === 'generation') f.internal.generation++;
      else f.internal.client = new WorkspaceClient();
      f.internal.rejectPendingSessionResume(new Error('session resume was interrupted'));
    }
    await rejected;
    await f.scope(7, false); await receiving;
    assert.equal(f.internal.pendingPermissionIds.size, 0, interruption);
    assert.equal(f.internal.permissionScopeChecks.size, 0, interruption);
    assert.equal(f.sent.some(entry => entry.channel === 'lingxi:permission'), false, interruption);
    assert.deepEqual(f.decisions, []);
    assert.deepEqual(f.restored, []);
  }
});

test('an old deferred permission cannot join a new resume on the same client and generation', async (t) => {
  const f = resumeInteractions(t);
  const first = f.runtime.resumeOwnedSession('/saved/copy-A.jsonl');
  const firstRejected = assert.rejects(first, /copy A rejected/);
  const receiving = f.receive(7), firstOwner = f.internal.pendingSessionResume;
  f.acknowledgement.reject(new Error('copy A rejected')); await firstRejected;
  const secondAck = deferred<void>();
  f.client.resumeSessionFromTranscript = () => secondAck.promise;
  const second = f.runtime.resumeOwnedSession('/saved/copy-B.jsonl');
  assert.notEqual(f.internal.pendingSessionResume, firstOwner);
  await f.scope(7, false); await receiving;
  assert.equal(f.internal.pendingPermissionIds.size, 0);
  assert.equal(f.sent.some(entry => entry.channel === 'lingxi:permission' && entry.payload.request_id === 7), false);
  const currentReceiving = f.receive(8); await f.scope(8, false); await currentReceiving;
  f.runtime.denyPermission(8);
  assert.deepEqual(f.decisions, [['deny', 8]]);
  resumeProof(f.client); secondAck.resolve(undefined); await second;
});

test('replaced client tool, question and computer events cannot join a new resume at the same generation', async (t) => {
  const f = resumeInteractions(t), first = f.runtime.resumeOwnedSession('/saved/copy-A.jsonl');
  const firstRejected = assert.rejects(first, /copy A rejected/);
  f.acknowledgement.reject(new Error('copy A rejected')); await firstRejected;
  const secondAck = deferred<void>();
  const replacement = Object.assign(new WorkspaceClient(), { resumeSessionFromTranscript: () => secondAck.promise });
  f.internal.client = replacement;
  f.internal.wireClient(replacement, 1);
  const second = f.runtime.resumeOwnedSession('/saved/copy-B.jsonl');
  void second.catch(() => undefined);
  const before = f.sent.length;
  f.computer(8); f.question(9);
  f.client.emit('event', { type: 'tool_use_started', id: 'old-connection', tool: 'Bash', input_json: '{}',
    header: { verb: 'shell', label: 'Running shell command', title: 'Running shell command' } });
  f.client.emit('close', 1006, 'retired connection');
  f.client.emit('error', new Error('retired connection failure'));
  assert.equal(f.runtime.connectionState.status, 'connected');
  assert.equal(f.runtime.pendingInteractions, 0);
  assert.equal(f.sent.slice(before).some(entry => entry.channel === 'lingxi:computerAccess'
    || ['ask_user_question', 'tool_use_started'].includes(entry.payload?.type)), false);
  resumeProof(replacement); secondAck.resolve(undefined); await second;
});

test('resume rejection and timeout retire their foreground dialogs while preserving background worker permissions', async (t) => {
  for (const interruption of ['rejection', 'timeout'] as const) {
    const f = resumeInteractions(t);
    const pending = f.runtime.resumeOwnedSession('/saved/selected.jsonl');
    const rejected = assert.rejects(pending, /rejected|timed out/);
    const foreground = f.receive(7); await f.scope(7, false); await foreground;
    const background = f.receive(10); await f.scope(10, true); await background;
    f.computer(8); f.question(9);
    assert.equal(f.runtime.pendingInteractions, 4);
    if (interruption === 'rejection') f.acknowledgement.reject(new Error('selected copy rejected'));
    else f.acknowledgement.reject(new Error('selected transcript RPC timed out'));
    await rejected;
    assert.equal(f.runtime.pendingInteractions, 1);
    assert.equal(f.internal.pendingPermissionIds.has(7), false);
    assert.equal(f.internal.pendingPermissionIds.get(10)?.backgroundOwned, true);
    assert.equal(f.internal.pendingComputerAccessIds.size, 0);
    assert.equal(f.internal.pendingAskUserQuestionIds.size, 0);
    assert.throws(() => f.runtime.approvePermission(7), /not pending/);
    assert.throws(() => f.runtime.denyComputerAccess(8), /not pending/);
    assert.throws(() => f.runtime.cancelAskUserQuestion(9), /not pending/);
    f.runtime.denyPermission(10);
    assert.deepEqual(f.decisions, [['deny', 10]]);
    const forwarded = f.sent.length;
    f.computer(18); f.question(19);
    assert.equal(f.internal.pendingComputerAccessIds.size, 0);
    assert.equal(f.internal.pendingAskUserQuestionIds.size, 0);
    assert.equal(f.sent.slice(forwarded).some(entry => entry.channel === 'lingxi:computerAccess'
      || entry.payload?.type === 'ask_user_question'), false);
  }
});

test('workspace lease blocks prompts and public commands while allowing fenced private controls', async (t) => {
  const { runtime, client } = connectedRuntime(t);
  const release = runtime.beginWorkspaceChange();
  assert.equal(runtime.hasActiveWork, true);
  assert.throws(() => runtime.sendPrompt('racing prompt'), /directory is being changed/);
  await assert.rejects(runtime.dispatchCommand({ type: 'list_models' }), /directory is being changed/);
  assert.deepEqual(client.calls, []);
  assert.deepEqual(await runtime.getWorkspaceState(), { cwd: '/project', additional_directories: [] });
  await runtime.setWorkingDirectory({ path: '/next', trust_accepted: true, trusted_directory: '/next' });
  await runtime.addWorkingDirectory('/extra');
  assert.deepEqual(client.calls, [
    ['cd', { path: '/next', trust_accepted: true, trusted_directory: '/next' }], ['add-dir', '/extra'],
  ]);
  release();
  assert.equal(runtime.hasActiveWork, false);
  await runtime.dispatchCommand({ type: 'list_models' });
  assert.deepEqual(client.calls.at(-1), ['command', { type: 'list_models' }]);
});

test('private workspace mutations require a lease and releasing one is idempotent', (t) => {
  const { runtime } = connectedRuntime(t);
  assert.throws(() => runtime.setWorkingDirectory({ path: '/next' }), /not fenced/);
  assert.throws(() => runtime.addWorkingDirectory('/extra'), /not fenced/);
  const first = runtime.beginWorkspaceChange();
  assert.throws(() => runtime.beginWorkspaceChange(), /active work/);
  first(); first();
  const second = runtime.beginWorkspaceChange();
  first();
  assert.equal(runtime.hasActiveWork, true, 'an old release must not unlock a newer workspace operation');
  second();
});

test('workspace lease refuses foreground work, pending interactions, cron, side chats and startup', (t) => {
  const { runtime } = connectedRuntime(t);
  const internal = runtime as any;
  const cases: Array<{ enter(): void; leave(): void }> = [
    { enter: () => { internal.activeTurn = true; }, leave: () => { internal.activeTurn = false; } },
    { enter: () => internal.gitActivity.accept({ type: 'coordinator_status', active_workers: 1 }), leave: () => internal.gitActivity.reset() },
    { enter: () => internal.pendingPermissionIds.set(1, {}), leave: () => internal.pendingPermissionIds.clear() },
    { enter: () => internal.pendingComputerAccessIds.set(1, {}), leave: () => internal.pendingComputerAccessIds.clear() },
    { enter: () => internal.pendingAskUserQuestionIds.add(1), leave: () => internal.pendingAskUserQuestionIds.clear() },
    { enter: () => internal.pendingPromptHydrations.set(Symbol.for('test'), 1), leave: () => internal.pendingPromptHydrations.clear() },
    { enter: () => internal.pendingCron.set('test', {}), leave: () => internal.pendingCron.clear() },
    { enter: () => { internal.activeCronExecutions = 1; }, leave: () => { internal.activeCronExecutions = 0; } },
    { enter: () => internal.liveSideChats.add('side'), leave: () => internal.liveSideChats.clear() },
    { enter: () => internal.pendingSideCreates.add('side'), leave: () => internal.pendingSideCreates.clear() },
    { enter: () => { internal.startPromise = Promise.resolve(); }, leave: () => { internal.startPromise = null; } },
    { enter: () => { internal.archiving = true; }, leave: () => { internal.archiving = false; } },
  ];
  for (const state of cases) {
    state.enter();
    try { assert.throws(() => runtime.beginWorkspaceChange(), /active work/); }
    finally { state.leave(); }
  }
  const release = runtime.beginWorkspaceChange(); release();
});

test('session grants survive a same-UUID runtime remount and cannot be mutated by their caller', async (t) => {
  const manager = new SessionRuntimeManager({ launchConfig: (ref) => ({ workspace: ref.projectPath, sessionId: ref.sessionId, trusted: true }) });
  t.after(() => manager.dispose());
  const grants = ['/extra'];
  const promptDirectories = ['/project', '/extra'];
  manager.setSessionDirectoryGrants(sessionId, grants);
  manager.setSessionPromptDirectories(sessionId, promptDirectories);
  grants.push('/not-granted');
  promptDirectories.push('/not-authorized');
  const original = await manager.ensure({ projectPath: '/project', sessionId }, false);
  const before = await (original as any).opts.launchConfig();
  assert.deepEqual(before.additionalDirectories, ['/extra']);
  assert.deepEqual(before.promptDirectories, ['/project', '/extra']);
  await manager.closeSession({ projectPath: '/project', sessionId });
  const remounted = await manager.ensure({ projectPath: '/next', sessionId }, false);
  const config = await (remounted as any).opts.launchConfig();
  assert.notEqual(remounted, original);
  assert.equal(config.workspace, '/next');
  assert.deepEqual(config.additionalDirectories, ['/extra']);
  assert.deepEqual(config.promptDirectories, ['/project', '/extra']);
});

test('a same-UUID remount overlays new tool environment while retaining its initial root and configuration owner', async (t) => {
  const settings: Record<string, WorkspaceLaunchSettings> = {
    '/project': { environment: { RETAINED: 'first-only', OVERRIDDEN: 'old', HOME: '/home-A', LINGXI_CONFIG_DIR: '/config-A' },
      configHome: '/owner-A', globalConfigPath: '/owner-A/global.toml' },
    '/next': { environment: { OVERRIDDEN: 'new', ADDED: 'next-only', HOME: '/home-B', LINGXI_CONFIG_DIR: '/config-B' },
      configHome: '/owner-B', globalConfigPath: '/owner-B/global.toml' },
  };
  const lookups: string[] = [];
  const firstConfigReady = deferred<void>();
  const manager = new SessionRuntimeManager({
    launchConfig: async (ref) => {
      if (ref.projectPath === '/project') await firstConfigReady.promise;
      return { workspace: ref.projectPath, sessionId: ref.sessionId, trusted: true };
    },
    workspaceSettings: async (projectPath) => { lookups.push(projectPath); return settings[projectPath]!; },
  });
  t.after(() => manager.dispose());
  manager.setSessionProjectRoot(sessionId, '/initial-project');
  const original = await manager.ensure({ projectPath: '/project', sessionId }, false);
  const preparing = (original as any).opts.launchConfig();
  const lookupsWhilePending = [...lookups];
  firstConfigReady.resolve();
  const before = await preparing;
  assert.deepEqual(lookupsWhilePending, ['/project']);
  assert.equal(before.initialProjectRoot, '/initial-project');
  assert.deepEqual(before.settingsEnvironment, settings['/project']!.environment);
  assert.equal(before.configHome, '/owner-A');
  assert.equal(before.globalConfigPath, '/owner-A/global.toml');
  await manager.closeSession({ projectPath: '/project', sessionId });
  const remounted = await manager.ensure({ projectPath: '/next', sessionId }, false);
  const after = await (remounted as any).opts.launchConfig();
  assert.equal(after.workspace, '/next');
  assert.equal(after.initialProjectRoot, '/initial-project');
  assert.deepEqual(after.settingsEnvironment, { RETAINED: 'first-only', OVERRIDDEN: 'new', ADDED: 'next-only', HOME: '/home-B', LINGXI_CONFIG_DIR: '/config-B' });
  assert.equal(after.configHome, '/owner-A');
  assert.equal(after.globalConfigPath, '/owner-A/global.toml');
  assert.deepEqual(lookups, ['/project', '/next']);
});

test('a workspace lease prevents runtime disposal and cache eviction until it is released', async (t) => {
  const manager = new SessionRuntimeManager({ maxCachedRuntimes: 1,
    launchConfig: (ref) => ({ workspace: ref.projectPath, sessionId: ref.sessionId, trusted: true }) });
  t.after(() => manager.dispose());
  const ref = { projectPath: '/project', sessionId, mode: 'code' as const };
  const runtime = await manager.ensure(ref, false);
  const release = runtime.beginWorkspaceChange();
  await assert.rejects(manager.closeSession(ref), /active work/);
  const newer = await manager.ensure({ projectPath: '/next', sessionId: secondId }, false);
  (manager as any).activate(newer);
  assert.equal(manager.get(sessionId), runtime);
  assert.equal(manager.size, 2, 'a workspace transaction may temporarily exceed the cache bound');
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(manager.get(sessionId), undefined);
  assert.equal(manager.get(secondId), newer);
});

test('a dispatched slash keeps its source through a space switch until its turn ends', async (t) => {
  const manager = new SessionRuntimeManager({ maxCachedRuntimes: 1,
    launchConfig: ref => ({ workspace: ref.projectPath, sessionId: ref.sessionId, trusted: true }) });
  t.after(() => manager.dispose());
  const source = { projectPath: '/project', sessionId }, target = { projectPath: '/next', sessionId: secondId };
  const runtime = await manager.ensure(source, false);
  const client = new WorkspaceClient();
  const internal = runtime as any;
  internal.activeWorkspace = source.projectPath;
  internal.activeWorkspaceTrusted = true;
  internal.wireClient(client, internal.generation);
  internal.setState({ status: 'connected' });
  manager.activateSession(source);
  await runtime.dispatchCommand({ type: 'run_slash_command', raw: '/loop 5m /babysit-prs', images: [], turn_id: 71 });
  assert.equal(runtime.hasActiveWork, true);
  const newer = await manager.ensure(target, false);
  manager.activateSession(target);
  assert.equal(manager.get(sessionId), runtime, 'the admitted slash cannot be evicted before its first event');
  assert.equal(manager.size, 2);
  client.emit('event', { type: 'slash_command_result', turn_id: 72, display: 'another command' });
  await nextTurn();
  assert.equal(manager.get(sessionId), runtime, 'an unrelated result cannot settle this command');
  client.emit('event', { type: 'turn_started', turn_id: 71 });
  await nextTurn();
  assert.equal(manager.get(sessionId), runtime, 'the actual turn takes ownership without a gap');
  client.emit('event', { type: 'turn_ended', outcome: { type: 'end_turn' }, cost: { total_usd: 0 } });
  await nextTurn();
  assert.equal(manager.get(sessionId), undefined);
  assert.equal(manager.get(secondId), newer);
  assert.equal(client.closes, 1);
});

test('display-only slash results settle only their matching cache leases', async (t) => {
  const manager = new SessionRuntimeManager({ maxCachedRuntimes: 1,
    launchConfig: ref => ({ workspace: ref.projectPath, sessionId: ref.sessionId, trusted: true }) });
  t.after(() => manager.dispose());
  const source = { projectPath: '/project', sessionId }, target = { projectPath: '/next', sessionId: secondId };
  const runtime = await manager.ensure(source, false);
  const client = new WorkspaceClient();
  const internal = runtime as any;
  internal.activeWorkspace = source.projectPath;
  internal.activeWorkspaceTrusted = true;
  internal.wireClient(client, internal.generation);
  internal.setState({ status: 'connected' });
  manager.activateSession(source);
  await runtime.dispatchCommand({ type: 'run_slash_command', raw: '/status', images: [] });
  await runtime.dispatchCommand({ type: 'run_slash_command', raw: '/help', images: [], turn_id: 82 });
  const first = (client.calls[0] as any[])[1].turn_id;
  assert.equal(typeof first, 'number', 'an omitted turn id gets a correlatable identity');
  await manager.ensure(target, false);
  manager.activateSession(target);
  client.emit('event', { type: 'slash_command_result', turn_id: first, display: 'status' });
  await nextTurn();
  assert.equal(manager.get(sessionId), runtime, 'the other pending command still owns the session');
  client.emit('event', { type: 'slash_command_result', turn_id: 82, display: 'help' });
  await nextTurn();
  assert.equal(manager.get(sessionId), undefined);
});

test('a slash that cannot be sent releases its cache lease', async (t) => {
  const manager = new SessionRuntimeManager({ maxCachedRuntimes: 1,
    launchConfig: ref => ({ workspace: ref.projectPath, sessionId: ref.sessionId, trusted: true }) });
  t.after(() => manager.dispose());
  const source = { projectPath: '/project', sessionId }, target = { projectPath: '/next', sessionId: secondId };
  const runtime = await manager.ensure(source, false);
  const client = new WorkspaceClient();
  client.sendCommand = () => { throw new Error('connection closed before send'); };
  const internal = runtime as any;
  Object.assign(internal, { activeWorkspace: source.projectPath, activeWorkspaceTrusted: true });
  internal.wireClient(client, internal.generation);
  internal.setState({ status: 'connected' });
  manager.activateSession(source);
  await assert.rejects(runtime.dispatchCommand({ type: 'run_slash_command', raw: '/status', images: [], turn_id: 89 }), /before send/);
  assert.equal(runtime.hasActiveWork, false);
  await manager.ensure(target, false);
  manager.activateSession(target);
  assert.equal(manager.get(sessionId), undefined);
});

test('raw session replacement slashes cannot change a runtime UUID', async (t) => {
  const { runtime, client } = connectedRuntime(t);
  for (const raw of ['/clear', '/reset', '/new title']) {
    await assert.rejects(runtime.dispatchCommand({ type: 'run_slash_command', raw, images: [] }), /desktop session controls/);
  }
  assert.deepEqual(client.calls, []);
  assert.equal(runtime.hasActiveWork, false);
});

test('a wrong-session reconnect roster cannot release an admitted slash lease', async (t) => {
  const manager = new SessionRuntimeManager({ maxCachedRuntimes: 1,
    launchConfig: ref => ({ workspace: ref.projectPath, sessionId: ref.sessionId, trusted: true }) });
  const directory = mkdtempSync(join(tmpdir(), 'lingxi-slash-reconnect-'));
  const lockfile = join(directory, '32123.lock');
  writeFileSync(lockfile, JSON.stringify({ pid: process.pid, workspaceFolders: ['/project'],
    ideName: 'LingXi-Bridge', transport: 'ws', runningInWindows: false,
    authToken: '0123456789abcdef0123456789abcdef' }), { mode: 0o600 });
  const source = { projectPath: '/project', sessionId }, target = { projectPath: '/next', sessionId: secondId };
  const runtime = await manager.ensure(source, false);
  const internal = runtime as any;
  t.after(async () => { internal.adoptedPid = undefined; await manager.dispose(); rmSync(directory, { recursive: true, force: true }); });
  const client = new WorkspaceClient();
  Object.assign(internal, { activeWorkspace: source.projectPath, activeWorkspaceTrusted: true,
    adoptedPid: process.pid, connectionLockfilePath: lockfile, processIsAlive: () => true });
  internal.wireClient(client, internal.generation);
  internal.setState({ status: 'connected' });
  manager.activateSession(source);
  await runtime.dispatchCommand({ type: 'run_slash_command', raw: '/status', images: [], turn_id: 90 });
  const recovered = Object.assign(new WorkspaceClient(), {
    requestRuntimeSnapshot: async (accept: (events: any[]) => void) => {
      const events = [
        { type: 'session_agent_list', session_id: secondId, agents: [] },
        { type: 'coordinator_status', active_workers: 0 },
        { type: 'task_list_complete', request_id: 'desktop-runtime-snapshot' },
      ];
      accept(events);
      return events;
    },
  });
  internal.connectBridgeClient = async (_lockfile: string, generation: number) => internal.wireClient(recovered, generation);
  internal.setState({ status: 'disconnected' });
  await assert.rejects(runtime.start(), /snapshot belongs to another session/);
  await manager.ensure(target, false);
  manager.activateSession(target);
  await nextTurn();
  assert.equal(manager.get(sessionId), runtime, 'failed reconnect must preserve the original admission lease');
  assert.equal(manager.size, 2);
});

test('Fusion transfers its slash lease to the authoritative background roster', { skip: !FUSION_AVAILABLE }, async (t) => {
  const manager = new SessionRuntimeManager({ maxCachedRuntimes: 1,
    launchConfig: ref => ({ workspace: ref.projectPath, sessionId: ref.sessionId, trusted: true }) });
  t.after(() => manager.dispose());
  const source = { projectPath: '/project', sessionId }, target = { projectPath: '/next', sessionId: secondId };
  const runtime = await manager.ensure(source, false);
  const snapshot = deferred<any[]>();
  const client = Object.assign(new WorkspaceClient(), {
    requestRuntimeSnapshot: (accept: (events: any[]) => void) => snapshot.promise.then(events => { accept(events); return events; }),
  });
  const internal = runtime as any;
  internal.activeWorkspace = source.projectPath;
  internal.activeWorkspaceTrusted = true;
  internal.resolveFusionStrategy = async () => ({ reference: { scope: 'user', id: 'default' }, revision: 'aabb', config: {} });
  internal.wireClient(client, internal.generation);
  internal.setState({ status: 'connected' });
  manager.activateSession(source);
  await runtime.dispatchCommand({ type: 'run_slash_command', raw: '/fusion compare approaches', images: [], turn_id: 91 });
  await manager.ensure(target, false);
  manager.activateSession(target);
  assert.equal(manager.get(sessionId), runtime, 'the sent slash retains its owning runtime');
  client.emit('event', { type: 'slash_command_result', turn_id: 91, display: 'Fusion started: task-1 quality cross-provider' });
  await nextTurn();
  assert.equal(manager.get(sessionId), runtime, 'a delayed task event cannot leave an unpinned gap');
  snapshot.resolve([
    { type: 'session_agent_list', session_id: sessionId, agents: [] },
    { type: 'coordinator_status', active_workers: 0 },
    { type: 'task_row', task: { task_id: 'task-1', status: { type: 'running' } } },
    { type: 'task_list_complete', request_id: 'desktop-runtime-snapshot' },
  ]);
  await nextTurn();
  assert.equal(manager.get(sessionId), runtime, 'the snapshot transfers the lease to the running task');
  client.emit('event', { type: 'task_lifecycle', event_json: JSON.stringify({
    type: 'system', subtype: 'task_notification', task_id: 'task-1', status: 'completed',
  }) });
  await nextTurn();
  assert.equal(manager.get(sessionId), undefined, 'a finished task releases the cache lease');
});

test('Fusion retains its lease after a failed roster and releases it after a successful retry', { skip: !FUSION_AVAILABLE }, async (t) => {
  const manager = new SessionRuntimeManager({ maxCachedRuntimes: 1,
    launchConfig: ref => ({ workspace: ref.projectPath, sessionId: ref.sessionId, trusted: true }) });
  t.after(() => manager.dispose());
  const source = { projectPath: '/project', sessionId }, target = { projectPath: '/next', sessionId: secondId };
  const runtime = await manager.ensure(source, false);
  let attempts = 0;
  const client = Object.assign(new WorkspaceClient(), {
    requestRuntimeSnapshot: async (accept: (events: any[]) => void) => {
      if (++attempts === 1) throw new Error('temporary roster failure');
      const events = [
        { type: 'session_agent_list', session_id: sessionId, agents: [] },
        { type: 'coordinator_status', active_workers: 0 },
        { type: 'task_list_complete', request_id: 'desktop-runtime-snapshot' },
      ];
      accept(events);
      return events;
    },
  });
  const internal = runtime as any;
  Object.assign(internal, { activeWorkspace: source.projectPath, activeWorkspaceTrusted: true });
  internal.wireClient(client, internal.generation);
  internal.setState({ status: 'connected' });
  manager.activateSession(source);
  await runtime.dispatchCommand({ type: 'run_slash_command', raw: '/fusion setup', images: [], turn_id: 92 });
  await manager.ensure(target, false);
  manager.activateSession(target);
  client.emit('event', { type: 'slash_command_result', turn_id: 92, display: 'Fusion setup' });
  await nextTurn();
  assert.equal(manager.get(sessionId), runtime, 'an unconfirmed background roster must stay pinned');
  await new Promise(resolve => setTimeout(resolve, 1_100));
  assert.equal(attempts, 2);
  assert.equal(manager.get(sessionId), undefined, 'a confirmed idle roster releases the lease');
});

test('selected transcript restoration waits for both its RPC acknowledgement and matching resume/model proof', async (t) => {
  for (const first of ['acknowledgement', 'proof']) {
    const f = selectedResumeRuntime(t), path = '/saved/selected-copy.jsonl';
    let settled = false;
    const pending = f.runtime.resumeOwnedSession(path).then(() => { settled = true; });
    assert.deepEqual(f.client.calls, [['resume-selected', sessionId, path]]);
    if (first === 'acknowledgement') {
      f.acknowledgement.resolve(undefined); await nextTurn();
      assert.equal(settled, false); assert.deepEqual(f.restored, []);
      f.client.emit('event', { type: 'model_changed', model: 'anthropic/restored-model' }); await nextTurn();
      assert.equal(settled, false); assert.deepEqual(f.restored, [], 'a model event alone does not prove that the owned UUID resumed');
      f.client.emit('event', { type: 'session_resumed', mode: 'code', session_id: sessionId, messages: [] });
    } else {
      f.client.emit('event', { type: 'session_resumed', mode: 'code', session_id: sessionId, messages: [] }); await nextTurn();
      assert.equal(settled, false); assert.deepEqual(f.restored, [], 'session_resumed alone does not prove the restored model');
      f.client.emit('event', { type: 'model_changed', model: 'anthropic/restored-model' }); await nextTurn();
      assert.equal(settled, false); assert.deepEqual(f.restored, [], 'matching events must not outrun a rejected or missing RPC acknowledgement');
      f.acknowledgement.resolve(undefined);
    }
    await pending;
    assert.equal(settled, true);
    assert.deepEqual(f.restored, ['model', 'permission', 'fast']);
  }
});

test('selected transcript rejection, RPC timeout, missing model proof and wrong session proof never report success', async (t) => {
  for (const failure of ['rejection', 'rpc-timeout', 'missing-model', 'wrong-session']) {
    const f = selectedResumeRuntime(t, failure === 'missing-model' ? 30 : 1500);
    const pending = f.runtime.resumeOwnedSession('/saved/selected-copy.jsonl');
    const rejected = assert.rejects(pending, /selected copy rejected|timed out|different session id/);
    // The production resume timer is unref'ed; keep the test alive until its
    // actual timeout fires when only a session_resumed event is received.
    const keepAlive = setTimeout(() => {}, 1000);
    try {
      if (failure === 'rejection') f.acknowledgement.reject(new Error('selected copy rejected'));
      else if (failure === 'rpc-timeout') {
        resumeProof(f.client); await nextTurn();
        f.acknowledgement.reject(new Error('selected transcript RPC timed out'));
      } else {
        f.acknowledgement.resolve(undefined);
        f.client.emit('event', { type: 'session_resumed', mode: 'code', session_id: failure === 'wrong-session' ? secondId : sessionId, messages: [] });
      }
      await rejected;
      assert.deepEqual(f.restored, []);
      assert.equal((f.runtime as any).pendingSessionResume, null);
      assert.equal((f.runtime as any).ownedTranscriptPath, undefined);
    } finally { clearTimeout(keepAlive); }
  }
});

test('a selected transcript survives a real runtime restart and manager eviction without falling back to UUID lookup', async (t) => {
  const selectedPath = '/saved/repository/selected-copy.jsonl';
  const selectedCalls: string[] = [], legacyCalls: string[] = [];
  const clients: WorkspaceClient[] = [];
  const originalStart = SessionRuntime.prototype.start;
  const manager = new SessionRuntimeManager({ maxCachedRuntimes: 1, sessionResumeTimeoutMs: 100,
    launchConfig: ref => ({ workspace: ref.projectPath, sessionId: ref.sessionId, trusted: true }) });
  const connect = (runtime: SessionRuntime) => {
    const internal = runtime as any, client = new WorkspaceClient();
    clients.push(client);
    const sendCommand = client.sendCommand.bind(client);
    client.sendCommand = (command: any) => {
      sendCommand(command);
      if (command.type === 'resume_session') {
        legacyCalls.push(command.session_id);
        queueMicrotask(() => resumeProof(client, runtime.sessionId));
      }
    };
    Object.assign(client, { resumeSessionFromTranscript: (id: string, path: string) => {
      assert.equal(id, sessionId); selectedCalls.push(path);
      queueMicrotask(() => resumeProof(client, id));
      return Promise.resolve();
    } });
    const generation = (internal.generation ?? 0) + 1;
    Object.assign(internal, { client, generation, activeWorkspace: runtime.projectPath, activeWorkspaceTrusted: true,
      ensureModelProviderCredential: async () => {}, startInternal: async () => connect(runtime) });
    internal.wireClient(client, generation);
    internal.setState({ status: 'connected' });
  };
  SessionRuntime.prototype.start = async function () { await (this as any).opts.launchConfig(); connect(this); };
  t.after(async () => { SessionRuntime.prototype.start = originalStart; await manager.dispose(); });
  const ref = { projectPath: '/project', sessionId, mode: 'code' as const };
  const original = await manager.openSession(ref, false, undefined, true, selectedPath);
  assert.deepEqual(selectedCalls, [selectedPath]);
  const firstClient = clients[0]!;
  await manager.restart(ref);
  assert.equal(firstClient.closes, 1, 'restart must actually tear down the old transport');
  assert.deepEqual(selectedCalls, [selectedPath, selectedPath]);
  await manager.openSession({ projectPath: '/other', sessionId: secondId, mode: 'code' }, true);
  await nextTurn();
  assert.equal(manager.get(sessionId), undefined, 'activating another runtime must evict the idle selected one');
  const reopened = await manager.openSession(ref);
  assert.notEqual(reopened, original);
  assert.deepEqual(selectedCalls, [selectedPath, selectedPath, selectedPath]);
  assert.deepEqual(legacyCalls, []);
});

test('the actual bridge spawn receives the exact remembered transcript path as one startup argument', { skip: process.platform === 'win32' }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lingxi-workspace-spawn-'));
  const serverBin = join(root, 'capture-arguments');
  writeFileSync(serverBin, '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify(process.argv.slice(2)));\n');
  chmodSync(serverBin, 0o700);
  const selectedPath = join(root, '中文 copy B', 'selected transcript.jsonl');
  const runtime = new SessionRuntime({ sessionId, projectPath: root, serverBin,
    resumeTranscriptPath: join(root, 'old-copy.jsonl'), launchConfig: () => ({ workspace: root, trusted: true }) });
  t.after(async () => { await runtime.dispose(); rmSync(root, { recursive: true, force: true }); });
  runtime.rememberTranscriptSelection(selectedPath);
  const child = (runtime as any).spawnServer({ workspace: root, trusted: true }, join(root, 'bridge'));
  let output = '', errors = '';
  child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { errors += chunk.toString(); });
  const [code] = await once(child, 'close');
  assert.equal(code, 0, errors);
  const args = JSON.parse(output) as string[];
  const selectedFlag = args.indexOf('--session-transcript-path');
  assert.ok(selectedFlag >= 0);
  assert.equal(args[selectedFlag + 1], selectedPath);
  assert.equal(args.filter(value => value === '--session-transcript-path').length, 1);
  assert.equal(args[args.indexOf('--session-id') + 1], sessionId);
});

test('a cold selected open exposes its exact transcript before the first start and rejects a competing pending copy', async (t) => {
  const selectedPath = '/saved/copy-B.jsonl', starts: unknown[] = [];
  const admitted = deferred<void>(), finished = deferred<void>();
  const originalStart = SessionRuntime.prototype.start, originalResume = SessionRuntime.prototype.resumeOwnedSession;
  const manager = new SessionRuntimeManager({ launchConfig: ref => ({ workspace: ref.projectPath, sessionId: ref.sessionId, trusted: true }) });
  SessionRuntime.prototype.start = async function () {
    starts.push({ startup: (this as any).opts.resumeTranscriptPath, remembered: (this as any).ownedTranscriptPath });
    (this as any).setState({ status: 'connected' });
  };
  SessionRuntime.prototype.resumeOwnedSession = async function (path) {
    assert.equal(path, selectedPath); admitted.resolve(undefined); await finished.promise;
  };
  t.after(async () => {
    SessionRuntime.prototype.start = originalStart; SessionRuntime.prototype.resumeOwnedSession = originalResume;
    await manager.dispose();
  });
  const ref = { projectPath: '/project', sessionId, mode: 'code' as const };
  const opening = manager.openSession(ref, false, undefined, true, selectedPath);
  await admitted.promise;
  assert.deepEqual(starts, [{ startup: selectedPath, remembered: selectedPath }]);
  assert.throws(() => manager.openSession(ref, false, undefined, true, '/saved/copy-A.jsonl'), /another transcript selection/);
  assert.equal(manager.openSession(ref, false, undefined, true, selectedPath), opening);
  finished.resolve(undefined);
  await opening;
});

test('a concurrent opener can activate only the mode resolved for its session owner', async (t) => {
  const originalStart = SessionRuntime.prototype.start, originalResume = SessionRuntime.prototype.resumeOwnedSession;
  SessionRuntime.prototype.start = async function () { (this as any).setState({ status: 'connected' }); };
  SessionRuntime.prototype.resumeOwnedSession = async function () {};
  t.after(() => { SessionRuntime.prototype.start = originalStart; SessionRuntime.prototype.resumeOwnedSession = originalResume; });
  for (const requested of ['code', 'chat'] as const) {
    const mode = deferred<'chat'>();
    const manager = new SessionRuntimeManager({
      launchConfig: ref => ({ workspace: ref.projectPath, sessionId: ref.sessionId, trusted: true }),
      resolveSessionMode: () => mode.promise,
      resolveSavedTranscript: async () => ({ path: '/saved/selected.jsonl', mode: 'chat' }),
    });
    try {
      const ref = { projectPath: '/project', sessionId };
      const opening = manager.openSession(ref, false, undefined, false);
      const joined = manager.openSession({ ...ref, mode: requested }, false, undefined, true);
      const rejected = requested === 'code' ? assert.rejects(joined, /session mode does not match/) : undefined;
      mode.resolve('chat');
      const runtime = await opening;
      if (rejected) await rejected;
      else assert.equal(await joined, runtime);
      assert.equal((manager as any).activeSessionId, requested === 'chat' ? sessionId : null);
      assert.equal(runtime.sessionMode, 'chat');
    } finally {
      await manager.dispose();
    }
  }
  const saved = deferred<{ path: string; mode: 'chat' }>();
  const manager = new SessionRuntimeManager({
    launchConfig: ref => ({ workspace: ref.projectPath, sessionId: ref.sessionId, trusted: true }),
    resolveSavedTranscript: () => saved.promise,
  });
  try {
    const ref = { projectPath: '/project', sessionId, mode: 'chat' as const };
    const opening = manager.openSession(ref, false, undefined, false);
    assert.throws(() => manager.openSession({ ...ref, mode: 'code' }, false, undefined, true), /session mode does not match/);
    saved.resolve({ path: '/saved/selected.jsonl', mode: 'chat' });
    await opening;
    assert.equal((manager as any).activeSessionId, null);
  } finally {
    await manager.dispose();
  }
});

test('a cold remote open without a mode reuses the exact source that established it', async t => {
  const saved = { path: '/saved/selected-copy.jsonl', mode: 'code' as const };
  const originalStart = SessionRuntime.prototype.start, originalResume = SessionRuntime.prototype.resumeOwnedSession;
  SessionRuntime.prototype.start = async function () {
    assert.equal((this as any).opts.resumeTranscriptPath, saved.path);
    (this as any).setState({ status: 'connected' });
  };
  SessionRuntime.prototype.resumeOwnedSession = async function (path) { assert.equal(path, saved.path); };
  t.after(() => { SessionRuntime.prototype.start = originalStart; SessionRuntime.prototype.resumeOwnedSession = originalResume; });

  let reads = 0;
  const manager = new SessionRuntimeManager({
    launchConfig: ref => ({ workspace: ref.projectPath, sessionId: ref.sessionId, trusted: true }),
    resolveSessionMode: async () => { reads++; return saved; },
    resolveSavedTranscript: async () => { reads++; return saved; },
  });
  t.after(() => manager.dispose());

  const lease = await manager.openForRemote({ projectPath: '/bot', sessionId });
  try {
    assert.equal(lease.runtime.sessionMode, saved.mode);
    assert.equal(reads, 1);
  } finally {
    lease.release();
  }
});

test('matching pending opens share an opted-in preview and never project another transcript', async t => {
  const selectedPath = '/saved/selected-copy.jsonl';
  const originalStart = SessionRuntime.prototype.start, originalResume = SessionRuntime.prototype.resumeOwnedSession;
  const entered = deferred<void>(), finish = deferred<void>();
  type Preview = Extract<ClientEvent, { type: 'session_resumed' }>;
  let publish: ((event: Preview) => void) | undefined;
  SessionRuntime.prototype.start = async function () { (this as any).setState({ status: 'connected' }); };
  SessionRuntime.prototype.resumeOwnedSession = async function (path, onPreview) {
    assert.equal(path, selectedPath);
    publish = onPreview;
    entered.resolve(undefined);
    await finish.promise;
  };
  const manager = new SessionRuntimeManager({ launchConfig: ref => ({ workspace: ref.projectPath, sessionId: ref.sessionId, trusted: true }) });
  t.after(async () => {
    SessionRuntime.prototype.start = originalStart;
    SessionRuntime.prototype.resumeOwnedSession = originalResume;
    await manager.dispose();
  });

  const ref = { projectPath: '/project', sessionId, mode: 'code' as const };
  const events: Array<[string, Preview]> = [];
  const open = (label: string, path = selectedPath) => manager.openSession(ref, false, undefined, false, path,
    undefined, undefined, event => { events.push([label, event]); });
  const first = open('first');
  try {
    await entered.promise;
    assert.equal(open('joiner'), first);
    assert.throws(() => open('other-source', '/saved/other-copy.jsonl'), /another transcript selection/);
    assert.ok(publish);
    publish({ type: 'session_resumed', session_id: secondId, mode: 'code', messages: [] });
    assert.deepEqual(events, []);
    const preview: Preview = { type: 'session_resumed', session_id: sessionId, mode: 'code', messages: [] };
    publish(preview);
    assert.equal(open('late-joiner'), first);
    assert.deepEqual(events, [['first', preview], ['joiner', preview], ['late-joiner', preview]]);
  } finally { finish.resolve(undefined); await first; }
});

test('a replaced runtime releases a metadata receipt returned by its old capture', async (t) => {
  const { runtime } = connectedRuntime(t);
  const captured = deferred<any>();
  let releases = 0;
  (runtime as any).sessionMode = 'code';
  (runtime as any).client = { captureSessionMetadataOwner: () => captured.promise, close() {} };
  const opening = runtime.captureSessionMetadataOwner('/saved/selected.jsonl', 'code');
  (runtime as any).generation++;
  captured.resolve({ apply: async () => {}, release: async () => { if (++releases < 3) throw new Error('lost acknowledgement'); } });
  await assert.rejects(opening, /capture owner changed/);
  assert.equal(releases, 3, 'a lost release acknowledgement is retried on the captured owner');
});

test('file restores keep the workspace lease until a reconnect proves the original writer drained', async t => {
  const { runtime, client } = connectedRuntime(t);
  const internal = runtime as any;
  const started = deferred<void>(), reconnect = deferred<void>();
  let writes = 0;
  internal.adoptedPid = process.pid;
  Object.assign(client, { turnFiles: async () => {
    writes++;
    internal.setState({ status: 'disconnected' });
    throw new TurnFileUnconfirmedError();
  } });
  internal.start = async (options: { metadataDrain?: boolean }) => {
    assert.equal(options.metadataDrain, true);
    started.resolve(undefined);
    await reconnect.promise;
    internal.client = new WorkspaceClient();
    internal.generation++;
    internal.liveConnectionRecovered = true;
    internal.setState({ status: 'connected' });
  };
  internal.processIsAlive = () => true;
  const pending = runtime.turnFiles({ kind: 'turnFiles', action: 'undo', ids: ['tool'], snapshot: sessionId });
  await started.promise;
  assert.equal(runtime.hasWorkspaceActivity, true);
  assert.throws(() => runtime.beginWorkspaceChange(), /active work/);
  reconnect.resolve(undefined);
  await assert.rejects(pending, /file restore result is unknown/);
  internal.adoptedPid = undefined;
  assert.equal(writes, 1);
  assert.equal(runtime.hasWorkspaceActivity, false);
});

test('shutdown waits for an admitted file restore and fences new Undo and Redo writes', async t => {
  const manager = new SessionRuntimeManager({
    launchConfig: ref => ({ workspace: ref.projectPath, sessionId: ref.sessionId, trusted: true }),
  });
  const runtime = await manager.ensure({ projectPath: '/project', sessionId, mode: 'code' }, false);
  const internal = runtime as any;
  const write = deferred<{ turnAction: 'redo' }>();
  let writes = 0;
  Object.assign(internal, {
    adoptedPid: process.pid, activeWorkspace: '/project', activeWorkspaceTrusted: true,
    client: Object.assign(new WorkspaceClient(), { turnFiles: () => { writes++; return write.promise; } }),
  });
  internal.setState({ status: 'connected' });
  t.after(async () => { internal.adoptedPid = undefined; await manager.dispose(); });
  const restore = (action: 'undo' | 'redo') => runtime.turnFiles({ kind: 'turnFiles', snapshot: sessionId, ids: ['tool'], action });
  const first = restore('undo');
  assert.equal(manager.hasActiveMetadata, true);
  const drained = manager.waitForMetadataIdle();
  write.resolve({ turnAction: 'redo' });
  assert.deepEqual(await first, { turnAction: 'redo' });
  assert.equal(await drained, true);
  manager.closeMetadataAdmission();
  await assert.rejects(restore('undo'), /runtime is changing/);
  await assert.rejects(restore('redo'), /runtime is changing/);
  assert.equal(writes, 1);
  assert.equal(manager.hasActiveMetadata, false);
});

test('a queued composer prompt blocks another session from restoring between two engine turns', async t => {
  const { runtime, client } = connectedRuntime(t);
  const internal = runtime as any;
  internal.wireClient(client, internal.generation);
  const projectPath = mkdtempSync(join(tmpdir(), 'turn-queue-'));
  const git = new GitService({ activeWorkspaces: () => runtime.hasWorkspaceActivity ? [projectPath] : [] });
  t.after(() => { git.dispose(); rmSync(projectPath, { recursive: true, force: true }); });
  const end = () => client.emit('event', { type: 'turn_ended', outcome: { type: 'end_turn' }, cost: { total_usd: 0 } });
  const restore = () => git.changeTurnFiles({ projectPath, sessionId: secondId }, async () => 'restored');
  await runtime.sendComposerPrompt(Promise.resolve(), 'one', [], 71, undefined);
  client.emit('event', { type: 'turn_started', turn_id: 71 });
  await runtime.sendComposerPrompt(Promise.resolve(), 'two', [], 72, undefined);
  end();
  assert.equal(runtime.turnActive, false);
  await assert.rejects(restore(), /busy/);
  client.emit('event', { type: 'turn_started', turn_id: 72 });
  end();
  assert.equal(await restore(), 'restored');
});

test('prompt and slash command admission check the live engine workspace before sending', async t => {
  const { runtime, client } = connectedRuntime(t);
  const internal = runtime as any;
  internal.activeWorkspace = '/engine';
  internal.opts.assertTurnStartAllowed = (cwd: string) => {
    assert.equal(cwd, '/engine');
    throw new Error('Workspace is restoring files');
  };
  await assert.rejects(async () => runtime.sendPrompt('blocked', [], 71), /restoring/);
  assert.throws(() => internal.sendTrackedSlashCommand(client, { type: 'run_slash_command', raw: '/help', turn_id: 72 }), /restoring/);
  assert.equal(runtime.hasWorkspaceActivity, false);
  assert.equal(client.calls.length, 0);
});

for (const outcome of ['same-process reconnect', 'process exit'] as const) {
  test(`unconfirmed metadata keeps its runtime through ${outcome}`, async (t) => {
    const manager = new SessionRuntimeManager({ maxCachedRuntimes: 1,
      launchConfig: ref => ({ workspace: ref.projectPath, sessionId: ref.sessionId, trusted: true }) });
    t.after(() => manager.dispose());
    const ref = { projectPath: '/project', sessionId, mode: 'code' as const };
    const runtime = await manager.ensure(ref, false);
    const internal = runtime as any;
    const write = deferred<void>(), reconnect = deferred<void>();
    let alive = true, writes = 0, disposals = 0, reconnects = 0;
    Object.assign(internal, {
      child: { pid: process.pid, exitCode: null, signalCode: null },
      activeWorkspace: ref.projectPath, activeWorkspaceTrusted: true,
      client: { captureSessionMetadataOwner: async () => ({
        apply: () => { writes++; return write.promise; }, release: async () => {},
      }) },
      processIsAlive: () => alive,
      dispose: async () => { disposals++; },
      start: async (options: { reconnectOnly?: boolean }) => {
        assert.equal(options.reconnectOnly, true); reconnects++;
        await reconnect.promise;
        internal.client = {}; internal.generation++; internal.liveConnectionRecovered = true;
        internal.setState({ status: 'connected' });
      },
    });
    internal.setState({ status: 'connected' });
    manager.activateSession(ref);
    const owner = await runtime.captureSessionMetadataOwner('/saved/selected.jsonl', 'code');
    const mutation = owner.apply('rename', 'title');
    const rejected = assert.rejects(mutation, /metadata result is unknown/);
    const other = { projectPath: '/next', sessionId: secondId, mode: 'chat' as const };
    const releaseOther = manager.retainBackgroundSession(other);
    await manager.ensure(other, false);
    manager.activateSession(other);
    releaseOther();
    internal.setState({ status: 'disconnected' });
    write.reject(new SessionMetadataUnconfirmedError());
    await nextTurn();
    assert.equal(reconnects, 1);
    assert.equal(manager.get(sessionId), runtime, 'navigation cannot evict an unconfirmed writer');
    assert.equal(disposals, 0);
    await assert.rejects(manager.closeSession(ref), /active work/);
    await assert.rejects(manager.restart(ref), /metadata operation/);
    assert.throws(() => runtime.beginWorkspaceChange(), /active work/);
    if (outcome === 'process exit') { alive = false; reconnect.reject(new Error('sidecar exited')); }
    else reconnect.resolve(undefined);
    await rejected;
    await nextTurn();
    assert.equal(writes, 1, 'an uncertain mutation must never be replayed');
    assert.equal(manager.get(sessionId), undefined);
    assert.equal(disposals, 1, 'the owner becomes evictable only after the drain boundary');
  });
}

for (const state of ['pending response', 'stalled reconnect', 'repeated reconnect failure']) {
  test(`metadata quit deadline preserves the live owner during a ${state}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const manager = new SessionRuntimeManager({
      launchConfig: ref => ({ workspace: ref.projectPath, sessionId: ref.sessionId, trusted: true }),
    });
    const ref = { projectPath: '/project', sessionId, mode: 'code' as const };
    const runtime = await manager.ensure(ref, false);
    const internal = runtime as any;
    const write = deferred<void>(), reconnect = deferred<void>();
    let writes = 0, stops = 0, attempts = 0, alive = true;
    Object.assign(internal, {
      ...(state === 'repeated reconnect failure' ? { adoptedPid: process.pid }
        : { child: { pid: process.pid, exitCode: null, signalCode: null } }),
      activeWorkspace: ref.projectPath, activeWorkspaceTrusted: true, desiredRunning: true,
      processIsAlive: () => alive,
      client: { captureSessionMetadataOwner: async () => ({
        apply: () => { writes++; return write.promise; }, release: async () => {},
      }) },
      stopBridge: async () => { stops++; },
      start: async () => {
        attempts++;
        if (state === 'repeated reconnect failure') throw new Error('endpoint unavailable');
        await reconnect.promise;
        internal.client = {}; internal.generation++; internal.liveConnectionRecovered = true;
        internal.setState({ status: 'connected' });
      },
    });
    internal.setState({ status: 'connected' });
    const owner = await runtime.captureSessionMetadataOwner('/saved/selected.jsonl', 'code');
    const mutation = owner.apply('rename', 'title');
    const result = state === 'pending response' ? mutation : assert.rejects(mutation, /metadata result is unknown/);
    if (state !== 'pending response') {
      internal.setState({ status: 'disconnected' });
      write.reject(new SessionMetadataUnconfirmedError());
      await nextTurn();
    }
    assert.equal(manager.hasActiveMetadata, true);
    const quit = assert.rejects(manager.dispose(), /metadata is still being saved/);
    for (let elapsed = 0; elapsed < 5_000; elapsed += 250) {
      t.mock.timers.tick(250);
      await nextTurn();
    }
    await quit;
    assert.equal(manager.require(ref), runtime);
    assert.equal(await manager.ensure(ref, false), runtime, 'a retry cannot create a competing owner');
    assert.equal(internal.metadataDrainWaiters.size, 0);
    const direct = assert.rejects(runtime.dispose(), /writer is still active/);
    await assert.rejects(owner.apply('touch'), /runtime is changing|owner changed/);
    t.mock.timers.tick(5_000);
    await direct;
    assert.equal(internal.metadataDrainWaiters.size, 0);
    assert.equal(internal.disposing, false);
    assert.equal(internal.desiredRunning, true);
    assert.equal(runtime.hasActiveMetadata, true);
    assert.equal(stops, 0);
    await assert.rejects(manager.closeSession(ref), /active work/);
    const retry = manager.waitForMetadataIdle();
    if (state === 'pending response') write.resolve(undefined);
    else if (state === 'repeated reconnect failure') {
      assert.ok(attempts > 3 && attempts < 10, 'the owner survives ordinary retry exhaustion and backs off');
      alive = false;
      t.mock.timers.tick(2_000);
    }
    else reconnect.resolve(undefined);
    await result;
    assert.equal(await retry, true);
    assert.equal(manager.hasActiveMetadata, false);
    if (state !== 'repeated reconnect failure') assert.equal(attempts, state === 'pending response' ? 0 : 1);
    manager.closeMetadataAdmission();
    await assert.rejects(owner.apply('touch'), /runtime is changing|owner changed/);
    await manager.dispose();
    assert.equal(writes, 1, 'a timed-out quit must never replay a mutation');
    assert.equal(stops, 1);
  });
}

test('application shutdown waits for an unconfirmed metadata writer to drain', async () => {
  const runtime = new SessionRuntime({ sessionId, projectPath: '/project',
    launchConfig: () => ({ workspace: '/project', trusted: true, sessionId }) }, 'code');
  const internal = runtime as any;
  const write = deferred<void>(), reconnect = deferred<void>();
  let stopped = 0;
  Object.assign(internal, {
    child: { pid: process.pid, exitCode: null, signalCode: null },
    activeWorkspace: '/project', activeWorkspaceTrusted: true,
    processIsAlive: () => true,
    client: { captureSessionMetadataOwner: async () => ({ apply: () => write.promise, release: async () => {} }) },
    stopBridge: async () => { stopped++; },
    start: async (options: { reconnectOnly?: boolean; metadataDrain?: boolean }) => {
      assert.equal(options.reconnectOnly, true); assert.equal(options.metadataDrain, true);
      await reconnect.promise;
      internal.client = {}; internal.generation++; internal.liveConnectionRecovered = true;
      internal.setState({ status: 'connected' });
    },
  });
  internal.setState({ status: 'connected' });
  const owner = await runtime.captureSessionMetadataOwner('/saved/selected.jsonl', 'code');
  const mutation = owner.apply('rename', 'title');
  const rejected = assert.rejects(mutation, /metadata result is unknown/);
  internal.setState({ status: 'disconnected' });
  write.reject(new SessionMetadataUnconfirmedError());
  await nextTurn();
  let closed = false;
  const closing = runtime.dispose().then(() => { closed = true; });
  await nextTurn();
  assert.equal(stopped, 0);
  assert.equal(closed, false, 'shutdown cannot stop a sidecar whose metadata write is unconfirmed');
  await assert.rejects(owner.apply('touch'), /runtime is changing|owner changed/);
  reconnect.resolve(undefined);
  await rejected;
  await closing;
  assert.equal(stopped, 1);
});

test('shutdown reconnects for metadata drain without restoring a live Side Chat', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'lingxi-metadata-drain-reconnect-'));
  const lockfile = join(directory, '32123.lock');
  writeFileSync(lockfile, JSON.stringify({ pid: process.pid, workspaceFolders: ['/project'],
    ideName: 'LingXi-Bridge', transport: 'ws', runningInWindows: false,
    authToken: '0123456789abcdef0123456789abcdef' }), { mode: 0o600 });
  const originalConnect = BridgeClient.prototype.connect, originalSend = BridgeClient.prototype.sendCommand;
  const hello = deferred<any>(), entered = deferred<void>(), write = deferred<void>();
  const sent: string[] = [];
  BridgeClient.prototype.connect = async function () { entered.resolve(undefined); return hello.promise; };
  BridgeClient.prototype.sendCommand = function (command) { sent.push(command.type); };
  t.after(() => { BridgeClient.prototype.connect = originalConnect; BridgeClient.prototype.sendCommand = originalSend;
    rmSync(directory, { recursive: true, force: true }); });
  const runtime = new SessionRuntime({ sessionId, projectPath: '/project',
    launchConfig: () => ({ workspace: '/project', trusted: true, sessionId }) }, 'code');
  const internal = runtime as any;
  const oldClient = Object.assign(new WorkspaceClient(), { captureSessionMetadataOwner: async () => ({
    apply: () => write.promise, release: async () => {},
  }) });
  let stopped = 0;
  Object.assign(internal, { child: { pid: process.pid, exitCode: null, signalCode: null },
    connectionLockfilePath: lockfile, processIsAlive: () => true,
    activeWorkspace: '/project', activeWorkspaceTrusted: true, client: oldClient,
    stopBridge: async () => { stopped++; } });
  internal.liveSideChats.add('side-1');
  internal.setState({ status: 'connected' });
  const owner = await runtime.captureSessionMetadataOwner('/saved/selected.jsonl', 'code');
  const mutation = owner.apply('rename', 'title');
  const rejected = assert.rejects(mutation, /metadata result is unknown/);
  internal.setState({ status: 'disconnected' });
  write.reject(new SessionMetadataUnconfirmedError());
  await entered.promise;
  const closing = runtime.dispose();
  hello.resolve({ server_name: 'fixture', protocol_version: '1', capabilities: { client_protocol_version: '32' } });
  await rejected;
  await closing;
  assert.equal(stopped, 1);
  assert.deepEqual(sent, [], 'shutdown drain does not restore or start Side Chats');
});

test('a failed selected open never replaces the last successfully remembered startup transcript', async (t) => {
  const originalStart = SessionRuntime.prototype.start, originalResume = SessionRuntime.prototype.resumeOwnedSession;
  t.after(() => { SessionRuntime.prototype.start = originalStart; SessionRuntime.prototype.resumeOwnedSession = originalResume; });
  for (const previousPath of [undefined, '/saved/verified-copy-A.jsonl']) {
    const starts: Array<string | undefined> = [];
    let rejectResume = false;
    const manager = new SessionRuntimeManager({ launchConfig: ref => ({ workspace: ref.projectPath, sessionId: ref.sessionId, trusted: true }) });
    t.after(() => manager.dispose());
    SessionRuntime.prototype.start = async function () {
      starts.push((this as any).opts.resumeTranscriptPath);
      (this as any).setState({ status: 'connected' });
    };
    SessionRuntime.prototype.resumeOwnedSession = async function () {
      if (rejectResume) throw new Error('selected transcript rejected');
    };
    const ref = { projectPath: '/project', sessionId, mode: 'code' as const };
    if (previousPath) { await manager.openSession(ref, false, undefined, true, previousPath); await manager.closeSession(ref); }
    rejectResume = true;
    await assert.rejects(manager.openSession(ref, false, undefined, true, '/saved/unverified-copy-B.jsonl'), /selected transcript rejected/);
    assert.equal(manager.get(sessionId), undefined);
    rejectResume = false;
    if (previousPath) {
      await manager.openSession(ref);
      assert.equal(starts.at(-1), previousPath, 'the next ordinary open must not inherit a path from a rejected selection');
    } else {
      await assert.rejects(manager.openSession(ref), /session source is unavailable/);
      assert.equal(starts.length, 1, 'without a proven source no replacement engine starts');
    }
  }
});


test('same-UUID remount restores private controls after selected resume without replaying shared defaults', async (t) => {
  const f = selectedResumeRuntime(t), internal = f.runtime as any;
  internal.remountControls = 'ephemeral-controls';
  Object.assign(f.client, { restoreWorkspaceControls: async (snapshot: string) => {
    assert.equal(snapshot, 'ephemeral-controls'); f.restored.push('private-controls');
  } });
  const pending = f.runtime.resumeOwnedSession('/saved/selected.jsonl');
  resumeProof(f.client); f.acknowledgement.resolve(undefined); await pending;
  assert.deepEqual(f.restored, ['model', 'private-controls']);
  f.runtime.completeWorkspaceRemount();
  assert.equal(internal.remountControls, undefined, 'later control changes cannot be overwritten by the captured state');
});

test('private control restore failure rejects remount instead of exposing defaults as a successful resume', async (t) => {
  const f = selectedResumeRuntime(t), internal = f.runtime as any;
  internal.remountControls = 'ephemeral-controls';
  Object.assign(f.client, { restoreWorkspaceControls: async () => { throw new Error('private restore rejected'); } });
  const pending = f.runtime.resumeOwnedSession('/saved/selected.jsonl');
  const rejected = assert.rejects(pending, /private restore rejected/);
  resumeProof(f.client); f.acknowledgement.resolve(undefined); await rejected;
  assert.deepEqual(f.restored, ['model']);
});


test('private controls finish before a replacement runtime publishes connected', async (t) => {
  const connect = BridgeClient.prototype.connect, send = BridgeClient.prototype.sendCommand;
  const restore = BridgeClient.prototype.restoreWorkspaceControls;
  const pending = deferred<void>(), calls: string[] = [];
  BridgeClient.prototype.connect = async () => ({ server_name: 'test', protocol_version: 'test', capabilities: {} } as any);
  BridgeClient.prototype.sendCommand = () => {};
  BridgeClient.prototype.restoreWorkspaceControls = async snapshot => {
    assert.equal(snapshot, 'ephemeral'); calls.push('restore'); await pending.promise;
  };
  t.after(() => { BridgeClient.prototype.connect = connect; BridgeClient.prototype.sendCommand = send;
    BridgeClient.prototype.restoreWorkspaceControls = restore; });
  const runtime = new SessionRuntime({ sessionId, projectPath: '/project', remountControls: 'ephemeral',
    launchConfig: () => ({ workspace: '/project', trusted: true, sessionId }) });
  const internal = runtime as any;
  internal.activeWorkspaceTrusted = true;
  internal.activeWorkspace = '/project';
  internal.restorePermissionMode = internal.restoreFastMode = async () => { throw new Error('must not replay defaults'); };
  internal.refreshProviderCredentials = async () => {};
  const connecting = internal.connectBridgeClient('/unused', internal.generation);
  await nextTurn();
  assert.deepEqual(calls, ['restore']);
  assert.equal(runtime.connectionState.status, 'connecting');
  pending.resolve(undefined); await connecting;
  assert.equal(runtime.connectionState.status, 'connected');
  await runtime.dispose();
});


test('same-UUID replacement disposes the old owner without tombstoning replacement renderer events', async () => {
  const sent: Array<{ channel: string; payload: any }> = [];
  const manager = new SessionRuntimeManager({ launchConfig: ref => ({ workspace: ref.projectPath, sessionId: ref.sessionId, trusted: true }) });
  const ref = { projectPath: '/A', sessionId: '33333333-4444-4555-8666-777777777777' };
  const window = Object.assign(new EventEmitter(), { isDestroyed: () => false,
    send: (channel: string, payload: any) => sent.push({ channel, payload }) });
  manager.registerWindow(window as any, 'app://desktop/index.html');
  const old = await manager.ensure(ref, false);
  await manager.closeSession(ref, { replacing: true });
  const replacementState = sent.at(-1)?.payload.event;
  assert.deepEqual(replacementState, { status: 'disconnected', reason: 'session runtime replaced' });
  assert.equal(isRuntimeRemovedState(replacementState), false);
  const replacement = await manager.ensure({ ...ref, projectPath: '/B' }, false);
  assert.notEqual(old, replacement);
  (replacement as any).setState({ status: 'connected' });
  assert.equal(sent.at(-1)?.payload.event.status, 'connected');
  await manager.closeSession({ ...ref, projectPath: '/B' });
  assert.equal(isRuntimeRemovedState(sent.at(-1)?.payload.event), true);
  await manager.dispose();
});

test('live transcript identity requires both resume proofs and expires on workspace change', async t => {
  const { runtime, client, acknowledgement } = selectedResumeRuntime(t);
  const path = '/saved/selected.jsonl';
  const pending = runtime.resumeOwnedSession(path);
  resumeProof(client);
  assert.equal(runtime.ownsLiveTranscript(path), false);
  assert.equal(runtime.liveHistoryPath, undefined);
  acknowledgement.resolve(undefined);
  await pending;
  assert.equal(runtime.ownsLiveTranscript(path), true);
  assert.equal(runtime.liveHistoryPath, path);
  assert.equal(runtime.ownsLiveTranscript('/other/selected.jsonl'), false);
  const release = runtime.beginWorkspaceChange();
  release();
  assert.equal(runtime.ownsLiveTranscript(path), false);
  assert.equal(runtime.liveHistoryPath, undefined);
});
