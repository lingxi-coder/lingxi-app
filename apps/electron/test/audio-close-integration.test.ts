import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { BridgeClient, validateClientEvent } from '@lingxi/bridge-client';
import { MAX_BRIDGE_FRAME_BYTES } from '@lingxi/bridge-client/protocol';
import { ProviderAudioHost } from '../src/main/audio/providerAudioHost';
import { NativeAudioManager } from '../src/main/audio/nativeAudioManager';
import { SessionRuntime } from '../src/main/bridge';
import { RealtimeAudioController, type RealtimeAudioRuntime } from '../src/main/audio/realtimeAudioController';
import { DiagnosticBuffer } from '../src/main/host-utils';
import { audioConfigurationDefaults } from '../src/shared/generatedAudioConfiguration';
import { CH_DIAGNOSTICS_EXPORT, CH_MICROPHONE_ACCESS_GET, HostController } from '../src/main/host';
import { SettingsStore } from '../src/main/settings';
import { CH_REALTIME_AUDIO_COMMAND, type NativeRealtimeAudioState, type NativeRealtimeAudioRequest, type NativeRealtimeAudioCommand } from '../src/shared/realtimeAudio';
import { RealtimeAudioRequests } from '../src/renderer/bridge/realtimeAudioRequests';
import { CH_BOT_SPEECH_INPUT } from '../../../packages/teams/voice-input';
import { CH_NATIVE_AUDIO_CANCEL, CH_NATIVE_AUDIO_FLOW_LEASE, CH_NATIVE_AUDIO_OPERATION } from '../src/shared/nativeAudio';

class Helper extends EventEmitter {
  readonly stdout = new PassThrough(); readonly stderr = new PassThrough(); readonly stdin = new PassThrough();
  readonly pid = 4242; readonly writes: any[] = []; readonly ackWrites: any[] = []; killCount = 0; autoAck = true;
  readonly captures = new Map<string, { identity: any; owner: any; context: any }>();
  constructor() { super(); this.stdin.write = ((chunk: string | Uint8Array) => {
    const value = JSON.parse(Buffer.from(chunk).toString());
    if (value.command?.type === 'ack_close_receipt') {
      this.ackWrites.push(value);
      if (this.autoAck) queueMicrotask(() => this.stdout.write(`${JSON.stringify({ id: value.id, type: 'response', result: { type: 'close_ack', snapshot: snapshot() } })}\n`));
    } else this.writes.push(value);
    return true;
  }) as typeof this.stdin.write; }
  kill() { this.killCount += 1; this.emit('exit', 0, null); return true; }
  respond(request: any, result: any, extra: Record<string, unknown> = {}, chunkBytes?: number) {
    if (result.type === 'recording_started') this.captures.set(result.handle, { identity: request.request.identity, owner: request.request.owner, context: request.closeContext });
    const origin = request.request?.operation?.type === 'stop_recording' ? this.captures.get(request.request.operation.handle) : undefined;
    const closeReceipt = origin && result.type === 'status' && result.status.recording === false
      ? { disposition: 'closed', ...origin, handle: request.request.operation.handle } : undefined;
    const line = `${JSON.stringify({ id: request.id, type: 'response', result: { type: 'engine_result', snapshot: snapshot(), result, ...(closeReceipt ? { closeReceipt } : {}), ...extra } })}\n`;
    if (!chunkBytes) { this.stdout.write(line); return; }
    const bytes = Buffer.from(line);
    for (let i = 0; i < bytes.length; i += chunkBytes) this.stdout.write(bytes.subarray(i, i + chunkBytes));
  }
}
const capabilities = { service_epoch: 9, support_revision: 1, supported_operations: ['record', 'listen', 'synthesize', 'speak'], readiness: [], max_payload_bytes: 8_000_000 };
function snapshot() { return { helper: { state: 'running', instanceId: '7a269634-4dc7-4270-a2df-23bd7df64582' }, permissions: { microphone: 'granted', speech: 'authorized' }, owner: null, activity: 'idle', audioOperations: [], activeOperationCount: 0, pendingOperationCount: 0, activeRecordingCount: 0, activePlaybackCount: 0, activeModelReferenceCount: 0, voices: [], models: [], mediaSessionModes: [], capabilities }; }
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
async function envelope(helper: Helper, index: number) { for (let n = 0; n < 50; n++) { if (helper.writes[index]) return helper.writes[index]; await tick(); } throw new Error(`missing helper envelope ${index}`); }
async function ackEnvelope(helper: Helper, index: number) { for (let n = 0; n < 50; n++) { if (helper.ackWrites[index]) return helper.ackWrites[index]; await tick(); } throw new Error(`missing helper ack ${index}`); }
async function fixture(overrides: Record<string, unknown> = {}) {
  const helper = new Helper();
  const manager = new NativeAudioManager({ isPackaged: false, resourcesPath: '/resources', userDataPath: '/tmp/lingxi-audio-tests', helperPath: '/tmp/LingXiAudioHelper', diagnostics: new DiagnosticBuffer(), suspendTeardownTimeoutMs: 25, closeAckRetryMs: 10, spawnHelper: () => helper as any, ...overrides });
  const priming = manager.request({ type: 'get_snapshot' }); const request = await envelope(helper, 0);
  helper.stdout.write(`${JSON.stringify({ id: request.id, type: 'response', result: { type: 'snapshot', snapshot: snapshot() } })}\n`); await priming;
  return { manager, helper, async close() { await manager.dispose(); helper.stdin.end(); helper.stdout.end(); helper.stderr.end(); } };
}
const owner = { type: 'session', session_id: 's' } as const;
const started = (handle: string) => ({ type: 'recording_started', handle });
const stopped = { type: 'status', status: { recording: false, playing: false } };

async function uiOwnerFixture(audio: NativeAudioManager) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'lingxi-audio-owner-close-')));
  const settings = new SettingsStore(root), projectPath = settings.conversationSpaces.globalWorkspaces.chat;
  const sessionId = '11111111-2222-4333-8444-555555555555';
  const leaseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  await settings.conversationSpaces.register({ projectPath, projectId: null, sessionId, mode: 'chat' });
  settings.setActiveSession({ projectPath, sessionId });
  const runtime = new SessionRuntime({ projectPath, sessionId, launchConfig: () => ({ workspace: projectPath, trusted: true, sessionId }) });
  (runtime as any).setState({ status: 'connected' });
  const bridge = { registerWindow() {}, registerIpc() {}, get: (id: string) => id === sessionId ? runtime : undefined,
    isProjectClosing: () => false, retainBackgroundSession: () => () => {} };
  const handlers = new Map<string, (...args: any[]) => any>();
  const diagnostics = new DiagnosticBuffer();
  const host = new HostController(settings, bridge as any, diagnostics, {} as any,
    { handle: (name: string, handler: any) => handlers.set(name, handler), removeHandler() {} } as any, undefined, undefined, audio);
  const frame = { url: 'http://127.0.0.1:4242' }, sender = { id: 7, mainFrame: frame, isDestroyed: () => false, once() {}, send() {} };
  host.registerWindow(sender as any, frame.url); host.registerIpc();
  const event = { sender, senderFrame: frame };
  const lease = (retain: boolean) => handlers.get(CH_NATIVE_AUDIO_FLOW_LEASE)!(event, sessionId, leaseId, retain);
  const listen = (agentFlow = false) => handlers.get(CH_NATIVE_AUDIO_OPERATION)!(event, { type: 'listen', language: 'en-US' }, undefined, undefined,
    { sessionId, leaseId, ...(agentFlow ? { agentFlow: true } : {}) });
  return { runtime, lease, listen, host, settings, diagnostics, event, handlers, sessionId, async close() { host.dispose(); await runtime.dispose(); rmSync(root, { recursive: true, force: true }); } };
}

function answerClose(helper: Helper, command: any, overrides: Record<string, unknown> = {}) {
  const closeReceipt = { disposition: 'closed', context: command.command.closeContext, identity: command.command.identity,
    owner: command.command.owner, ...overrides };
  helper.stdout.write(`${JSON.stringify({ id: command.id, type: 'response', result: { type: 'close_receipt', snapshot: snapshot(), closeReceipt } })}\n`);
}

test('helper stdout accepts a full-size JSON frame and another response in one read', async () => {
  const f = await fixture();
  try {
    const first = f.manager.request({ type: 'get_snapshot' });
    const second = f.manager.request({ type: 'get_snapshot' });
    const line = (id: string) => JSON.stringify({ id, type: 'response', result: { type: 'snapshot', snapshot: snapshot() } });
    const a = line((await envelope(f.helper, 1)).id);
    const b = line((await envelope(f.helper, 2)).id);
    const bytes = Buffer.alloc(MAX_BRIDGE_FRAME_BYTES + Buffer.byteLength(b) + 2, 0x20);
    bytes.write(a);
    bytes.write('\n' + b + '\n', MAX_BRIDGE_FRAME_BYTES);
    f.helper.stdout.write(bytes);
    assert.equal((await first).type, 'snapshot');
    assert.equal((await second).type, 'snapshot');
    assert.equal(f.helper.killCount, 0);
  } finally { await f.close(); }
});

for (const terminated of [true, false]) {
  test(`helper stdout rejects a one-byte overflow ${terminated ? 'with' : 'without'} a newline`, async () => {
    const f = await fixture();
    try {
      const pending = f.manager.request({ type: 'get_snapshot' });
      const { id } = await envelope(f.helper, 1);
      // Including a three-byte character keeps the UTF-16 length below the limit.
      const bytes = Buffer.alloc(MAX_BRIDGE_FRAME_BYTES + 1 + Number(terminated), 0x20);
      bytes.write(JSON.stringify({ id, type: 'error', error: { message: '音' } }));
      if (terminated) {
        bytes[bytes.length - 1] = 0x0a;
        f.helper.stdout.write(bytes);
      } else {
        f.helper.stdout.write(bytes.subarray(0, MAX_BRIDGE_FRAME_BYTES));
        assert.equal(f.helper.killCount, 0);
        f.helper.stdout.write(bytes.subarray(MAX_BRIDGE_FRAME_BYTES));
      }
      const response = await pending;
      assert.equal(response.type, 'error');
      assert.match(response.error.message, /stdout frame exceeded/);
      assert.equal(f.helper.killCount, 1);
      assert.equal(f.manager.getSnapshot().helper.state, 'failed');
    } finally { await f.close(); }
  });
}

test('authorized segment goes only to the local helper without acquiring a microphone or returning after cancellation', async () => {
  const f = await fixture();
  try {
    const first = f.manager.recognizeBotSegment(new Int16Array(3200).fill(800), new AbortController().signal);
    const job = await envelope(f.helper, 1);
    assert.equal(job.command.type, 'bot_transcribe');
    assert.equal(Buffer.from(job.command.pcm, 'base64').length, 6400);
    assert.equal(job.command.owner, undefined);
    f.helper.stdout.write(JSON.stringify({ id: job.id, type: 'response', result: {
      type: 'listening_finished', transcript: { text: 'simulated' }, snapshot: snapshot(),
    } }) + '\n');
    assert.equal(await first, 'simulated');
    const abort = new AbortController();
    const second = f.manager.recognizeBotSegment(new Int16Array(3200), abort.signal);
    const started = await envelope(f.helper, 2);
    abort.abort();
    const cancel = await envelope(f.helper, 3);
    assert.equal(cancel.kind, 'media_cancel');
    assert.equal(cancel.target_id, started.id);
    f.helper.stdout.write(JSON.stringify({ id: started.id, type: 'response', result: {
      type: 'listening_finished', transcript: { text: 'late' }, snapshot: snapshot(),
    } }) + '\n');
    await assert.rejects(second, /LOCAL_ASR_FAILED/);
    await assert.rejects(f.manager.request(job.command));
    assert.ok(f.helper.writes.every(item => !item.request?.operation));
  } finally { await f.close(); }
});

test('realtime preflight keeps private provider diagnostics out of IPC and the log', async () => {
  const f = await fixture(), ui = await uiOwnerFixture(f.manager);
  try {
    const config = audioConfigurationDefaults();
    config.conversation.mode = 'realtime';
    ui.settings.update({ voice: config, voiceRevision: 0 });
    Object.defineProperty(ui.runtime, 'realtimeAudioSupported', { value: true });
    Object.defineProperty(ui.runtime, 'audioSessionContext', { value: { sessionId: ui.sessionId, profileId: 'private-account', accountScope: 'pinned' } });
    f.manager.checkRealtime = async () => ({ supported: true, ready: false, profileId: 'private-account', reason: 'private-provider-error' });
    const live = ui.handlers.get(CH_REALTIME_AUDIO_COMMAND)!;
    await assert.rejects(live(ui.event, 'start'), { message: 'realtime_audio/configuration' });
    const diagnostics = ui.diagnostics.snapshot().filter(d => d.message.includes('"realtime_audio"'));
    assert.deepEqual(diagnostics.map(d => JSON.parse(d.message)), [
      { event: 'realtime_audio', stage: 'preflight' },
      { event: 'realtime_audio', stage: 'preflight_failed', reason: 'configuration' },
    ]);
    assert.equal(f.helper.writes.length, 1);
  } finally { await ui.close(); await f.close(); }
});

test('Bot audio IPC rejects unapproved PCM, non-main frames and unbound native starts', async () => {
  const f = await fixture(), ui = await uiOwnerFixture(f.manager);
  try {
    const input = ui.handlers.get(CH_BOT_SPEECH_INPUT)!;
    const live = ui.handlers.get(CH_REALTIME_AUDIO_COMMAND)!;
    const request = { action:'utterance', id:'simulation-audio-session', pcm: new Int16Array(16000) };
    await assert.rejects(input({ ...ui.event, senderFrame:{ url:'http://127.0.0.1:4242' } }, request), /unauthorized/);
    assert.deepEqual(await input(ui.event, request), {status:'expired'});
    (ui.host as any).botsUi = { botIdOfSession: () => 'test', replyPreferences: () => ({ revision: 1 }) };
    await assert.rejects(live(ui.event, 'start'), /Invalid realtime audio target/);
    await (ui.host as any).botSpeechGrants.handle(7, {action:'call', id:'simulated-grant-01'}, {
      scope: () => 'test', allow: async () => true, recognize: async () => 'unused',
    });
    assert.throws(() => ui.lease(true), /Audio input busy/);
    await assert.rejects(ui.handlers.get(CH_NATIVE_AUDIO_OPERATION)!(ui.event,
      { type: 'start_recording', sample_rate_hz: 16000, format: 'wav' }), /Audio input busy/);
    assert.equal(f.helper.writes.length, 1);
  } finally { await ui.close(); await f.close(); }
});

test('Bot reply IPC binds the active session and stored preferences and never accepts a renderer service override', async () => {
  const f = await fixture(), ui = await uiOwnerFixture(f.manager);
  try {
    const botId = 'Bot0000000000000000001';
    (ui.host as any).botsUi = { botIdOfSession: () => botId, replyPreferences: () => ({
      revision: 4, voice: { version: 1, reply: 'voice', rate: 1.25, service: { source: 'system' } },
    }) };
    const lease = { kind: 'bot-reply', sessionId: ui.sessionId, botId, botRevision: 4, voiceRevision: 0, playbackId: 'synthetic-1' };
    const speak = (patch = {}, override?: unknown, type = 'speak') => ui.handlers.get(CH_NATIVE_AUDIO_OPERATION)!(
      ui.event, { type, text: 'synthetic fixture', rate: 2 }, undefined, override, { ...lease, ...patch });
    for (const patch of [{ botRevision: 3 }, { botId: 'other' }, { sessionId: 'other' }, { voiceRevision: 2 }, { accountScope: 'other' }]) {
      await assert.rejects(speak(patch), /Bot playback/);
    }
    await assert.rejects(speak({}, audioConfigurationDefaults()), /Bot playback/);
    await assert.rejects(speak({}, undefined, 'listen'), /Bot playback/);
    assert.equal(f.helper.writes.length, 1);
    const playback = speak();
    const request = await envelope(f.helper, 1);
    assert.equal(request.request.owner.instance_id, 'bot-reply-7');
    assert.equal(request.request.operation.rate, 1.25);
    assert.equal(request.configuration.speech.source, 'system');
    assert.equal(ui.runtime.hasActiveAudio, true);
    await assert.rejects(speak({ playbackId: 'second' }), /Bot playback/);
    f.helper.respond(request, { type: 'playback_completed', duration_ms: 20 });
    assert.equal((await playback).result.type, 'playback_completed');
  } finally { await ui.close(); await f.close(); }
});

test('Bot speech timeout keeps its lease through a mismatched receipt, then allows verified release', async () => {
  const f = await fixture(), ui = await uiOwnerFixture(f.manager);
  try {
    const botId = 'Bot0000000000000000001';
    (ui.host as any).botsUi = { botIdOfSession: () => botId, replyPreferences: () => ({ revision: 1 }) };
    const lease = { kind: 'bot-reply', sessionId: ui.sessionId, botId, botRevision: 1, voiceRevision: 0, playbackId: 'first' };
    const play = (playbackId: string) => ui.handlers.get(CH_NATIVE_AUDIO_OPERATION)!(ui.event,
      { type: 'speak', text: 'synthetic' }, undefined, undefined, { ...lease, playbackId });
    const cancel = (playbackId: string) => ui.handlers.get(CH_NATIVE_AUDIO_CANCEL)!(ui.event, { ...lease, playbackId });
    const pending = play('first');
    const request = await envelope(f.helper, 1);
    await assert.rejects(cancel('stale'), /no longer owned/);
    f.helper.respond(request, { type: 'failed', error: { kind: 'timeout', message: 'synthetic timeout' } });
    assert.equal((await pending).result.type, 'failed');
    const close = await envelope(f.helper, 2);
    answerClose(f.helper, close, { context: { ...close.command.closeContext, flight_id: 'old' } });
    await tick(); await tick();
    assert.ok(ui.runtime.hasActiveAudio);
    await assert.rejects(play('next'), /unavailable/);
    const closing = cancel('first');
    answerClose(f.helper, await envelope(f.helper, 3));
    await closing;
    await tick();
    await cancel('first');
    assert.equal(ui.runtime.hasActiveAudio, false);
  } finally { await ui.close(); await f.close(); }
});

test('immediate question dictation waits for the previous UI owner to close', async () => {
  const f = await fixture();
  try {
    const closing = f.manager.endAudioOwner({ type: 'ui', instance_id: '7' });
    const end = await envelope(f.helper, 1);
    assert.equal(end.request.operation.type, 'end_owner');
    const next = f.manager.executeUiAudioOperation({ type: 'listen', language: 'en-US' }, '7');
    await tick();
    assert.equal(f.helper.writes.length, 2);
    f.helper.respond(end, { type: 'owner_ended' });
    await closing;
    const listen = await envelope(f.helper, 2);
    assert.equal(listen.request.operation.type, 'listen');
    const transcript = { type: 'transcript', text: 'new answer', language: 'en-US' };
    f.helper.respond(listen, transcript);
    assert.deepEqual((await next).result, transcript);
  } finally { await f.close(); }
});

test('UI audio keeps the original runtime after an admitted timeout until the exact close receipt', async () => {
  const f = await fixture(), ui = await uiOwnerFixture(f.manager);
  try {
    ui.lease(true);
    const listening = ui.listen(), request = await envelope(f.helper, 1);
    f.helper.respond(request, { type: 'failed', error: { kind: 'timeout', message: 'fixture timeout' } });
    assert.equal((await listening).result.type, 'failed');
    const firstClose = await envelope(f.helper, 2);
    ui.lease(false);
    assert.equal(ui.runtime.hasActiveAudio, true);
    assert.throws(() => ui.runtime.beginWorkspaceChange(), /active work/);
    answerClose(f.helper, firstClose, { context: { ...firstClose.command.closeContext, flight_id: 'old-flight' } });
    await tick(); await tick();
    assert.equal(ui.runtime.hasActiveAudio, true, 'a receipt from a different flight is not proof');
    let rejectedOwnerReleased = false;
    const blocked = await f.manager.executeUiAudioOperation({ type: 'listen', language: 'en-US' }, '7', undefined, undefined, undefined,
      () => { rejectedOwnerReleased = true; });
    assert.equal(blocked.result.type, 'failed_without_resource');
    assert.equal(rejectedOwnerReleased, true, 'an unrelated rejected request has no ownership of the old flight');
    const closing = f.manager.cancelAudioRequest(request.request.identity);
    const retry = await envelope(f.helper, 3); answerClose(f.helper, retry);
    assert.equal(await closing, 'verified'); await tick();
    assert.equal(ui.runtime.hasActiveAudio, false);
    const endChange = ui.runtime.beginWorkspaceChange(); endChange();
  } finally { await ui.close(); await f.close(); }
});

test('a native speech interruption waits for the exact close before reopening the microphone', async () => {
  for (const confirmed of [true, false]) {
    const f = await fixture();
    try {
      const speech = f.manager.executeUiAudioOperation({ type: 'speak', text: 'hello' }, '7');
      const request = await envelope(f.helper, 1);
      const failure = { type: 'failed', error: { kind: 'cancelled', message: 'speech playback was interrupted' } };
      f.helper.respond(request, failure);
      const close = await envelope(f.helper, 2);
      assert.deepEqual(close.command.identity, request.request.identity);
      assert.deepEqual(close.command.closeContext, request.closeContext);
      const listen = () => f.manager.executeUiAudioOperation({ type: 'listen' }, '7');
      assert.equal((await listen()).result.type, 'failed_without_resource');
      answerClose(f.helper, close, confirmed ? {} : { context: { ...close.command.closeContext, flight_id: 'wrong' } });
      const { result } = await speech;
      if (!confirmed) {
        assert.equal(result.type, 'failed');
        if (result.type === 'failed') assert.equal(result.error.kind, 'unavailable');
        assert.equal((await listen()).result.type, 'failed_without_resource');
        assert.equal(f.helper.ackWrites.length, 0);
      } else {
        assert.deepEqual(result, failure);
        const next = listen();
        f.helper.respond(await envelope(f.helper, 3), { type: 'transcript', text: 'ready' });
        assert.equal((await next).result.type, 'transcript');
        assert.deepEqual((await ackEnvelope(f.helper, 0)).command.identity, request.request.identity);
      }
    } finally { await f.close(); }
  }
});

test('interrupting provider speech after synthesis joins its local playback before starting another listen', async () => {
  const configuration = audioConfigurationDefaults();
  configuration.speech.source = 'provider';
  const f = await fixture({ getAudioConfiguration: () => configuration,
    providerAudio: { execute: async () => ({ type: 'synthesized', pcm_base64: 'AAA=', sample_rate_hz: 24_000 }) } });
  try {
    let released = false;
    const speech = f.manager.executeUiAudioOperation({ type: 'speak', text: 'hello' }, '7', undefined, undefined, undefined, () => { released = true; });
    const play = await envelope(f.helper, 1);
    assert.equal(play.request.operation.type, 'play');
    const stopping = f.manager.cancelUiAudioOperations('7');
    const close = await envelope(f.helper, 2);
    assert.deepEqual(close.command.identity, play.request.identity);
    f.helper.respond(play, { type: 'failed', error: { kind: 'cancelled', message: 'interrupted' } });
    await tick();
    assert.equal(released, false);
    answerClose(f.helper, close);
    const end = await envelope(f.helper, 3);
    assert.equal(end.request.operation.type, 'end_owner');
    f.helper.respond(end, { type: 'owner_ended' });
    await stopping;
    const { result } = await speech;
    assert.equal(result.type, 'failed');
    if (result.type === 'failed') assert.equal(result.error.kind, 'cancelled');
    assert.equal(released, true);
    const listen = f.manager.executeUiAudioOperation({ type: 'listen' }, '7');
    f.helper.respond(await envelope(f.helper, 4), { type: 'transcript', text: 'ready' });
    assert.equal((await listen).result.type, 'transcript');
    assert.equal(f.helper.killCount, 0);
  } finally { await f.close(); }
});

test('silent Flow waits for the exact microphone close, then Retry can listen on the same lease', async () => {
  const f = await fixture(), ui = await uiOwnerFixture(f.manager);
  try {
    ui.lease(true);
    const pending = ui.listen();
    const listen = await envelope(f.helper, 1);
    const silence = { type: 'failed', error: { kind: 'no_speech', message: 'no speech was recognized' } };
    f.helper.respond(listen, silence);
    const close = await envelope(f.helper, 2);
    assert.equal(close.command.type, 'cancel_operation');
    assert.deepEqual(close.command.identity, listen.request.identity);
    assert.deepEqual(close.command.owner, listen.request.owner);
    assert.deepEqual(close.command.closeContext, listen.closeContext);
    let settled = false;
    void pending.then(() => { settled = true; });
    await tick();
    assert.equal(settled, false);
    answerClose(f.helper, close);
    assert.deepEqual((await pending).result, silence);
    assert.deepEqual((await ackEnvelope(f.helper, 0)).command.identity, listen.request.identity);
    const retry = ui.listen();
    const next = await envelope(f.helper, 3);
    assert.equal(next.request.operation.type, 'listen');
    assert.notDeepEqual(next.request.identity, listen.request.identity);
    f.helper.respond(next, { type: 'transcript', text: '重试成功' });
    assert.equal((await retry).result.text, '重试成功');
    ui.lease(false);
    assert.equal(ui.runtime.hasActiveAudio, false);
    await f.manager.suspend('window hidden');
    assert.equal(f.helper.killCount, 0);
  } finally { await ui.close(); await f.close(); }
});

test('silent listening does not free a mismatched flight and can retry its close after leaving the panel', async () => {
  const f = await fixture(), ui = await uiOwnerFixture(f.manager);
  try {
    ui.lease(true);
    const pending = ui.listen();
    f.helper.respond(await envelope(f.helper, 1), { type: 'failed', error: { kind: 'no_speech', message: 'no speech was captured' } });
    const close = await envelope(f.helper, 2);
    answerClose(f.helper, close, { context: { ...close.command.closeContext, flight_id: 'wrong' } });
    assert.equal((await pending).result.error.kind, 'unavailable');
    ui.lease(false);
    assert.equal(ui.runtime.hasActiveAudio, true);
    assert.equal((await f.manager.executeUiAudioOperation({ type: 'listen' }, '7')).result.type, 'failed_without_resource');
    const closing = f.manager.cancelUiAudioOperations('7');
    const retry = await envelope(f.helper, 3);
    assert.deepEqual(retry.command, close.command);
    answerClose(f.helper, retry);
    await closing;
    assert.equal(ui.runtime.hasActiveAudio, false);
  } finally { await ui.close(); await f.close(); }
});

test('a second window cannot record or speak while Flow thinks or while its input drains', async () => {
  const f = await fixture(), ui = await uiOwnerFixture(f.manager);
  try {
    const frame = { url: 'http://127.0.0.1:4242' };
    const sender = { ...ui.event.sender, id: 8, mainFrame: frame };
    ui.host.registerWindow(sender as any, frame.url);
    const event = { sender, senderFrame: frame };
    const other = (retain: boolean) => ui.handlers.get(CH_NATIVE_AUDIO_FLOW_LEASE)!(event, ui.sessionId,
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', retain);
    ui.lease(true);
    assert.throws(() => other(true), /busy/);
    for (const type of ['start_recording', 'speak']) {
      await assert.rejects(ui.handlers.get(CH_NATIVE_AUDIO_OPERATION)!(event, { type }), /busy/);
    }
    assert.equal(f.helper.writes.length, 1);
    const listening = ui.listen(), request = await envelope(f.helper, 1);
    await assert.rejects(ui.listen(), /busy/);
    assert.equal(f.helper.writes.length, 2);
    ui.lease(false);
    assert.throws(() => other(true), /busy/);
    f.helper.respond(request, { type: 'transcript', text: 'done', language: 'en-US' });
    assert.equal((await listening).result.type, 'transcript');
    other(true);
    other(false);
    assert.equal(ui.runtime.hasActiveAudio, false);
  } finally { await ui.close(); await f.close(); }
});

test('UI audio releases its runtime after ordinary completion and before-admission rejection', async () => {
  const f = await fixture(), ui = await uiOwnerFixture(f.manager);
  try {
    ui.lease(true);
    const listening = ui.listen(), request = await envelope(f.helper, 1);
    f.helper.respond(request, { type: 'transcript', text: 'done', language: 'en-US' });
    assert.equal((await listening).result.type, 'transcript');
    ui.lease(false); assert.equal(ui.runtime.hasActiveAudio, false);
    ui.lease(true); (f.manager as any).audioSuspending = true;
    assert.equal((await ui.listen()).result.type, 'failed');
    ui.lease(false); assert.equal(ui.runtime.hasActiveAudio, false);
    (f.manager as any).audioSuspending = false;
  } finally { await ui.close(); await f.close(); }
});

const readyRecognition = async () => ({
  capability: { kind: 'recognition', profileId: 'a', providerId: 'speech', supported: true, readiness: 'ready', defaultModelId: 'asr', modelIds: ['asr'] },
});

function inputLevel(helper: Helper, level: number, id = '7') {
  helper.stdout.write(JSON.stringify({ type: 'event', event: { type: 'input_level', owner: { kind: 'ui', id }, level } }) + '\n');
}

test('exhausted audio accounts fail before Agent Flow can open the microphone', async () => {
  const configuration = audioConfigurationDefaults(); configuration.recognition.source = 'provider';
  const f = await fixture({ getAudioConfiguration: () => configuration, providerAudio: {
    probeOperation: async () => ({ capability: { ...((await readyRecognition()).capability), readiness: 'unreachable' },
      reason: 'Cloud audio quota exhausted' }),
    execute: async () => assert.fail('unexpected provider dispatch'),
  } });
  const ui = await uiOwnerFixture(f.manager);
  try {
    ui.lease(true);
    const { result } = await ui.listen(true);
    assert.equal(result.error.message, 'Cloud audio quota exhausted');
    assert.equal(f.helper.writes.length, 1, 'only the initial device snapshot is allowed');
    ui.lease(false);
    assert.equal(ui.runtime.hasActiveAudio, false);
  } finally { await ui.close(); await f.close(); }
});

test('Agent Flow bounds an unresponsive account check before opening the microphone', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const configuration = audioConfigurationDefaults(); configuration.recognition.source = 'provider';
  let probing = false;
  const f = await fixture({ getAudioConfiguration: () => configuration, providerAudio: {
    probeOperation: (_kind: unknown, _config: unknown, _session: unknown, signal: AbortSignal) => new Promise((_, reject) => {
      probing = true;
      signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
    }),
  } });
  const ui = await uiOwnerFixture(f.manager);
  try {
    ui.lease(true);
    const listening = ui.listen(true);
    await tick();
    assert.ok(probing);
    t.mock.timers.tick(10_000);
    const { result } = await listening;
    assert.equal(result.error.kind, 'timeout');
    assert.equal(f.helper.writes.length, 1);
    ui.lease(false);
    assert.equal(ui.runtime.hasActiveAudio, false);
  } finally { t.mock.timers.reset(); await ui.close(); await f.close(); }
});

for (const source of ['automatic', 'provider'] as const) {
  for (const reason of ['quota', 'timeout'] as const) {
    test(`Agent Flow ${source} returns ${reason} without opening the microphone`, async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const config = audioConfigurationDefaults();
      config.recognition.source = source;
      let delayed!: (value: unknown) => void;
      const service = new ProviderAudioHost({
        isPackaged: false, resourcesPath: '/unused', cwd: () => '/tmp', session: () => undefined,
        resolveProviderAccounts: () => new Promise(resolve => { delayed = () => resolve(undefined); }),
        spawnProcess: () => assert.fail('must not start a child after a deadline'),
      });
      const f = await fixture({ getAudioConfiguration: () => config, providerAudio: {
        probeOperation: reason === 'quota' ? async () => ({
          capability: { ...(await readyRecognition()).capability, readiness: 'unreachable' }, reason: 'Cloud audio quota exhausted',
        }) : service.probeOperation.bind(service),
      } });
      const ui = await uiOwnerFixture(f.manager);
      (ui.runtime as any).cachedAudioSessionContext = { sessionId: ui.sessionId, profileId: 'a', accountScope: 'user' };
      try {
        ui.lease(true);
        const pending = ui.listen(true);
        await tick();
        if (reason === 'timeout') {
          assert.ok(delayed);
          t.mock.timers.tick(10_000);
        }
        const { result } = await pending;
        assert.equal(result.error.message, reason === 'quota' ? 'Cloud audio quota exhausted' : 'Cloud audio account check timed out');
        if (reason === 'timeout') { delayed(undefined); await tick(); }
        assert.equal(f.helper.writes.length, 1);
        ui.lease(false);
        assert.equal(ui.runtime.hasActiveAudio, false);
      } finally { t.mock.timers.reset(); await ui.close(); await f.close(); }
    });
  }
}

test('unexpected preflight exceptions are not presented as missing configuration', async () => {
  const config = audioConfigurationDefaults(); config.recognition.source = 'provider';
  const f = await fixture({ getAudioConfiguration: () => config, providerAudio: {
    probeOperation: async () => { throw new Error('private child diagnostics'); },
  } });
  const ui = await uiOwnerFixture(f.manager);
  try {
    ui.lease(true);
    assert.equal((await ui.listen(true)).result.error.message, 'Cloud audio service unavailable');
    ui.lease(false);
  } finally { await ui.close(); await f.close(); }
});

for (const end of ['cancel', 'timeout'] as const) {
  test(`after capture, ${end} before dispatch releases the owner and discards late credentials`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const config = audioConfigurationDefaults(); config.recognition.source = 'provider';
    let complete!: () => void;
    const service = new ProviderAudioHost({
      isPackaged: false, resourcesPath: '/unused', cwd: () => '/tmp', session: () => undefined,
      resolveProviderAccounts: () => new Promise(resolve => { complete = () => resolve(undefined); }),
      spawnProcess: () => assert.fail('no dispatch'),
    });
    const f = await fixture({ getAudioConfiguration: () => config, providerAudio: {
      probeOperation: readyRecognition, execute: service.execute.bind(service),
    } });
    const ui = await uiOwnerFixture(f.manager);
    try {
      ui.lease(true);
      const listening = ui.listen(true);
      f.helper.respond(await envelope(f.helper, 1), started('closed-local'));
      await tick();
      await f.manager.finishUiAudioListen('7');
      const stop = await envelope(f.helper, 2);
      f.helper.respond(stop, { type: 'recording', audio_base64: 'AQI=', mime_type: 'audio/wav' },
        { closeReceipt: { disposition: 'closed', ...f.helper.captures.get('closed-local'), handle: 'closed-local' } });
      await tick();
      assert.ok(complete);
      if (end === 'cancel') {
        const cancelling = f.manager.cancelUiAudioOperations('7');
        const endOwner = await envelope(f.helper, 3);
        assert.equal(endOwner.request.operation.type, 'end_owner');
        f.helper.respond(endOwner, { type: 'owner_ended' });
        await cancelling;
      } else t.mock.timers.tick(10_000);
      const { result } = await listening;
      if (end === 'timeout') assert.equal(result.error.message, 'Cloud audio account check timed out');
      complete(); await tick();
      ui.lease(false);
      assert.equal(ui.runtime.hasActiveAudio, false);
      assert.doesNotThrow(() => ui.runtime.beginWorkspaceChange());
    } finally { t.mock.timers.reset(); await ui.close(); await f.close(); }
  });
}

test('provider Agent Flow waits for a phrase and 1.2s of quiet, then transcribes once without an orb press', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  const configuration = audioConfigurationDefaults(); configuration.recognition.source = 'provider';
  let calls = 0;
  const f = await fixture({ getAudioConfiguration: () => configuration,
    providerAudio: { probeOperation: readyRecognition, execute: async () => { calls++; return { type: 'transcript', text: '你好' }; } } });
  const ui = await uiOwnerFixture(f.manager);
  try {
    ui.lease(true);
    const listening = ui.listen(true);
    f.helper.respond(await envelope(f.helper, 1), started('flow')); await tick();
    const level = (value: number, id?: string) => { inputLevel(f.helper, value, id); t.mock.timers.tick(60); };
    level(0.08, 'settings-7'); level(0.08, 'settings-7'); level(0.08, 'settings-7');
    level(0.002); level(0.09); level(0.001);
    t.mock.timers.tick(1500); await tick();
    assert.equal(f.helper.writes.length, 2, 'background levels and a single click do not submit');
    level(0.04); level(0.06); level(0.05);
    t.mock.timers.tick(950);
    inputLevel(f.helper, 0.04); // speaking again before the pause is long enough
    t.mock.timers.tick(1199); await tick();
    assert.equal(f.helper.writes.length, 2);
    t.mock.timers.tick(1);
    const stop = await envelope(f.helper, 2);
    assert.deepEqual(stop.request.operation, { type: 'stop_recording', handle: 'flow' });
    await f.manager.finishUiAudioListen('7');
    f.helper.respond(stop, { type: 'recording', audio_base64: 'AQI=', mime_type: 'audio/wav' },
      { closeReceipt: { disposition: 'closed', ...f.helper.captures.get('flow'), handle: 'flow' } });
    assert.deepEqual((await listening).result, { type: 'transcript', text: '你好' });
    assert.equal(calls, 1);
    assert.equal(f.helper.writes.length, 3);
    ui.lease(false);
    assert.equal(ui.runtime.hasActiveAudio, false);
  } finally { t.mock.timers.reset(); await ui.close(); await f.close(); }
});

test('provider Agent Flow closes on initial silence without uploading the recording', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const configuration = audioConfigurationDefaults(); configuration.recognition.source = 'provider';
  let calls = 0;
  const f = await fixture({ getAudioConfiguration: () => configuration,
    providerAudio: { probeOperation: readyRecognition, execute: async () => { calls++; return { type: 'transcript', text: 'noise' }; } } });
  const ui = await uiOwnerFixture(f.manager);
  try {
    ui.lease(true);
    const listening = ui.listen(true);
    f.helper.respond(await envelope(f.helper, 1), started('quiet')); await tick();
    inputLevel(f.helper, 0.001);
    t.mock.timers.tick(15_000);
    const stop = await envelope(f.helper, 2);
    f.helper.respond(stop, { type: 'recording', audio_base64: 'AQI=', mime_type: 'audio/wav' },
      { closeReceipt: { disposition: 'closed', ...f.helper.captures.get('quiet'), handle: 'quiet' } });
    assert.equal((await listening).result.error.kind, 'no_speech');
    assert.equal(calls, 0);
    ui.lease(false);
    assert.equal(ui.runtime.hasActiveAudio, false);
  } finally { t.mock.timers.reset(); await ui.close(); await f.close(); }
});

test('ordinary provider dictation stays manual and a 30 second WAV survives the helper pipe', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const configuration = audioConfigurationDefaults(); configuration.recognition.source = 'provider';
  const clip = Buffer.alloc(44 + 30 * 16_000 * 2).toString('base64');
  let received = 0;
  const f = await fixture({ getAudioConfiguration: () => configuration,
    providerAudio: { probeOperation: readyRecognition, execute: async (_kind: string, _config: unknown, payload: { audioBase64: string }) => {
      received = payload.audioBase64.length; return { type: 'transcript', text: 'long recording' };
    } } });
  const ui = await uiOwnerFixture(f.manager);
  try {
    ui.lease(true);
    const listening = ui.listen();
    f.helper.respond(await envelope(f.helper, 1), started('dictation')); await tick();
    for (let n = 0; n < 5; n++) { inputLevel(f.helper, 0.05); t.mock.timers.tick(60); }
    t.mock.timers.tick(30_000); await tick();
    assert.equal(f.helper.writes.length, 2);
    await f.manager.finishUiAudioListen('7');
    const stop = await envelope(f.helper, 2);
    f.helper.respond(stop, { type: 'recording', audio_base64: clip, mime_type: 'audio/wav' },
      { closeReceipt: { disposition: 'closed', ...f.helper.captures.get('dictation'), handle: 'dictation' } });
    assert.equal((await listening).result.type, 'transcript');
    assert.equal(received, clip.length);
    assert.equal(f.helper.killCount, 0);
    ui.lease(false);
  } finally { t.mock.timers.reset(); await ui.close(); await f.close(); }
});

test('provider UI listening keeps the owner until every admitted child capture closes', async () => {
  const configuration = audioConfigurationDefaults(); configuration.recognition.source = 'provider';
  const f = await fixture({ getAudioConfiguration: () => configuration,
    providerAudio: { probeOperation: readyRecognition, execute: async () => { throw new Error('failed capture cannot reach provider'); } } });
  const ui = await uiOwnerFixture(f.manager);
  try {
    ui.lease(true);
    const listening = ui.listen(), start = await envelope(f.helper, 1);
    assert.equal(start.request.operation.type, 'start_recording');
    f.helper.respond(start, started('provider-child')); await tick();
    await f.manager.finishUiAudioListen('7');
    const stop = await envelope(f.helper, 2); assert.equal(stop.request.operation.type, 'stop_recording');
    f.helper.respond(stop, { type: 'failed', error: { kind: 'native_failure', message: 'stop failed' } });
    assert.equal((await listening).result.type, 'failed'); ui.lease(false);
    const close1 = await envelope(f.helper, 3), close2 = await envelope(f.helper, 4);
    assert.equal(ui.runtime.hasActiveAudio, true);
    const startClose = [close1, close2].find(command => command.command.identity.id === start.request.identity.id)!;
    const stopClose = [close1, close2].find(command => command.command.identity.id === stop.request.identity.id)!;
    assert.ok(startClose && stopClose);
    answerClose(f.helper, stopClose); await tick();
    assert.equal(ui.runtime.hasActiveAudio, true, 'the capture origin remains unconfirmed');
    answerClose(f.helper, startClose, { handle: 'provider-child' }); await tick(); await tick();
    assert.equal(ui.runtime.hasActiveAudio, false);
  } finally { await ui.close(); await f.close(); }
});

test('provider UI listening releases its owner on normal child and provider completion', async () => {
  const configuration = audioConfigurationDefaults(); configuration.recognition.source = 'provider';
  const f = await fixture({ getAudioConfiguration: () => configuration,
    providerAudio: { probeOperation: readyRecognition, execute: async () => ({ type: 'transcript', text: 'provider result', language: 'en-US' }) } });
  const ui = await uiOwnerFixture(f.manager);
  try {
    ui.lease(true);
    const listening = ui.listen(), start = await envelope(f.helper, 1);
    f.helper.respond(start, started('normal-provider-child')); await tick();
    await f.manager.finishUiAudioListen('7');
    const stop = await envelope(f.helper, 2);
    const origin = f.helper.captures.get('normal-provider-child'); assert.ok(origin);
    f.helper.respond(stop, { type: 'recording', audio_base64: 'AQI=', mime_type: 'audio/wav' },
      { closeReceipt: { disposition: 'closed', ...origin, handle: 'normal-provider-child' } });
    assert.equal((await listening).result.type, 'transcript'); ui.lease(false);
    assert.equal(ui.runtime.hasActiveAudio, false);
  } finally { await ui.close(); await f.close(); }
});

function dictationWav(seconds: number) {
  const size = seconds * 16_000 * 2;
  const bytes = Buffer.alloc(44 + size);
  bytes.write('RIFF'); bytes.writeUInt32LE(size + 36, 4); bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16_000, 24); bytes.writeUInt32LE(32_000, 28);
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36); bytes.writeUInt32LE(size, 40);
  return bytes.toString('base64');
}

for (const [seconds, chunkBytes] of [[25, undefined], [30, 64 * 1024]] as const) {
  test(`provider UI sends a ${seconds}s WAV once and acknowledges the exact recording close`, async () => {
    const configuration = audioConfigurationDefaults(); configuration.recognition.source = 'provider';
    const audio = dictationWav(seconds);
    const uploads: string[] = [];
    const f = await fixture({ getAudioConfiguration: () => configuration, providerAudio: {
      probeOperation: readyRecognition,
      execute: async (_kind: string, _config: unknown, media: { audioBase64: string }) => {
        uploads.push(media.audioBase64);
        return { type: 'transcript', text: 'heard' };
      },
    } });
    const ui = await uiOwnerFixture(f.manager);
    try {
      ui.lease(true);
      const listening = ui.listen(), start = await envelope(f.helper, 1);
      const handle = 'provider-recording';
      f.helper.respond(start, started(handle)); await tick();
      await f.manager.finishUiAudioListen('7');
      const stop = await envelope(f.helper, 2);
      const origin = f.helper.captures.get(handle); assert.ok(origin);
      f.helper.respond(stop, { type: 'recording', audio_base64: audio, mime_type: 'audio/wav' },
        { closeReceipt: { disposition: 'closed', ...origin, handle } }, chunkBytes);
      assert.equal((await listening).result.type, 'transcript');
      assert.equal(uploads.length, 1);
      assert.ok(uploads[0] === audio, 'the original WAV reached the provider intact');
      const ack = await ackEnvelope(f.helper, 0);
      assert.deepEqual(ack.command.identity, origin.identity);
      assert.deepEqual(ack.command.closeContext, origin.context);
      assert.equal(f.helper.killCount, 0);
      ui.lease(false);
      assert.equal(ui.runtime.hasActiveAudio, false);
    } finally { await ui.close(); await f.close(); }
  });
}

test('provider UI stop during capture releases the owner after the child close is confirmed', async () => {
  const configuration = audioConfigurationDefaults(); configuration.recognition.source = 'provider';
  let providerCalls = 0;
  const f = await fixture({ getAudioConfiguration: () => configuration,
    providerAudio: { probeOperation: readyRecognition, execute: async () => { providerCalls++; return { type: 'transcript', text: 'late' }; } } });
  const ui = await uiOwnerFixture(f.manager);
  try {
    ui.lease(true);
    const listening = ui.listen(true), start = await envelope(f.helper, 1);
    f.helper.respond(start, started('cancelled-provider-child')); await tick();
    for (let n = 0; n < 4; n++) inputLevel(f.helper, 0.05);
    const cancelling = f.manager.cancelUiAudioOperations('7');
    const childClose = await envelope(f.helper, 2);
    answerClose(f.helper, childClose, { handle: 'cancelled-provider-child' });
    const endOwner = await envelope(f.helper, 3);
    f.helper.respond(endOwner, { type: 'owner_ended' });
    await cancelling;
    assert.equal((await listening).result.type, 'failed'); ui.lease(false);
    assert.equal(providerCalls, 0);
    assert.equal(ui.runtime.hasActiveAudio, false, 'the settled parent did not dispatch to the provider and its child closed');
  } finally { await ui.close(); await f.close(); }
});

test('provider UI cancellation keeps its owner when a dispatched provider task is unconfirmed', async () => {
  const configuration = audioConfigurationDefaults(); configuration.recognition.source = 'provider';
  let admitProvider!: () => void;
  const providerStarted = new Promise<void>(resolve => { admitProvider = resolve; });
  const f = await fixture({ getAudioConfiguration: () => configuration,
    providerAudio: { probeOperation: readyRecognition, execute: async (_kind: unknown, _configuration: unknown, _payload: unknown, _session: unknown, signal: AbortSignal) => {
      (_payload as { onDispatch: () => void }).onDispatch();
      admitProvider(); await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      return { type: 'failed', error: { kind: 'cancelled', message: 'provider cancelled' } };
    } } });
  const ui = await uiOwnerFixture(f.manager);
  try {
    ui.lease(true);
    const listening = ui.listen(), start = await envelope(f.helper, 1);
    f.helper.respond(start, started('dispatched-provider-child')); await tick();
    await f.manager.finishUiAudioListen('7');
    const stop = await envelope(f.helper, 2), origin = f.helper.captures.get('dispatched-provider-child'); assert.ok(origin);
    f.helper.respond(stop, { type: 'recording', audio_base64: 'AQI=', mime_type: 'audio/wav' },
      { closeReceipt: { disposition: 'closed', ...origin, handle: 'dispatched-provider-child' } });
    await providerStarted;
    await assert.rejects(f.manager.cancelUiAudioOperations('7'), /could not be ended/);
    assert.equal((await listening).result.type, 'failed'); ui.lease(false);
    assert.equal(ui.runtime.hasActiveAudio, true, 'provider cancellation without a completion receipt remains unconfirmed');
    assert.throws(() => ui.runtime.beginWorkspaceChange(), /active work/);
  } finally { await ui.close(); await f.close(); }
});

test('only interruptible realtime output is paired with its live capture handle', async () => {
  const f = await fixture();
  try {
    const capture = f.manager.startRealtimeCapture('s', 24_000);
    const start = await envelope(f.helper, 1);
    f.helper.respond(start, started('live-input'));
    await capture;
    const signal = new AbortController().signal;
    assert.equal((await f.manager.playRealtimeAudio('other', 'AAA=', 24_000, signal)).type, 'failed_without_resource');
    const playback = f.manager.playRealtimeAudio('s', 'AAA=', 24_000, signal);
    const play = await envelope(f.helper, 2);
    assert.equal(play.request.operation.type, 'play');
    assert.equal(play.duplexCaptureHandle, 'live-input');
    assert.deepEqual(play.request.owner, start.request.owner);
    f.helper.respond(play, { type: 'playback_completed', duration_ms: 20 });
    assert.equal((await playback).type, 'playback_completed');
    const stopping = f.manager.stopRealtimeCapture('s', 'live-input');
    const stop = await envelope(f.helper, 3);
    assert.equal((await f.manager.playRealtimeAudio('s', 'AAA=', 24_000, signal)).type, 'failed_without_resource');
    f.helper.respond(stop, stopped);
    await stopping;
    const regular = f.manager.playRealtimeAudio('s', 'AAA=', 24_000);
    const normalPlay = await envelope(f.helper, 4);
    assert.equal(normalPlay.duplexCaptureHandle, undefined);
    f.helper.respond(normalPlay, { type: 'playback_completed', duration_ms: 20 });
    assert.equal((await regular).type, 'playback_completed');
  } finally { await f.close(); }
});

test('controller and JSONL manager stop forwarding immediately and report helper failure', async () => {
  const f = await fixture();
  try {
    let receive: ((json: string) => void) | undefined;
    const inputs: any[] = []; const starts: any[] = []; const states: any[] = [];
    const runtime: RealtimeAudioRuntime = { sessionId: 's', realtimeAudioSupported: true,
      onRealtimeAudioEvent: (callback) => { receive = callback; return () => { receive = undefined; }; },
      startRealtimeAudio: (json) => starts.push(JSON.parse(json)), realtimeAudioInput: (json) => inputs.push(JSON.parse(json)), stopRealtimeAudio: () => undefined };
    const controller = new RealtimeAudioController({ audio: f.manager, currentRuntime: () => runtime, publish: (state) => states.push(state) });
    await controller.start(audioConfigurationDefaults());
    receive!(JSON.stringify({ type: 'session_ready', operationId: starts[0].operationId, inputFormat: { encoding: 'pcm16', channels: 1, sampleRateHz: 24_000 } }));
    const start = await envelope(f.helper, 1); assert.equal(start.streamPcm, true);
    f.helper.respond(start, started('capture-1')); await tick();
    const event = { type: 'capture_chunk', owner: { kind: 'session', id: 's' }, identity: start.request.identity, sequence: 0, pcmBase64: 'AAA=', sampleRateHz: 24_000 };
    f.helper.stdout.write(`${JSON.stringify({ type: 'event', event })}\n`); assert.equal(inputs.length, 1);
    const committing = controller.commit();
    f.helper.stdout.write(`${JSON.stringify({ type: 'event', event: { ...event, sequence: 1 } })}\n`);
    const stop = await envelope(f.helper, 2); assert.deepEqual(stop.request.operation, { type: 'stop_recording', handle: 'capture-1' });
    f.helper.respond(stop, { type: 'failed', error: { kind: 'native_failure', message: 'stop failed' } });
    await assert.rejects(committing, /stop failed/); assert.equal(inputs.length, 1);
    assert.equal(states.at(-1)?.phase, 'failed');
    await assert.rejects(controller.start(audioConfigurationDefaults()), /stop failed/);
    assert.equal((await f.manager.startMediaCapture(owner, 24_000)).type, 'failed');
    const recovery = f.helper.writes.slice(3);
    assert.equal(recovery.length, 2);
    assert.ok(recovery.every((item) => item.command?.type === 'cancel_operation'));
  } finally { await f.close(); }
});

test('stream stop accepts the Swift status result and an old handle cannot stop a later stream', async () => {
  const f = await fixture();
  try {
    const start1 = f.manager.startMediaCapture(owner, 24_000); const r1 = await envelope(f.helper, 1); f.helper.respond(r1, started('h1')); await start1;
    const stop1 = f.manager.stopMediaCapture(owner, 'h1'); const duplicate = f.manager.stopMediaCapture(owner, 'h1');
    const s1 = await envelope(f.helper, 2); f.helper.respond(s1, stopped); await Promise.all([stop1, duplicate]);
    const start2 = f.manager.startMediaCapture(owner, 24_000); const r2 = await envelope(f.helper, 3); f.helper.respond(r2, started('h2')); await start2;
    await assert.rejects(f.manager.stopMediaCapture(owner, 'h1'), /no longer current/);
    await assert.rejects(f.manager.stopMediaCapture(owner), /exact audio capture handle/);
    assert.equal(f.helper.writes.length, 4);
    const stop2 = f.manager.stopMediaCapture(owner, 'h2'); const s2 = await envelope(f.helper, 4); f.helper.respond(s2, stopped); await stop2;
  } finally { await f.close(); }
});

test('a helper replacement does not receive an old capture stop or permit restart', async () => {
  const f = await fixture();
  try {
    const starting = f.manager.startMediaCapture(owner, 24_000); const request = await envelope(f.helper, 1); f.helper.respond(request, started('h1')); await starting;
    f.helper.kill(); await assert.rejects(f.manager.stopMediaCapture(owner, 'h1'), /helper changed/);
    assert.equal((await f.manager.startMediaCapture(owner, 24_000)).type, 'failed'); assert.equal(f.helper.writes.length, 2);
  } finally { await f.close(); }
});

test('unexpected recording status does not complete stop or free the owner slot', async () => {
  const f = await fixture();
  try {
    const starting = f.manager.startMediaCapture(owner, 24_000); const request = await envelope(f.helper, 1); f.helper.respond(request, started('h1')); await starting;
    const stopping = f.manager.stopMediaCapture(owner, 'h1'); const stop = await envelope(f.helper, 2);
    f.helper.respond(stop, { type: 'status', status: { recording: true, playing: false } });
    await assert.rejects(stopping, /unconfirmed/);
    assert.equal((await f.manager.startMediaCapture(owner, 24_000)).type, 'failed');
  } finally { await f.close(); }
});

test('playback owner teardown reserves the local owner until its response', async () => {
  const f = await fixture();
  try {
    const stopping = f.manager.stopMediaCapture(owner); const duplicate = f.manager.stopMediaCapture(owner); const end = await envelope(f.helper, 1);
    assert.equal(end.request.operation.type, 'end_owner');
    assert.equal((await f.manager.startMediaCapture(owner, 24_000)).type, 'failed');
    f.helper.respond(end, { type: 'owner_ended' }); await Promise.all([stopping, duplicate]);
    const starting = f.manager.startMediaCapture(owner, 24_000); const request = await envelope(f.helper, 2); f.helper.respond(request, started('h1')); await starting;
    const stop = f.manager.stopMediaCapture(owner, 'h1'); const stopRequest = await envelope(f.helper, 3); f.helper.respond(stopRequest, stopped); await stop;
  } finally { await f.close(); }
});


test('controller stop during a delayed real-manager start cleans that handle before settling', async () => {
  const f = await fixture();
  try {
    let receive: ((json: string) => void) | undefined; const starts: any[] = []; const inputs: any[] = []; const states: any[] = [];
    const runtime: RealtimeAudioRuntime = { sessionId: 's', realtimeAudioSupported: true,
      onRealtimeAudioEvent: (callback) => { receive = callback; return () => { receive = undefined; }; },
      startRealtimeAudio: (json) => starts.push(JSON.parse(json)), realtimeAudioInput: (json) => inputs.push(JSON.parse(json)), stopRealtimeAudio: () => undefined };
    const controller = new RealtimeAudioController({ audio: f.manager, currentRuntime: () => runtime, publish: (state) => states.push(state) });
    await controller.start(audioConfigurationDefaults());
    receive!(JSON.stringify({ type: 'session_ready', operationId: starts[0].operationId, inputFormat: { encoding: 'pcm16', channels: 1, sampleRateHz: 24_000 } }));
    const start = await envelope(f.helper, 1); const stopping = controller.stop(); await tick();
    assert.equal(f.helper.writes.length, 2);
    f.helper.respond(start, started('late-handle'));
    const stop = await envelope(f.helper, 2); assert.equal(stop.request.operation.handle, 'late-handle');
    f.helper.respond(stop, stopped); await stopping;
    assert.deepEqual(inputs, []); assert.equal(states.at(-1)?.phase, 'paused');
    assert.equal(states.some((state) => state.phase === 'listening'), false);
  } finally { await f.close(); }
});

test('suspend while a helper stop is pending rejects it and keeps the capture fenced', async () => {
  const f = await fixture();
  try {
    const start = f.manager.startMediaCapture(owner, 24_000); const request = await envelope(f.helper, 1); f.helper.respond(request, started('h1')); await start;
    const stopping = f.manager.stopMediaCapture(owner, 'h1'); await envelope(f.helper, 2);
    const rejected = assert.rejects(stopping, /unconfirmed|helper changed/);
    const suspend = f.manager.suspend('test'); await rejected; await assert.rejects(suspend, /cleanup remains unconfirmed/);
    assert.equal((await f.manager.startMediaCapture(owner, 24_000)).type, 'failed');
  } finally { await f.close(); }
});

test('a timed-out controller remains fenced after a late real-manager stop result', async () => {
  const f = await fixture();
  try {
    let receive: ((json: string) => void) | undefined; const starts: any[] = []; const inputs: any[] = [];
    const runtime: RealtimeAudioRuntime = { sessionId: 's', realtimeAudioSupported: true,
      onRealtimeAudioEvent: (callback) => { receive = callback; return () => { receive = undefined; }; },
      startRealtimeAudio: (json) => starts.push(JSON.parse(json)), realtimeAudioInput: (json) => inputs.push(JSON.parse(json)), stopRealtimeAudio: () => undefined };
    const controller = new RealtimeAudioController({ audio: f.manager, currentRuntime: () => runtime, publish: () => undefined, inputCloseObserverMs: 15 });
    await controller.start(audioConfigurationDefaults());
    receive!(JSON.stringify({ type: 'session_ready', operationId: starts[0].operationId, inputFormat: { encoding: 'pcm16', channels: 1, sampleRateHz: 24_000 } }));
    const start = await envelope(f.helper, 1); f.helper.respond(start, started('h1')); await tick();
    // Attach the rejection observer before yielding to the helper. On a busy
    // machine the intentional 15 ms timeout may fire before the next tick.
    const committing = assert.rejects(controller.commit(), /remains unconfirmed/);
    const stop = await envelope(f.helper, 2);
    await committing;
    f.helper.respond(stop, stopped); await tick();
    await controller.start(audioConfigurationDefaults());
    assert.deepEqual(inputs, []); assert.equal(f.helper.writes.length, 3);
  } finally { await f.close(); }
});

test('held or rejected helper cancellation returns an explicit unconfirmed result and retains the owner', async () => {
  const f = await fixture();
  try {
    const identity = { id: '00000000-0000-4000-8000-000000000061', generation: 1, service_epoch: 9 };
    const request = { identity, owner, operation: { type: 'start_recording' as const, sample_rate_hz: 24_000, format: 'wav' }, max_payload_bytes: 8_000_000 };
    const original = f.manager.executeAudioRequest(request); const start = await envelope(f.helper, 1);
    const cancelling = f.manager.cancelAudioRequest(identity); const cancellation = await envelope(f.helper, 2);
    let settled = false; void original.then(() => { settled = true; }); await tick();
    assert.equal(settled, false, 'held cancellation is not sent as a terminal receipt');
    const next = await f.manager.executeAudioRequest({ ...request, identity: { ...identity, id: '00000000-0000-4000-8000-000000000062', generation: 2 } });
    assert.equal(next.type, 'failed_without_resource'); if (next.type === 'failed_without_resource') assert.match(next.error.message, /remains unconfirmed/);
    f.helper.stdout.write(`${JSON.stringify({ id: cancellation.id, type: 'response', result: { type: 'error', error: { code: 'native-error', message: 'refused' }, snapshot: snapshot() } })}\n`);
    await assert.rejects(cancelling, /cleanup remains unconfirmed/);
    assert.deepEqual(await original, { type: 'failed', error: { kind: 'unavailable', message: 'native audio cancellation was requested; cleanup remains unconfirmed' } });
    const retry = f.manager.cancelAudioRequest(identity); const retryCommand = await envelope(f.helper, 3);
    f.helper.stdout.write(`${JSON.stringify({ id: retryCommand.id, type: 'response', result: { type: 'close_receipt', snapshot: snapshot(), closeReceipt: { disposition: 'unknown', context: retryCommand.command.closeContext, identity: retryCommand.command.identity, owner: retryCommand.command.owner } } })}\n`);
    await assert.rejects(retry, /remains unconfirmed/);
    f.helper.respond(start, started('late')); await tick();
    assert.equal(f.helper.writes.length, 4);
  } finally { await f.close(); }
});

test('helper-originated cancelled response cannot be mistaken for a cleanup receipt', async () => {
  const f = await fixture();
  try {
    const identity = { id: '00000000-0000-4000-8000-000000000071', generation: 1, service_epoch: 9 };
    const request = { identity, owner, operation: { type: 'start_recording' as const, sample_rate_hz: 24_000, format: 'wav' }, max_payload_bytes: 8_000_000 };
    const original = f.manager.executeAudioRequest(request); const start = await envelope(f.helper, 1);
    f.helper.respond(start, { type: 'failed', error: { kind: 'cancelled', message: 'native task cancelled' } });
    const result = await original;
    assert.equal(result.type, 'failed'); if (result.type === 'failed') { assert.equal(result.error.kind, 'unavailable'); assert.match(result.error.message, /unconfirmed/); }
    const next = await f.manager.executeAudioRequest({ ...request, identity: { ...identity, id: '00000000-0000-4000-8000-000000000072', generation: 2 } });
    assert.equal(next.type, 'failed_without_resource'); if (next.type === 'failed_without_resource') assert.match(next.error.message, /unconfirmed/);
  } finally { await f.close(); }
});

test('a request waiting for admission rechecks a same-owner cancellation before helper dispatch', async () => {
  const f = await fixture();
  try {
    const identity = { id: '00000000-0000-4000-8000-000000000081', generation: 1, service_epoch: 9 };
    const request = { identity, owner, operation: { type: 'start_recording' as const, sample_rate_hz: 24_000, format: 'wav' }, max_payload_bytes: 8_000_000 };
    const old = f.manager.executeAudioRequest(request); await envelope(f.helper, 1);
    const next = f.manager.executeAudioRequest({ ...request, identity: { ...identity, id: '00000000-0000-4000-8000-000000000082', generation: 2 } });
    const cancel = f.manager.cancelAudioRequest(identity); const command = await envelope(f.helper, 2);
    const result = await next; assert.equal(result.type, 'failed_without_resource'); if (result.type === 'failed_without_resource') assert.match(result.error.message, /remains unconfirmed/);
    f.helper.stdout.write(`${JSON.stringify({ id: command.id, type: 'response', result: { type: 'close_receipt', snapshot: snapshot(), closeReceipt: { disposition: 'unknown', context: command.command.closeContext, identity: command.command.identity, owner: command.command.owner } } })}\n`);
    await assert.rejects(cancel, /remains unconfirmed/); assert.equal((await old).type, 'failed');
    assert.equal(f.helper.writes.length, 3);
  } finally { await f.close(); }
});


test('a late failed owner teardown does not kill a replacement helper', async () => {
  const f = await fixture(); const replacement = new Helper();
  try {
    const stopping = f.manager.stopMediaCapture(owner); await envelope(f.helper, 1);
    const rejected = assert.rejects(stopping, /could not be ended/);
    f.helper.kill();
    // Emulate a replacement between the old helper's exit and the waiting
    // teardown continuation. The teardown must remain bound to its producer.
    (f.manager as any).helper = replacement;
    await rejected; assert.equal(replacement.killCount, 0);
  } finally { await f.close(); replacement.stdin.end(); replacement.stdout.end(); replacement.stderr.end(); }
});


test('not-admitted requires a matching joined-task control receipt', async () => {
  const f = await fixture();
  try {
    const start = f.manager.startMediaCapture(owner, 24_000); const request = await envelope(f.helper, 1);
    f.helper.respond(request, { type: 'failed', error: { kind: 'permission_denied', message: 'denied' } });
    const initial = await start; assert.equal(initial.type, 'failed'); assert.equal(initial.captureAdmission, 'unknown');
    const cancel = await envelope(f.helper, 2);
    const wrong = { disposition: 'not_admitted', context: { ...cancel.command.closeContext, flight_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' }, identity: cancel.command.identity, owner: cancel.command.owner };
    f.helper.stdout.write(`${JSON.stringify({ id: cancel.id, type: 'response', result: { type: 'close_receipt', snapshot: snapshot(), closeReceipt: wrong } })}\n`);
    await tick(); assert.equal((await f.manager.startMediaCapture(owner, 24_000)).type, 'failed');
    const retry = f.manager.cancelAudioRequest(request.request.identity); const control = await envelope(f.helper, 3);
    const exact = { ...wrong, context: control.command.closeContext };
    f.helper.stdout.write(`${JSON.stringify({ id: control.id, type: 'response', result: { type: 'close_receipt', snapshot: snapshot(), closeReceipt: exact } })}\n`);
    await retry; await initial.captureClosed;
    const next = f.manager.startMediaCapture(owner, 24_000); const nextRequest = await envelope(f.helper, 4);
    f.helper.respond(nextRequest, started('after-proof')); assert.equal((await next).type, 'recording_started');
    const stop = f.manager.stopMediaCapture(owner, 'after-proof'); const stopRequest = await envelope(f.helper, 5); f.helper.respond(stopRequest, stopped); await stop;
  } finally { await f.close(); }
});

test('a status without the exact close receipt cannot free the recording', async () => {
  const f = await fixture();
  try {
    const start = f.manager.startMediaCapture(owner, 24_000); const request = await envelope(f.helper, 1); f.helper.respond(request, started('h1')); await start;
    const stop = f.manager.stopMediaCapture(owner, 'h1'); const control = await envelope(f.helper, 2);
    f.helper.respond(control, stopped, { closeReceipt: undefined });
    await assert.rejects(stop, /remains unconfirmed/);
    assert.equal((await f.manager.startMediaCapture(owner, 24_000)).type, 'failed');
  } finally { await f.close(); }
});


test('suspension never projects an attached media-open owner to a logical audio owner', async () => {
  const f = await fixture();
  const timer = setTimeout(() => undefined, 10_000);
  try {
    const pending = (f.manager as any).pending as Map<string, unknown>;
    pending.set('attached-open', { kind: 'media', timer, resolve: () => undefined, reject: () => undefined,
      request: { request_id: 'open', request: { type: 'open', request: { owner: { type: 'attached', attachment_host_id: 'host', attachment_generation: 1, logical_kind: 'session', logical_owner_id: 's' } } } } });
    await assert.rejects(f.manager.suspend('attached-owner'), /cleanup remains unconfirmed/);
    assert.equal(f.helper.killCount, 1);
    assert.equal(f.helper.writes.some((value) => value.request?.operation?.type === 'end_owner'), false);
  } finally { clearTimeout(timer); await f.close(); }
});

test('verified cancellation retires the exact capture flight and allows a new recording', async () => {
  const f = await fixture();
  try {
    const start = f.manager.startMediaCapture(owner, 24_000); const request = await envelope(f.helper, 1);
    f.helper.respond(request, started('h1')); await start;
    const cancel = f.manager.cancelAudioRequest(request.request.identity); const command = await envelope(f.helper, 2);
    const receipt = { disposition: 'closed', context: command.command.closeContext, identity: command.command.identity, owner: command.command.owner, handle: 'h1' };
    f.helper.stdout.write(`${JSON.stringify({ id: command.id, type: 'response', result: { type: 'close_receipt', snapshot: snapshot(), closeReceipt: receipt } })}\n`);
    await cancel;
    const ack = await ackEnvelope(f.helper, 0); assert.equal(ack.command.type, 'ack_close_receipt');
    const next = f.manager.startMediaCapture(owner, 24_000); const nextRequest = await envelope(f.helper, 3);
    f.helper.respond(nextRequest, started('h2')); assert.equal((await next).type, 'recording_started');
    await f.manager.cancelAudioRequest(request.request.identity);
    assert.equal(f.helper.writes.length, 4, 'old completed flight does not target the new capture');
    const stop = f.manager.stopMediaCapture(owner, 'h2'); const stopRequest = await envelope(f.helper, 4); f.helper.respond(stopRequest, stopped); await stop;
  } finally { await f.close(); }
});

test('a mismatched cancellation flight cannot release the owner and a retry uses the original flight', async () => {
  const f = await fixture();
  try {
    const start = f.manager.startMediaCapture(owner, 24_000); const request = await envelope(f.helper, 1); f.helper.respond(request, started('h1')); await start;
    const cancel = f.manager.cancelAudioRequest(request.request.identity); const command = await envelope(f.helper, 2);
    const wrong = { disposition: 'closed', context: { ...command.command.closeContext, flight_id: 'fefefefe-fefe-4efe-8efe-fefefefefefe' }, identity: command.command.identity, owner: command.command.owner, handle: 'h1' };
    f.helper.stdout.write(`${JSON.stringify({ id: command.id, type: 'response', result: { type: 'close_receipt', snapshot: snapshot(), closeReceipt: wrong } })}\n`);
    await assert.rejects(cancel, /remains unconfirmed/);
    assert.equal((await f.manager.startMediaCapture(owner, 24_000)).type, 'failed');
    const retry = f.manager.cancelAudioRequest(request.request.identity); const next = await envelope(f.helper, 3);
    assert.deepEqual(next.command.closeContext, command.command.closeContext);
    const valid = { ...wrong, context: command.command.closeContext };
    f.helper.stdout.write(`${JSON.stringify({ id: next.id, type: 'response', result: { type: 'close_receipt', snapshot: snapshot(), closeReceipt: valid } })}\n`);
    await retry;
    const ack = await ackEnvelope(f.helper, 0); assert.equal(ack.command.type, 'ack_close_receipt');
  } finally { await f.close(); }
});


test('a lost close acknowledgement is retried without creating another close flight', async () => {
  const f = await fixture();
  try {
    f.helper.autoAck = false;
    const start = f.manager.startMediaCapture(owner, 24_000); const request = await envelope(f.helper, 1); f.helper.respond(request, started('h1')); await start;
    const cancel = f.manager.cancelAudioRequest(request.request.identity); const command = await envelope(f.helper, 2);
    const receipt = { disposition: 'closed', context: command.command.closeContext, identity: command.command.identity, owner: command.command.owner, handle: 'h1' };
    f.helper.stdout.write(`${JSON.stringify({ id: command.id, type: 'response', result: { type: 'close_receipt', snapshot: snapshot(), closeReceipt: receipt } })}\n`); await cancel;
    const ack = await ackEnvelope(f.helper, 0);
    f.helper.stdout.write(`${JSON.stringify({ id: ack.id, type: 'response', result: { type: 'error', snapshot: snapshot(), error: { code: 'native-error', message: 'lost' } } })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const retry = await ackEnvelope(f.helper, 1); assert.equal(retry.command.type, 'ack_close_receipt');
    assert.deepEqual(retry.command.closeContext, ack.command.closeContext);
    f.helper.stdout.write(`${JSON.stringify({ id: retry.id, type: 'response', result: { type: 'close_ack', snapshot: snapshot() } })}\n`);
    await tick(); assert.equal((f.manager as any).pendingCloseAcks.size, 0);
    assert.equal(f.helper.writes.filter((item) => item.command?.type === 'cancel_operation').length, 1);
  } finally { await f.close(); }
});

test('a cancelled pending capture waits for its joined not-admitted receipt', async () => {
  const f = await fixture();
  try {
    const start = f.manager.startMediaCapture(owner, 24_000); const request = await envelope(f.helper, 1);
    const cancel = f.manager.cancelAudioRequest(request.request.identity); const command = await envelope(f.helper, 2);
    f.helper.respond(request, { type: 'failed', error: { kind: 'cancelled', message: 'before native capture' } });
    await tick();
    const receipt = { disposition: 'not_admitted', context: command.command.closeContext, identity: command.command.identity, owner: command.command.owner };
    f.helper.stdout.write(`${JSON.stringify({ id: command.id, type: 'response', result: { type: 'close_receipt', snapshot: snapshot(), closeReceipt: receipt } })}\n`);
    await cancel; const startedResult = await start;
    assert.equal(startedResult.type, 'failed_without_resource'); assert.equal(startedResult.captureAdmission, 'never_admitted');
    const next = f.manager.startMediaCapture(owner, 24_000); const nextRequest = await envelope(f.helper, 3); f.helper.respond(nextRequest, started('h2')); await next;
    const stop = f.manager.stopMediaCapture(owner, 'h2'); const stopRequest = await envelope(f.helper, 4); f.helper.respond(stopRequest, stopped); await stop;
  } finally { await f.close(); }
});

test('a failed admitted capture can recover after the original helper supplies a matching close receipt', async () => {
  const f = await fixture();
  try {
    const start = f.manager.startMediaCapture(owner, 24_000); const request = await envelope(f.helper, 1);
    f.helper.respond(request, { type: 'failed', error: { kind: 'native_failure', message: 'capture failed after start' } });
    const result = await start; assert.equal(result.captureAdmission, 'unknown');
    const cancel = await envelope(f.helper, 2);
    const receipt = { disposition: 'closed', context: cancel.command.closeContext, identity: cancel.command.identity, owner: cancel.command.owner, handle: 'closed-handle' };
    f.helper.stdout.write(`${JSON.stringify({ id: cancel.id, type: 'response', result: { type: 'close_receipt', snapshot: snapshot(), closeReceipt: receipt } })}\n`);
    await result.captureClosed;
    const next = f.manager.startMediaCapture(owner, 24_000); const nextRequest = await envelope(f.helper, 3);
    f.helper.respond(nextRequest, started('new-handle')); assert.equal((await next).type, 'recording_started');
    const stop = f.manager.stopMediaCapture(owner, 'new-handle'); const stopRequest = await envelope(f.helper, 4); f.helper.respond(stopRequest, stopped); await stop;
  } finally { await f.close(); }
});

test('failed stop retains both flights until exact stop and original capture receipts arrive', async () => {
  const f = await fixture();
  try {
    const starting = f.manager.startMediaCapture(owner, 24_000); const start = await envelope(f.helper, 1); f.helper.respond(start, started('h1')); await starting;
    const stopping = f.manager.stopMediaCapture(owner, 'h1'); const stop = await envelope(f.helper, 2);
    f.helper.respond(stop, { type: 'failed', error: { kind: 'native_failure', message: 'interrupted' } });
    await assert.rejects(stopping, /interrupted/);
    const a = await envelope(f.helper, 3), b = await envelope(f.helper, 4);
    assert.equal(a.command.type, 'cancel_operation'); assert.equal(b.command.type, 'cancel_operation');
    for (const cmd of [a, b]) {
      const receipt = { disposition: 'closed', context: cmd.command.closeContext, identity: cmd.command.identity, owner: cmd.command.owner, handle: 'h1' };
      f.helper.stdout.write(`${JSON.stringify({ id: cmd.id, type: 'response', result: { type: 'close_receipt', snapshot: snapshot(), closeReceipt: receipt } })}\n`);
    }
    await tick(); await tick();
    const next = f.manager.startMediaCapture(owner, 24_000); const nextRequest = await envelope(f.helper, 5);
    f.helper.respond(nextRequest, started('h2')); assert.equal((await next).type, 'recording_started');
    const finalStop = f.manager.stopMediaCapture(owner, 'h2'); const finalRequest = await envelope(f.helper, 6); f.helper.respond(finalRequest, stopped); await finalStop;
  } finally { await f.close(); }
});


test('matching native close receipt releases the original cancelled request only after confirmation', async () => {
  const f = await fixture();
  try {
    const identity = { id: '00000000-0000-4000-8000-000000000091', generation: 1, service_epoch: 9 };
    const request = { identity, owner, operation: { type: 'start_recording' as const, sample_rate_hz: 24_000, format: 'wav' }, max_payload_bytes: 8_000_000 };
    const original = f.manager.executeAudioRequest(request); const start = await envelope(f.helper, 1);
    const cancelling = f.manager.cancelAudioRequest(identity); const cancel = await envelope(f.helper, 2);
    let settled = false; void original.then(() => { settled = true; });
    f.helper.respond(start, { type: 'failed', error: { kind: 'cancelled', message: 'cancelled' } }); await tick();
    assert.equal(settled, false, 'original helper completion cannot overtake the close receipt');
    const receipt = { disposition: 'closed', context: cancel.command.closeContext, identity, owner };
    f.helper.stdout.write(`${JSON.stringify({ id: cancel.id, type: 'response', result: { type: 'close_receipt', snapshot: snapshot(), closeReceipt: receipt } })}\n`);
    await cancelling; assert.deepEqual(await original, { type: 'failed_without_resource', error: { kind: 'cancelled', message: 'the audio operation was cancelled' } });
  } finally { await f.close(); }
});

test('duplicate identity or an unverified helper result cannot claim no resource', async () => {
  const f = await fixture();
  try {
    const identity = { id: '00000000-0000-4000-8000-000000000092', generation: 1, service_epoch: 9 };
    const request = { identity, owner, operation: { type: 'start_recording' as const, sample_rate_hz: 24_000, format: 'wav' }, max_payload_bytes: 8_000_000 };
    const first = f.manager.executeAudioRequest(request); const start = await envelope(f.helper, 1);
    assert.equal((await f.manager.executeAudioRequest({ ...request, timeout_budget_ms: 0 })).type, 'failed');
    assert.equal(f.manager.rejectAudioRequestBeforeDispatch(identity), false);
    f.helper.respond(start, { type: 'failed_without_resource', error: { kind: 'native_failure', message: 'unverified' } });
    assert.equal((await first).type, 'failed');
    const fresh = { ...identity, id: '00000000-0000-4000-8000-000000000093' };
    assert.equal(f.manager.rejectAudioRequestBeforeDispatch(fresh), true);
    assert.equal(f.manager.rejectAudioRequestBeforeDispatch(fresh), false);
    assert.equal((await f.manager.executeAudioRequest({ ...request, identity: fresh })).type, 'failed');
  } finally { await f.close(); }
});


test('owner teardown awaits an exact capture receipt before sending the broad end-owner request', async () => {
  const f = await fixture();
  try {
    const start = f.manager.startMediaCapture(owner, 24_000); const request = await envelope(f.helper, 1);
    f.helper.respond(request, started('owner-capture')); await start;
    const ending = f.manager.endAudioOwner(owner); const cancel = await envelope(f.helper, 2);
    assert.equal(cancel.command.type, 'cancel_operation');
    assert.equal(f.helper.writes.some((item) => item.request?.operation?.type === 'end_owner'), false);
    const receipt = { disposition: 'closed', context: cancel.command.closeContext, identity: cancel.command.identity, owner: cancel.command.owner, handle: 'owner-capture' };
    f.helper.stdout.write(`${JSON.stringify({ id: cancel.id, type: 'response', result: { type: 'close_receipt', snapshot: snapshot(), closeReceipt: receipt } })}\n`);
    const end = await envelope(f.helper, 3); assert.equal(end.request.operation.type, 'end_owner');
    const nextIdentity = { id: '00000000-0000-4000-8000-000000000100', generation: 1, service_epoch: 9 };
    const whileClosing = await f.manager.executeAudioRequest({ identity: nextIdentity, owner, max_payload_bytes: 8_000_000,
      operation: { type: 'start_recording', sample_rate_hz: 24_000, format: 'wav' } });
    assert.equal(whileClosing.type, 'failed_without_resource');
    assert.equal(f.helper.writes.length, 4, 'a new session cannot be admitted before end-owner finishes');
    f.helper.respond(end, { type: 'owner_ended' }); await ending;
    const next = f.manager.startMediaCapture(owner, 24_000); const nextRequest = await envelope(f.helper, 4);
    f.helper.respond(nextRequest, started('next')); assert.equal((await next).type, 'recording_started');
    const stop = f.manager.stopMediaCapture(owner, 'next'); const last = await envelope(f.helper, 5); f.helper.respond(last, stopped); await stop;
  } finally { await f.close(); }
});

test('owner teardown with an unknown capture receipt fails without sending end-owner', async () => {
  const f = await fixture();
  try {
    const start = f.manager.startMediaCapture(owner, 24_000); const request = await envelope(f.helper, 1);
    f.helper.respond(request, started('owner-capture')); await start;
    const ending = f.manager.endAudioOwner(owner); const cancel = await envelope(f.helper, 2);
    f.helper.stdout.write(`${JSON.stringify({ id: cancel.id, type: 'response', result: { type: 'close_receipt', snapshot: snapshot(), closeReceipt: { disposition: 'unknown', context: cancel.command.closeContext, identity: cancel.command.identity, owner: cancel.command.owner } } })}\n`);
    await assert.rejects(ending, /could not be ended/);
    assert.equal(f.helper.writes.some((item) => item.request?.operation?.type === 'end_owner'), false);
    assert.equal((await f.manager.startMediaCapture(owner, 24_000)).type, 'failed');
  } finally { await f.close(); }
});


test('Bridge sends a late typed cleanup frame for a started capture only after the exact helper receipt', async () => {
  const f = await fixture(); const commands: any[] = [];
  const runtime = new SessionRuntime({ launchConfig: { workspace: '/workspace', sessionId: 's', trusted: true },
    sessionId: 's', projectPath: '/workspace', audioService: f.manager } as any);
  const client = new EventEmitter() as any; client.sendCommand = (command: unknown) => commands.push(command); client.close = () => undefined;
  (runtime as any).client = client; (runtime as any).generation = 4; (runtime as any).wireClient(client, 4);
  try {
    const identity = { id: '00000000-0000-4000-8000-000000000094', generation: 1, service_epoch: 9 };
    const request = { identity, owner, operation: { type: 'start_recording', sample_rate_hz: 24_000, format: 'wav' }, max_payload_bytes: 8_000_000 };
    client.emit('event', { type: 'audio_request', request }); const start = await envelope(f.helper, 1);
    f.helper.respond(start, started('bridge-capture')); await tick();
    assert.equal(commands.length, 1); assert.equal(commands[0].result.type, 'recording_started');
    client.emit('event', { type: 'audio_cancel', identity }); const cancel = await envelope(f.helper, 2);
    await tick(); assert.equal(commands.length, 1);
    const receipt = { disposition: 'closed', context: cancel.command.closeContext, identity, owner, handle: 'bridge-capture' };
    f.helper.stdout.write(`${JSON.stringify({ id: cancel.id, type: 'response', result: { type: 'close_receipt', snapshot: snapshot(), closeReceipt: receipt } })}\n`);
    for (let n = 0; n < 10 && commands.length < 2; n++) await tick();
    assert.equal(commands.length, 2); assert.deepEqual(commands[1].identity, identity);
    assert.equal(commands[1].result.type, 'failed_without_resource');
    assert.equal(f.helper.writes.some((item) => item.request?.operation?.type === 'end_owner'), false);
  } finally { (runtime as any).audioOwnersByGeneration.clear(); (runtime as any).audioUnconfirmedByGeneration.clear(); await runtime.dispose(); await f.close(); }
});

test('Bridge emits one typed result for a pending cancelled request and no false proof on rejection', async () => {
  for (const accepted of [true, false]) {
    const f = await fixture(); const commands: any[] = [];
    const runtime = new SessionRuntime({ launchConfig: { workspace: '/workspace', sessionId: 's', trusted: true },
      sessionId: 's', projectPath: '/workspace', audioService: f.manager } as any);
    const client = new EventEmitter() as any; client.sendCommand = (command: unknown) => commands.push(command); client.close = () => undefined;
    (runtime as any).client = client; (runtime as any).generation = 5; (runtime as any).wireClient(client, 5);
    try {
      const identity = { id: accepted ? '00000000-0000-4000-8000-000000000095' : '00000000-0000-4000-8000-000000000096', generation: 1, service_epoch: 9 };
      const request = { identity, owner, operation: { type: 'start_recording', sample_rate_hz: 24_000, format: 'wav' }, max_payload_bytes: 8_000_000 };
      client.emit('event', { type: 'audio_request', request }); const start = await envelope(f.helper, 1);
      client.emit('event', { type: 'audio_cancel', identity }); const cancel = await envelope(f.helper, 2);
      f.helper.respond(start, { type: 'failed', error: { kind: 'cancelled', message: 'cancelled' } }); await tick();
      assert.equal(commands.length, 0);
      const receipt = { disposition: accepted ? 'closed' : 'unknown', context: cancel.command.closeContext, identity, owner };
      f.helper.stdout.write(`${JSON.stringify({ id: cancel.id, type: 'response', result: { type: 'close_receipt', snapshot: snapshot(), closeReceipt: receipt } })}\n`);
      for (let n = 0; n < 10 && commands.length < 1; n++) await tick();
      assert.equal(commands.length, 1); assert.equal(commands[0].result.type, accepted ? 'failed_without_resource' : 'failed');
      await tick(); assert.equal(commands.length, 1);
    } finally { (runtime as any).audioOwnersByGeneration.clear(); (runtime as any).audioUnconfirmedByGeneration.clear(); await runtime.dispose(); await f.close(); }
  }
});


test('Bridge normal stop emits exact origin cleanup proof before accepting its stop result', async () => {
  const f = await fixture(); const commands: any[] = [];
  const runtime = new SessionRuntime({ launchConfig: { workspace: '/workspace', sessionId: 's', trusted: true },
    sessionId: 's', projectPath: '/workspace', audioService: f.manager } as any);
  const client = new EventEmitter() as any; client.sendCommand = (command: unknown) => commands.push(command); client.close = () => undefined;
  (runtime as any).client = client; (runtime as any).generation = 6; (runtime as any).wireClient(client, 6);
  try {
    const startIdentity = { id: '00000000-0000-4000-8000-000000000097', generation: 1, service_epoch: 9 };
    const stopIdentity = { id: '00000000-0000-4000-8000-000000000098', generation: 2, service_epoch: 9 };
    client.emit('event', { type: 'audio_request', request: { identity: startIdentity, owner, max_payload_bytes: 8_000_000,
      operation: { type: 'start_recording', sample_rate_hz: 24_000, format: 'wav' } } });
    const start = await envelope(f.helper, 1); f.helper.respond(start, started('normal-stop')); await tick();
    client.emit('event', { type: 'audio_request', request: { identity: stopIdentity, owner, max_payload_bytes: 8_000_000,
      operation: { type: 'stop_recording', handle: 'normal-stop' } } });
    const stop = await envelope(f.helper, 2); await tick(); assert.equal(commands.length, 1);
    f.helper.respond(stop, stopped);
    for (let n = 0; n < 10 && commands.length < 3; n++) await tick();
    assert.equal(commands.length, 3);
    assert.deepEqual(commands[1].identity, startIdentity); assert.equal(commands[1].result.type, 'failed_without_resource');
    assert.deepEqual(commands[2].identity, stopIdentity); assert.equal(commands[2].result.type, 'status');
  } finally { (runtime as any).audioOwnersByGeneration.clear(); (runtime as any).audioUnconfirmedByGeneration.clear(); await runtime.dispose(); await f.close(); }
});

test('Bridge sends a late cleanup frame after an admitted timeout only on a matching receipt', async () => {
  const f = await fixture(); const commands: any[] = [];
  const runtime = new SessionRuntime({ launchConfig: { workspace: '/workspace', sessionId: 's', trusted: true },
    sessionId: 's', projectPath: '/workspace', audioService: f.manager } as any);
  const client = new EventEmitter() as any; client.sendCommand = (command: unknown) => commands.push(command); client.close = () => undefined;
  (runtime as any).client = client; (runtime as any).generation = 7; (runtime as any).wireClient(client, 7);
  try {
    const identity = { id: '00000000-0000-4000-8000-000000000099', generation: 1, service_epoch: 9 };
    client.emit('event', { type: 'audio_request', request: { identity, owner, timeout_budget_ms: 20, max_payload_bytes: 8_000_000,
      operation: { type: 'start_recording', sample_rate_hz: 24_000, format: 'wav' } } });
    await envelope(f.helper, 1); await new Promise((resolve) => setTimeout(resolve, 30)); const cancel = await envelope(f.helper, 2);
    for (let n = 0; n < 30 && commands.length < 1; n++) await new Promise((resolve) => setTimeout(resolve, 2));
    assert.equal(commands.length, 1); assert.equal(commands[0].result.type, 'failed');
    const receipt = { disposition: 'closed', context: cancel.command.closeContext, identity, owner };
    f.helper.stdout.write(`${JSON.stringify({ id: cancel.id, type: 'response', result: { type: 'close_receipt', snapshot: snapshot(), closeReceipt: receipt } })}\n`);
    for (let n = 0; n < 10 && commands.length < 2; n++) await tick();
    assert.equal(commands.length, 2); assert.deepEqual(commands[1].identity, identity); assert.equal(commands[1].result.type, 'failed_without_resource');
  } finally { (runtime as any).audioOwnersByGeneration.clear(); (runtime as any).audioUnconfirmedByGeneration.clear(); await runtime.dispose(); await f.close(); }
});

test('a verified old-helper origin closure cannot be reported to a replacement Bridge generation', async () => {
  const f = await fixture(); const oldCommands: any[] = []; const newCommands: any[] = [];
  const runtime = new SessionRuntime({ launchConfig: { workspace: '/workspace', sessionId: 's', trusted: true },
    sessionId: 's', projectPath: '/workspace', audioService: f.manager } as any);
  const oldClient = new EventEmitter() as any; oldClient.sendCommand = (command: unknown) => oldCommands.push(command); oldClient.close = () => undefined;
  const newClient = new EventEmitter() as any; newClient.sendCommand = (command: unknown) => newCommands.push(command); newClient.close = () => undefined;
  (runtime as any).client = oldClient; (runtime as any).generation = 8; (runtime as any).wireClient(oldClient, 8);
  try {
    const identity = { id: '00000000-0000-4000-8000-000000000101', generation: 1, service_epoch: 9 };
    oldClient.emit('event', { type: 'audio_request', request: { identity, owner, max_payload_bytes: 8_000_000,
      operation: { type: 'start_recording', sample_rate_hz: 24_000, format: 'wav' } } });
    const start = await envelope(f.helper, 1); f.helper.respond(start, started('old-generation')); await tick();
    oldClient.emit('event', { type: 'audio_cancel', identity }); const cancel = await envelope(f.helper, 2);
    (runtime as any).client = newClient; (runtime as any).generation = 9;
    const receipt = { disposition: 'closed', context: cancel.command.closeContext, identity, owner, handle: 'old-generation' };
    f.helper.stdout.write(`${JSON.stringify({ id: cancel.id, type: 'response', result: { type: 'close_receipt', snapshot: snapshot(), closeReceipt: receipt } })}\n`);
    await tick(); await tick();
    assert.equal(oldCommands.length, 1); assert.equal(newCommands.length, 0);
  } finally {
    (runtime as any).audioOwnersByGeneration.clear(); (runtime as any).audioStartsByGeneration.clear();
    (runtime as any).audioUnconfirmedByGeneration.clear(); await runtime.dispose(); await f.close();
  }
});

test('Bridge rejects a stop status whose origin receipt has the wrong resource incarnation', async () => {
  const f = await fixture(); const commands: any[] = [];
  const runtime = new SessionRuntime({ launchConfig: { workspace: '/workspace', sessionId: 's', trusted: true },
    sessionId: 's', projectPath: '/workspace', audioService: f.manager } as any);
  const client = new EventEmitter() as any; client.sendCommand = (command: unknown) => commands.push(command); client.close = () => undefined;
  (runtime as any).client = client; (runtime as any).generation = 10; (runtime as any).wireClient(client, 10);
  try {
    const startIdentity = { id: '00000000-0000-4000-8000-000000000102', generation: 1, service_epoch: 9 };
    const stopIdentity = { id: '00000000-0000-4000-8000-000000000103', generation: 2, service_epoch: 9 };
    client.emit('event', { type: 'audio_request', request: { identity: startIdentity, owner, max_payload_bytes: 8_000_000,
      operation: { type: 'start_recording', sample_rate_hz: 24_000, format: 'wav' } } });
    const start = await envelope(f.helper, 1); f.helper.respond(start, started('live')); await tick();
    client.emit('event', { type: 'audio_request', request: { identity: stopIdentity, owner, max_payload_bytes: 8_000_000,
      operation: { type: 'stop_recording', handle: 'live' } } });
    const stop = await envelope(f.helper, 2);
    const wrong = { disposition: 'closed', context: { ...start.closeContext, resource_incarnation: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }, identity: startIdentity, owner, handle: 'live' };
    f.helper.respond(stop, stopped, { closeReceipt: wrong });
    for (let n = 0; n < 10 && commands.length < 2; n++) await tick();
    assert.equal(commands.length, 2); assert.deepEqual(commands[1].identity, stopIdentity);
    assert.equal(commands[1].result.type, 'failed');
    assert.equal(commands.some((item) => item.identity?.id === startIdentity.id && item.result?.type === 'failed_without_resource'), false);
  } finally {
    (runtime as any).audioOwnersByGeneration.clear(); (runtime as any).audioStartsByGeneration.clear();
    (runtime as any).audioUnconfirmedByGeneration.clear(); await runtime.dispose(); await f.close();
  }
});

test('a failed Bridge stop independently reconciles its stop flight and exact capture origin', async () => {
  const f = await fixture(); const commands: any[] = [];
  const runtime = new SessionRuntime({ launchConfig: { workspace: '/workspace', sessionId: 's', trusted: true },
    sessionId: 's', projectPath: '/workspace', audioService: f.manager } as any);
  const client = new EventEmitter() as any; client.sendCommand = (command: unknown) => commands.push(command); client.close = () => undefined;
  (runtime as any).client = client; (runtime as any).generation = 11; (runtime as any).wireClient(client, 11);
  try {
    const startIdentity = { id: '00000000-0000-4000-8000-000000000104', generation: 1, service_epoch: 9 };
    const stopIdentity = { id: '00000000-0000-4000-8000-000000000105', generation: 2, service_epoch: 9 };
    client.emit('event', { type: 'audio_request', request: { identity: startIdentity, owner, max_payload_bytes: 8_000_000,
      operation: { type: 'start_recording', sample_rate_hz: 24_000, format: 'wav' } } });
    const start = await envelope(f.helper, 1); f.helper.respond(start, started('recover-origin')); await tick();
    client.emit('event', { type: 'audio_request', request: { identity: stopIdentity, owner, max_payload_bytes: 8_000_000,
      operation: { type: 'stop_recording', handle: 'recover-origin' } } });
    const stop = await envelope(f.helper, 2);
    f.helper.respond(stop, { type: 'failed', error: { kind: 'native_failure', message: 'interrupted' } });
    const a = await envelope(f.helper, 3), b = await envelope(f.helper, 4);
    const stopCancel = [a, b].find((item) => item.command.identity.id === stopIdentity.id)!;
    const originCancel = [a, b].find((item) => item.command.identity.id === startIdentity.id)!;
    assert.ok(stopCancel && originCancel); await tick();
    assert.equal(commands.length, 2); assert.equal(commands[1].result.type, 'failed');
    const stopReceipt = { disposition: 'closed', context: stopCancel.command.closeContext, identity: stopIdentity, owner, handle: 'recover-origin' };
    f.helper.stdout.write(`${JSON.stringify({ id: stopCancel.id, type: 'response', result: { type: 'close_receipt', snapshot: snapshot(), closeReceipt: stopReceipt } })}\n`);
    for (let n = 0; n < 10 && commands.length < 3; n++) await tick();
    assert.deepEqual(commands[2].identity, stopIdentity); assert.equal(commands[2].result.type, 'failed_without_resource');
    assert.equal(commands.some((item) => item.identity?.id === startIdentity.id && item.result?.type === 'failed_without_resource'), false);
    const originReceipt = { disposition: 'closed', context: originCancel.command.closeContext, identity: startIdentity, owner, handle: 'recover-origin' };
    f.helper.stdout.write(`${JSON.stringify({ id: originCancel.id, type: 'response', result: { type: 'close_receipt', snapshot: snapshot(), closeReceipt: originReceipt } })}\n`);
    for (let n = 0; n < 10 && commands.length < 4; n++) await tick();
    assert.deepEqual(commands[3].identity, startIdentity); assert.equal(commands[3].result.type, 'failed_without_resource');
  } finally {
    (runtime as any).audioOwnersByGeneration.clear(); (runtime as any).audioStartsByGeneration.clear();
    (runtime as any).audioUnconfirmedByGeneration.clear(); await runtime.dispose(); await f.close();
  }
});

test('two host-issued attachments for the same session retain independent capture teardown', async () => {
  const f = await fixture();
  const attached = (generation: number) => ({ type: 'attached' as const, attachment_host_id: '12345678-1234-4234-8234-123456789abc',
    attachment_generation: generation, logical_kind: 'session' as const, logical_owner_id: 's' });
  const a = attached(1); const b = attached(2);
  try {
    const openA = f.manager.startMediaCapture(a, 24_000); const startA = await envelope(f.helper, 1);
    f.helper.respond(startA, started('capture-a')); await openA;
    const openB = f.manager.startMediaCapture(b, 24_000); const startB = await envelope(f.helper, 2);
    f.helper.respond(startB, started('capture-b')); await openB;
    const endA = f.manager.endAudioOwner(a); const cancelA = await envelope(f.helper, 3);
    assert.deepEqual(cancelA.command.owner, a);
    const receiptA = { disposition: 'closed', context: cancelA.command.closeContext, identity: cancelA.command.identity, owner: a, handle: 'capture-a' };
    f.helper.stdout.write(`${JSON.stringify({ id: cancelA.id, type: 'response', result: { type: 'close_receipt', snapshot: snapshot(), closeReceipt: receiptA } })}\n`);
    const endRequestA = await envelope(f.helper, 4); assert.deepEqual(endRequestA.request.owner, a);
    f.helper.respond(endRequestA, { type: 'owner_ended' }); await endA;
    assert.ok([...(f.manager as any).activeRecordingOrigins.values()].some((value: any) => value.handle === 'capture-b'));
    const endB = f.manager.endAudioOwner(b); const cancelB = await envelope(f.helper, 5);
    assert.deepEqual(cancelB.command.owner, b);
    const receiptB = { disposition: 'closed', context: cancelB.command.closeContext, identity: cancelB.command.identity, owner: b, handle: 'capture-b' };
    f.helper.stdout.write(`${JSON.stringify({ id: cancelB.id, type: 'response', result: { type: 'close_receipt', snapshot: snapshot(), closeReceipt: receiptB } })}\n`);
    const endRequestB = await envelope(f.helper, 6); assert.deepEqual(endRequestB.request.owner, b);
    f.helper.respond(endRequestB, { type: 'owner_ended' }); await endB;
  } finally { await f.close(); }
});

test('real manager reserves a waiting attached audio identity and cancellation proves no dispatch', async () => {
  const f = await fixture(); const sent: any[] = [];
  const runtime = new SessionRuntime({ sessionId: 's', projectPath: '/workspace', audioService: f.manager as any,
    launchConfig: () => ({ workspace: '/workspace', sessionId: 's', trusted: true }) });
  const state = runtime as any; const client = new EventEmitter() as any;
  client.sendCommand = (value: any) => sent.push(value); client.close = () => {};
  state.wireClient(client, 0);
  const attached = { type: 'attached' as const, attachment_host_id: '12345678-1234-4234-8234-123456789abc', attachment_generation: 1, logical_kind: 'session' as const, logical_owner_id: 's' };
  const identity = { id: '00000000-0000-4000-8000-000000000150', generation: 1, service_epoch: 9 };
  try {
    state.requestAudioSessionContext(client, 0);
    client.emit('event', { type: 'audio_request', request: { identity, owner: attached, max_payload_bytes: 1024, operation: { type: 'status' } } });
    assert.equal((f.manager as any).reservedAudioAdmissions.size, 1);
    client.emit('event', { type: 'audio_cancel', identity });
    for (let i = 0; i < 50 && !sent.some(x => x.type === 'audio_response'); i++) await tick();
    const result = sent.find(x => x.type === 'audio_response');
    assert.equal(result?.result.type, 'failed_without_resource');
    assert.equal(f.helper.writes.length, 1, 'no audio request reached the helper');
    assert.equal((f.manager as any).reservedAudioAdmissions.size, 0);
  } finally { state.nativeMediaClient = undefined; state.invalidateNativeMediaBinding(); await f.close(); }
});

test('Bridge wire handles native-invalid attached requests with an atomic freshness check', async () => {
  const f = await fixture(); const sent: any[] = [];
  const runtime = new SessionRuntime({ sessionId: 's', projectPath: '/workspace', audioService: f.manager as any,
    launchConfig: () => ({ workspace: '/workspace', sessionId: 's', trusted: true }) });
  const state = runtime as any; const client = new BridgeClient();
  (client as any).ws = { readyState: 1, bufferedAmount: 0, send: (wire: string) => sent.push(JSON.parse(wire).payload.params) };
  state.wireClient(client, 0);
  const attached = { type: 'attached' as const, attachment_host_id: '12345678-1234-4234-8234-123456789abc', attachment_generation: 1, logical_kind: 'session' as const, logical_owner_id: 's' };
  const identity = (id: string) => ({ id, generation: 1, service_epoch: 9 });
  const invalid = (id: string) => ({ identity: identity(id), owner: attached, max_payload_bytes: 1024, operation: { type: 'speak', text: 'hi', rate: 100 } });
  const deliver = (request: unknown) => {
    const event = { type: 'audio_request', request };
    assert.doesNotThrow(() => validateClientEvent(event));
    (client as any).onMessage(Buffer.from(JSON.stringify({ type: 'event', payload: event })));
  };
  const responseFor = (id: string) => sent.find(x => x.type === 'audio_response' && x.identity.id === id);
  const fresh = '00000000-0000-4000-8000-000000000157';
  const duplicate = '00000000-0000-4000-8000-000000000158';
  const malformed = 'not-a-uuid';
  const reservation = f.manager.reserveAudioAdmission({ identity: identity(duplicate), owner: attached, max_payload_bytes: 1024, operation: { type: 'status' } });
  assert.ok(reservation);
  try {
    deliver(invalid(fresh)); deliver(invalid(duplicate)); deliver(invalid(malformed));
    for (let i = 0; i < 50 && !responseFor(malformed); i++) await tick();
    assert.equal(responseFor(fresh)?.result.type, 'failed_without_resource');
    assert.equal(responseFor(fresh)?.result.error.kind, 'invalid_request');
    assert.equal(responseFor(duplicate)?.result.type, 'failed');
    assert.equal(responseFor(malformed)?.result.type, 'failed');
    assert.equal((state.audioRequestsByGeneration.get(0) as Map<string, unknown>).size, 0);
    assert.equal(f.helper.writes.length, 1, 'invalid requests never reached the helper');
    assert.equal(f.manager.cancelReservedAudioAdmission(identity(duplicate), reservation), true, 'the conflicting reservation remains owned by its original caller');
  } finally { state.nativeMediaClient = undefined; state.invalidateNativeMediaBinding(); await f.close(); }
});

test('ending an attached owner joins a dispatched pending start without killing the helper', async () => {
  const f = await fixture();
  const attached = { type: 'attached' as const, attachment_host_id: '12345678-1234-4234-8234-123456789abc', attachment_generation: 1, logical_kind: 'session' as const, logical_owner_id: 's' };
  const identity = { id: '00000000-0000-4000-8000-000000000151', generation: 1, service_epoch: 9 };
  try {
    const opening = f.manager.executeAudioRequest({ identity, owner: attached, max_payload_bytes: 1024, operation: { type: 'start_recording', sample_rate_hz: 24_000, format: 'wav' } });
    await envelope(f.helper, 1);
    const ending = f.manager.endAudioOwner(attached); const cancel = await envelope(f.helper, 2);
    assert.equal(cancel.command.type, 'cancel_operation'); assert.equal(f.helper.killCount, 0);
    const receipt = { disposition: 'not_admitted', context: cancel.command.closeContext, identity, owner: attached };
    f.helper.stdout.write(`${JSON.stringify({ id: cancel.id, type: 'response', result: { type: 'close_receipt', snapshot: snapshot(), closeReceipt: receipt } })}\n`);
    assert.equal((await opening).type, 'failed_without_resource');
    const end = await envelope(f.helper, 3); assert.deepEqual(end.request.owner, attached);
    f.helper.respond(end, { type: 'owner_ended' }); await ending;
    assert.equal(f.helper.killCount, 0);
  } finally { await f.close(); }
});

test('ending a preparing attached owner waits before helper dispatch and does not kill the helper', async () => {
  const helper = new Helper();
  const manager = new NativeAudioManager({ isPackaged: false, resourcesPath: '/resources', userDataPath: '/tmp/lingxi-audio-tests',
    helperPath: '/tmp/LingXiAudioHelper', diagnostics: new DiagnosticBuffer(), spawnHelper: () => helper as any });
  const attached = { type: 'attached' as const, attachment_host_id: '12345678-1234-4234-8234-123456789abc', attachment_generation: 1, logical_kind: 'session' as const, logical_owner_id: 's' };
  try {
    const opening = manager.executeAudioRequest({ identity: { id: '00000000-0000-4000-8000-000000000152', generation: 1, service_epoch: 9 }, owner: attached,
      max_payload_bytes: 1024, operation: { type: 'start_recording', sample_rate_hz: 24_000, format: 'wav' } });
    const capability = await envelope(helper, 0);
    const ending = manager.endAudioOwner(attached);
    assert.equal(helper.killCount, 0);
    helper.stdout.write(`${JSON.stringify({ id: capability.id, type: 'response', result: { type: 'snapshot', snapshot: snapshot() } })}\n`);
    assert.equal((await opening).type, 'failed_without_resource'); await ending;
    assert.equal(helper.writes.length, 1); assert.equal(helper.killCount, 0);
  } finally { await manager.dispose(); helper.stdin.end(); helper.stdout.end(); helper.stderr.end(); }
});

test('duplicate attached identity cannot cancel or tear down another runtime flight', async () => {
  const f = await fixture();
  const sentA: any[] = []; const sentB: any[] = [];
  const makeRuntime = (sent: any[]) => {
    const runtime = new SessionRuntime({ sessionId: 's', projectPath: '/workspace', audioService: f.manager as any,
      launchConfig: () => ({ workspace: '/workspace', sessionId: 's', trusted: true }) });
    const state = runtime as any; const client = new EventEmitter() as any;
    client.sendCommand = (value: any) => sent.push(value); client.close = () => {};
    state.wireClient(client, 0);
    return { runtime, state, client };
  };
  const a = makeRuntime(sentA); const b = makeRuntime(sentB);
  const attached = { type: 'attached' as const, attachment_host_id: '12345678-1234-4234-8234-123456789abc', attachment_generation: 1, logical_kind: 'session' as const, logical_owner_id: 's' };
  const identity = { id: '00000000-0000-4000-8000-000000000153', generation: 1, service_epoch: 9 };
  const request = { identity, owner: attached, max_payload_bytes: 1024, operation: { type: 'start_recording', sample_rate_hz: 24_000, format: 'wav' } };
  try {
    a.state.requestAudioSessionContext(a.client, 0);
    a.client.emit('event', { type: 'audio_request', request });
    b.client.emit('event', { type: 'audio_request', request: structuredClone(request) });
    for (let i = 0; i < 50 && !sentB.some(x => x.type === 'audio_response'); i++) await tick();
    assert.equal(sentB.find(x => x.type === 'audio_response')?.result.type, 'failed');
    const context = sentA.find(x => x.type === 'get_audio_session_context');
    a.client.emit('event', { type: 'audio_session_context', request_id: context.request_id, session_id: 's', media_owner: attached });
    await envelope(f.helper, 1);
    b.client.emit('event', { type: 'audio_cancel', identity });
    await b.state.teardownAudioGeneration(0); await tick();
    assert.equal(f.helper.writes.length, 2, 'duplicate runtime must not cancel or end the admitted owner');
    assert.equal(f.helper.killCount, 0);
    assert.equal(await f.manager.cancelAudioRequest(identity, {}), undefined, 'a different token cannot cancel the flight');
    a.client.emit('event', { type: 'audio_cancel', identity });
    const cancel = await envelope(f.helper, 2);
    const receipt = { disposition: 'not_admitted', context: cancel.command.closeContext, identity, owner: attached };
    f.helper.stdout.write(`${JSON.stringify({ id: cancel.id, type: 'response', result: { type: 'close_receipt', snapshot: snapshot(), closeReceipt: receipt } })}\n`);
    for (let i = 0; i < 50 && !sentA.some(x => x.type === 'audio_response'); i++) await tick();
    assert.equal(sentA.find(x => x.type === 'audio_response')?.result.type, 'failed_without_resource');
  } finally {
    for (const { state } of [a, b]) { state.audioOwnersByGeneration.clear(); state.nativeMediaClient = undefined; state.invalidateNativeMediaBinding(); }
    await f.close();
  }
});

test('ending a hosted capture joins its own task and exact recording without recursive teardown', async () => {
  const f = await fixture();
  const attached = { type: 'attached' as const, attachment_host_id: '12345678-1234-4234-8234-123456789abc', attachment_generation: 1, logical_kind: 'session' as const, logical_owner_id: 's' };
  const identity = { id: '00000000-0000-4000-8000-000000000154', generation: 1, service_epoch: 9 };
  try {
    const request = { identity, owner: attached, max_payload_bytes: 1024,
      operation: { type: 'capture' as const, sample_rate_hz: 24_000, format: 'wav' as const } };
    const token = f.manager.reserveAudioAdmission(request); assert.ok(token);
    let closeProofs = 0;
    const capturing = f.manager.executeAudioRequestWithCloseReceipt(request, () => { closeProofs += 1; }, token);
    const start = await envelope(f.helper, 1); f.helper.respond(start, started('hosted-capture')); await tick();
    const ending = f.manager.endAudioOwner(attached);
    const endingAgain = f.manager.endAudioOwner(attached);
    const cancel = await envelope(f.helper, 2);
    assert.equal(cancel.command.type, 'cancel_operation'); assert.equal(f.helper.killCount, 0); assert.equal(closeProofs, 0);
    const receipt = { disposition: 'closed', context: cancel.command.closeContext, identity: cancel.command.identity, owner: attached, handle: 'hosted-capture' };
    f.helper.stdout.write(`${JSON.stringify({ id: cancel.id, type: 'response', result: { type: 'close_receipt', snapshot: snapshot(), closeReceipt: receipt } })}\n`);
    const end = await envelope(f.helper, 3); assert.deepEqual(end.request.owner, attached);
    f.helper.respond(end, { type: 'owner_ended' }); await Promise.all([ending, endingAgain]);
    assert.equal((await capturing).type, 'failed'); assert.equal(f.helper.killCount, 0); assert.equal(closeProofs, 1);
    assert.equal((f.manager as any).uncertainAudioRequests.size, 0);
  } finally { await f.close(); }
});

test('hosted capture cancellation reports cleanup only after its exact native receipt and task settle', async () => {
  const f = await fixture();
  const attached = { type: 'attached' as const, attachment_host_id: '12345678-1234-4234-8234-123456789abc', attachment_generation: 1, logical_kind: 'session' as const, logical_owner_id: 's' };
  const identity = { id: '00000000-0000-4000-8000-000000000155', generation: 1, service_epoch: 9 };
  const request = { identity, owner: attached, max_payload_bytes: 1024,
    operation: { type: 'capture' as const, sample_rate_hz: 24_000, format: 'wav' as const } };
  try {
    const token = f.manager.reserveAudioAdmission(request); assert.ok(token);
    let closeProofs = 0;
    const capturing = f.manager.executeAudioRequestWithCloseReceipt(request, () => { closeProofs += 1; }, token);
    const start = await envelope(f.helper, 1); f.helper.respond(start, started('cancelled-capture')); await tick();
    await assert.rejects(f.manager.cancelAudioRequest(identity, token), /unconfirmed/);
    const cancel = await envelope(f.helper, 2); assert.equal(closeProofs, 0);
    const receipt = { disposition: 'closed', context: cancel.command.closeContext, identity: cancel.command.identity, owner: attached, handle: 'cancelled-capture' };
    f.helper.stdout.write(`${JSON.stringify({ id: cancel.id, type: 'response', result: { type: 'close_receipt', snapshot: snapshot(), closeReceipt: receipt } })}\n`);
    assert.equal((await capturing).type, 'failed'); await tick();
    assert.equal(closeProofs, 1); assert.equal((f.manager as any).uncertainAudioRequests.size, 0); assert.equal(f.helper.killCount, 0);
  } finally { await f.close(); }
});

test('hosted capture owner teardown does not report proof for a mismatched native receipt', async () => {
  const f = await fixture();
  const attached = { type: 'attached' as const, attachment_host_id: '12345678-1234-4234-8234-123456789abc', attachment_generation: 1, logical_kind: 'session' as const, logical_owner_id: 's' };
  const identity = { id: '00000000-0000-4000-8000-000000000156', generation: 1, service_epoch: 9 };
  const request = { identity, owner: attached, max_payload_bytes: 1024,
    operation: { type: 'capture' as const, sample_rate_hz: 24_000, format: 'wav' as const } };
  try {
    const token = f.manager.reserveAudioAdmission(request); assert.ok(token);
    let closeProofs = 0;
    const capturing = f.manager.executeAudioRequestWithCloseReceipt(request, () => { closeProofs += 1; }, token);
    const start = await envelope(f.helper, 1); f.helper.respond(start, started('unknown-capture')); await tick();
    const ending = f.manager.endAudioOwner(attached); const cancel = await envelope(f.helper, 2);
    const receipt = { disposition: 'closed', context: { ...cancel.command.closeContext, flight_id: 'wrong' }, identity: cancel.command.identity, owner: attached, handle: 'unknown-capture' };
    f.helper.stdout.write(`${JSON.stringify({ id: cancel.id, type: 'response', result: { type: 'close_receipt', snapshot: snapshot(), closeReceipt: receipt } })}\n`);
    await assert.rejects(ending, /could not be ended/); await capturing;
    assert.equal(closeProofs, 0); assert.ok((f.manager as any).uncertainAudioRequests.size > 0);
  } finally { await f.close(); }
});

test('automatic dictation pins session audio before capture and uploads only to the original profile', async () => {
  let session = { sessionId: 's', profileId: 'a', accountScope: 'user' };
  const configuration = audioConfigurationDefaults();
  configuration.recognition.cloud = { binding: 'explicit_profile', profileId: 'disabled', modelId: 'old' };
  const f = await fixture({ getAudioConfiguration: () => configuration, getAudioSessionContext: () => session,
    providerAudio: {
      probeOperation: async () => ({ capability: { kind: 'recognition', profileId: 'a', providerId: 'speech', supported: true, readiness: 'ready', defaultModelId: 'asr', modelIds: ['asr'] } }),
      execute: async (kind: string, frozen: typeof configuration, media: any, captured: typeof session) => {
        assert.equal(kind, 'recognition');
        assert.equal(captured.profileId, 'a');
        assert.equal(media.audioBase64, 'AQI=');
        assert.deepEqual(frozen.recognition.cloud, { binding: 'follow_session', profileId: null, modelId: 'asr' });
        return { type: 'transcript', text: 'heard' };
      },
    } });
  try {
    const work = f.manager.executeUiAudioOperation({ type: 'listen' }, 'auto');
    const start = await envelope(f.helper, 1);
    assert.equal(start.request.operation.type, 'start_recording');
    session = { ...session, profileId: 'b' };
    f.helper.respond(start, started('auto-child')); await tick();
    await f.manager.finishUiAudioListen('auto');
    const stop = await envelope(f.helper, 2);
    f.helper.respond(stop, { type: 'recording', audio_base64: 'AQI=', mime_type: 'audio/wav' },
      { closeReceipt: { disposition: 'closed', ...f.helper.captures.get('auto-child'), handle: 'auto-child' } });
    assert.deepEqual((await work).result, { type: 'transcript', text: 'heard' });
    assert.equal(configuration.recognition.cloud.profileId, 'disabled');
  } finally { await f.close(); }
});

test('automatic speech uses system only on preflight unavailability, with no retry after dispatch', async () => {
  let ready = false, probes = 0, sent = 0;
  const f = await fixture({ getAudioSessionContext: () => ({ sessionId: 's', profileId: 'a', accountScope: 'user' }),
    providerAudio: {
      probeOperation: async () => { probes++; return { capability: { kind: 'speech', profileId: 'a', providerId: 'audio', supported: true, readiness: ready ? 'ready' : 'unreachable', defaultModelId: null, modelIds: [null] } }; },
      execute: async () => { sent++; return { type: 'failed', error: { kind: 'unavailable', message: 'failed after admission' } }; },
    } });
  try {
    const speak = (voice?: string) => f.manager.executeUiAudioOperation({ type: 'synthesize', text: 'hello', ...(voice ? { voice } : {}) }, 'auto');
    for (const [index, voice] of [undefined, 'system:local'].entries()) {
      const work = speak(voice);
      const command = await envelope(f.helper, index + 1);
      assert.equal(command.request.operation.type, 'synthesize');
      f.helper.respond(command, { type: 'synthesized', pcm_base64: 'AQI=', sample_rate_hz: 16_000 });
      assert.equal((await work).result.type, 'synthesized');
      ready = true;
    }
    assert.equal((await speak()).result.type, 'failed');
    assert.equal(probes, 2);
    assert.equal(sent, 1);
    assert.equal(f.helper.writes.length, 3);
  } finally { await f.close(); }
});

test('cancelling an automatic provider check does not start a local capture', async () => {
  let probed = false;
  const f = await fixture({ getAudioSessionContext: () => ({ sessionId: 's', profileId: 'a', accountScope: 'user' }),
    providerAudio: {
      probeOperation: (_kind: string, _config: unknown, _session: unknown, signal: AbortSignal) => {
        probed = true;
        return new Promise(resolve => signal.addEventListener('abort', () => resolve(undefined), { once: true }));
      },
    } });
  try {
    const identity = { id: '00000000-0000-4000-8000-000000000197', generation: 1, service_epoch: 9 };
    const work = f.manager.executeAudioRequest({ identity, owner, max_payload_bytes: 1024, operation: { type: 'listen' } });
    assert.ok(probed);
    assert.equal(await f.manager.cancelAudioRequest(identity), 'verified');
    const result = await work;
    assert.equal(result.type, 'failed_without_resource');
    if (result.type === 'failed_without_resource') assert.equal(result.error.kind, 'cancelled');
    assert.equal(f.helper.writes.length, 1);
  } finally { await f.close(); }
});

test('a local Flow segment cannot switch to a provider that becomes ready during playback', async () => {
  let probes = 0;
  const f = await fixture({ providerAudio: { probeOperation: async () => { probes++; } } });
  try {
    const work = f.manager.executeUiAudioOperation({ type: 'speak', text: 'local reply' }, 'flow', undefined, undefined,
      { session: { sessionId: 's', profileId: 'a' }, localSpeechOnly: true });
    const command = await envelope(f.helper, 1);
    assert.equal(command.request.operation.type, 'speak');
    f.helper.respond(command, { type: 'playback_completed', duration_ms: 50 });
    assert.equal((await work).result.type, 'playback_completed');
    assert.equal(probes, 0);
  } finally { await f.close(); }
});

test('provider dictation automatically finishes before the model duration limit', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const session = { sessionId: 's', profileId: 'a' };
  const f = await fixture({ getAudioSessionContext: () => session, providerAudio: {
    probeOperation: async () => ({ ...await readyRecognition(), maxDurationSeconds: 30 }),
    execute: async () => ({ type: 'transcript', text: 'bounded' }),
  } });
  try {
    const work = f.manager.executeUiAudioOperation({ type: 'listen' }, 'bounded');
    const start = await envelope(f.helper, 1);
    f.helper.respond(start, started('bounded-recording'));
    await tick();
    t.mock.timers.tick(29_000);
    assert.equal(f.helper.writes.length, 2);
    t.mock.timers.tick(1_000);
    const stop = await envelope(f.helper, 2);
    assert.equal(stop.request.operation.type, 'stop_recording');
    f.helper.respond(stop, { type: 'recording', audio_base64: 'AQI=', mime_type: 'audio/wav' },
      { closeReceipt: { disposition: 'closed', ...f.helper.captures.get('bounded-recording'), handle: 'bounded-recording' } });
    assert.equal((await work).result.type, 'transcript');
  } finally { t.mock.timers.reset(); await f.close(); }
});

test('cloud audio diagnostics record only fixed phases and exact provider status codes', async () => {
  const configuration = audioConfigurationDefaults();
  configuration.speech.source = 'provider';
  for (const message of ['audio provider returned HTTP 429', 'audio provider returned HTTP 429 private-canary']) {
    const diagnostics = new DiagnosticBuffer();
    const f = await fixture({ diagnostics, getAudioConfiguration: () => configuration,
      providerAudio: { execute: async (_kind: string, _config: unknown, payload: { onAccountPrefix?: (id: string) => void }) => {
        if (message.endsWith('429')) payload.onAccountPrefix?.('abcd1234');
        return { type: 'failed', error: { kind: 'unavailable', message } };
      } } });
    try {
      const { result } = await f.manager.executeUiAudioOperation({ type: 'speak', text: 'private-canary' }, '7');
      assert.equal(result.type, 'failed');
      const rows = diagnostics.snapshot().filter(row => row.message.includes('hosted_audio'));
      assert.equal(rows.length, 1);
      const row = JSON.parse(rows[0].message);
      assert.equal(row.stage, 'synthesize');
      assert.equal(row.httpStatus, message.endsWith('429') ? 429 : undefined);
      assert.equal(row.accountPrefix, message.endsWith('429') ? 'abcd1234' : undefined);
      assert.ok(row.durationMs >= 0);
      assert.doesNotMatch(JSON.stringify(rows), /private-canary/);
    } finally { await f.close(); }
  }
});

test('live IPC binds preflight profile, concrete scope and implicit model through the ready event', async () => {
  const f = await fixture(), ui = await uiOwnerFixture(f.manager);
  try {
    const config = audioConfigurationDefaults();
    config.conversation.mode = 'realtime';
    ui.settings.update({ voice: config, voiceRevision: 0 });
    const context = { sessionId: ui.sessionId, profileId: 'logical-pool', accountScope: 'explicit-service.pinned' };
    Object.defineProperty(ui.runtime, 'audioSessionContext', { value: context });
    Object.defineProperty(ui.runtime, 'realtimeAudioSupported', { value: true });
    const capabilities = { supported: true, ready: true, profileId: context.profileId, providerId: 'openai', defaultModelId: 'probed' };
    f.manager.checkRealtime = async () => ({ ...capabilities });
    let receive: ((json: string) => void) | undefined, operationId: string | undefined;
    let starts = 0, stops = 0;
    ui.runtime.onRealtimeAudioEvent = callback => { receive = callback; return () => { receive = undefined; }; };
    ui.runtime.startRealtimeAudio = request => { starts++; operationId = JSON.parse(request).operationId; };
    ui.runtime.stopRealtimeAudio = () => { stops++; };
    const start = () => ui.handlers.get(CH_REALTIME_AUDIO_COMMAND)!(ui.event, 'start');
    capabilities.profileId = 'different-pool';
    await assert.rejects(start(), { message: 'realtime_audio/session' });
    assert.equal(starts, 0);
    capabilities.profileId = context.profileId;
    for (const change of [{ requestedProfileId: 'other' }, { model: 'changed' }, { accountScope: 'explicit-service.other' }]) {
      await start();
      assert.ok(receive);
      receive(JSON.stringify({ type: 'session_ready', operationId, sessionId: ui.sessionId, model: 'probed',
        profileId: 'account.real', requestedProfileId: context.profileId, accountScope: context.accountScope,
        inputFormat: { encoding: 'pcm16', sampleRateHz: 24000, channels: 1 }, ...change }));
      await tick();
    }
    assert.equal(starts, 3);
    assert.equal(stops, 3);
    assert.equal(f.helper.writes.length, 1, 'the priming snapshot is the only device request');
    assert.deepEqual(f.manager.getAudioUsageLedger(), []);
  } finally { await ui.close(); await f.close(); }
});

test('realtime admission rechecks the replacement identity before starting and surfaces its quota', async () => {
  for (const exhausted of [true, false]) {
    const f = await fixture(), ui = await uiOwnerFixture(f.manager);
    const cfg = audioConfigurationDefaults();
    cfg.conversation.mode = 'realtime';
    const settings = (ui.host as any).settings;
    const getPublic = settings.getPublic.bind(settings);
    settings.getPublic = () => ({ ...getPublic(), voice: cfg });
    const rt = ui.runtime as any;
    Object.defineProperty(rt, 'realtimeAudioSupported', { get: () => true });
    const select = (id: string) => { rt.cachedAudioSessionContext = { sessionId: ui.sessionId, profileId: 'openai', accountScope: id }; };
    const checks: string[] = [], starts: string[] = [];
    rt.startRealtimeAudio = () => starts.push(rt.audioSessionContext.accountScope);
    rt.stopRealtimeAudio = () => {};
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    f.manager.checkRealtime = async (_config, context) => {
      checks.push(context!.accountScope!);
      if (checks.length === 1) await gate;
      if (context?.accountScope === 'B' && exhausted) throw new Error('Cloud audio quota exhausted');
      return { supported: true, ready: true, profileId: 'openai', providerId: 'openai', models: [], modelIds: [] };
    };
    const live = ui.handlers.get(CH_REALTIME_AUDIO_COMMAND)!;
    try {
      select('A');
      const pending = live(ui.event, 'start');
      await tick();
      select('B');
      resume();
      if (exhausted) await assert.rejects(pending, /quota exhausted/);
      else await pending;
      assert.deepEqual(checks, ['A', 'B']);
      assert.deepEqual(starts, exhausted ? [] : ['B']);
      assert.equal(f.helper.writes.length, 1);
      if (!exhausted) await live(ui.event, 'stop');
    } finally { resume(); await ui.close(); await f.close(); }
  }
});

test('connection loss terminates only its realtime operation immediately and fences the exact capture', async () => {
  for (const phase of ['connecting', 'listening', 'thinking', 'replacement', 'quota', 'dispose']) {
    const f = await fixture(), ui = await uiOwnerFixture(f.manager);
    const rt = ui.runtime as any;
    const config = audioConfigurationDefaults();
    config.conversation.mode = 'realtime';
    config.conversation.interaction = 'turn_based';
    ui.settings.update({ voice: config, voiceRevision: 0 });
    let operationId = '', stops = 0, finish!: () => void;
    const closing = new Promise<void>(resolve => { finish = resolve; });
    const states: any[] = [];
    ui.event.sender.send = ((_channel: string, state: any) => { if (state?.phase) states.push(state); }) as any;
    const wire = () => {
      const client = Object.assign(new EventEmitter(), { close() {}, sendCommand(cmd: any) {
        if (cmd.type === 'start_realtime_audio') operationId = JSON.parse(cmd.request_json).operationId;
      } });
      rt.wireClient(client, ++rt.generation);
      rt.activeWorkspace = rt.projectPath;
      rt.verifiedRealtimeAudio = true;
      rt.cachedAudioSessionContext = { sessionId: ui.sessionId, profileId: 'openai', accountScope: 'test' };
      return client;
    };
    const client = wire();
    f.manager.checkRealtime = async () => ({ supported: true, ready: true, profileId: 'openai', providerId: 'openai' });
    f.manager.startRealtimeCapture = async () => started('pinned') as any;
    f.manager.stopRealtimeCapture = async (_session, handle) => {
      assert.equal(handle, 'pinned');
      stops++;
      if (phase !== 'thinking') await closing;
    };
    const live = ui.handlers.get(CH_REALTIME_AUDIO_COMMAND)!;
    const emit = (e: object) => client.emit('event', { type: 'realtime_audio_event', session_id: ui.sessionId,
      event_json: JSON.stringify({ ...e, operationId }) });
    try {
      await live(ui.event, 'start');
      if (phase !== 'connecting' && phase !== 'replacement') {
        emit({ type: 'session_ready', profileId: 'openai', accountScope: 'test',
          inputFormat: { encoding: 'pcm16', channels: 1, sampleRateHz: 24000 } });
        await tick();
        assert.equal(states.at(-1)?.phase, 'listening');
        if (phase === 'thinking') await live(ui.event, 'commit');
      }
      if (phase === 'quota') emit({ type: 'error', reasonCode: 'quota_exhausted', message: 'private' });
      if (phase === 'replacement') wire();
      else if (phase === 'dispose') void ui.runtime.dispose({ replacing: true });
      else client.emit('close', 1006, 'test');
      assert.equal(states.at(-1)?.detail, phase === 'quota' ? 'Cloud audio quota exhausted' : 'realtime_audio/connection');
      assert.equal(rt.realtimeAudioSubscribers.size, 0);
      assert.equal((ui.host as any).realtimeAudioWindow, undefined);
      assert.equal(ui.runtime.hasActiveAudio, phase === 'listening' || phase === 'quota' || phase === 'dispose');
      finish();
      await tick();
      assert.equal(ui.runtime.hasActiveAudio, false);
      assert.equal(stops, phase === 'connecting' || phase === 'replacement' ? 0 : 1);
      assert.equal(states.filter(state => state.phase === 'failed').length, 1);
      if (phase === 'replacement') {
        await live(ui.event, 'start');
        client.emit('close', 1006, 'old');
        assert.equal(rt.realtimeAudioSubscribers.size, 1);
        assert.equal((ui.host as any).realtimeAudioWindow, ui.event.sender);
        await live(ui.event, 'stop');
      }
    } finally { finish(); await ui.close(); await f.close(); }
  }
});

test('diagnostics export yields to another IPC, writes privately and propagates storage errors', async t => {
  const f = await fixture(), ui = await uiOwnerFixture(f.manager);
  const output = join(tmpdir(), 'simulated-diagnostics.json');
  let cancelled = true, finished = false, fail = false;
  const gate = Promise.withResolvers<void>();
  const host = ui.host as any;
  host.showSaveDialog = async () => ({ canceled: cancelled, filePath: output });
  const save = () => ui.handlers.get(CH_DIAGNOSTICS_EXPORT)!(ui.event);
  const writer = t.mock.method(fsPromises, 'writeFile', async (file, body, options) => {
    assert.equal(file, output);
    assert.equal(JSON.parse(body).schemaVersion, 1);
    assert.deepEqual(options, { encoding: 'utf8', mode: 0o600 });
    if (fail) throw new Error('test disk full');
    await gate.promise;
    finished = true;
  });
  syncBuiltinESMExports();
  try {
    assert.equal(await save(), null);
    assert.equal(writer.mock.callCount(), 0);
    cancelled = false;
    const pending = save();
    await tick();
    assert.equal(writer.mock.callCount(), 1);
    await ui.handlers.get(CH_MICROPHONE_ACCESS_GET)!(ui.event);
    assert.equal(finished, false);
    gate.resolve();
    assert.equal(await pending, output);
    assert.equal(finished, true);
    fail = true;
    await assert.rejects(save(), /test disk full/);
  } finally {
    gate.resolve();
    writer.mock.restore();
    syncBuiltinESMExports();
    await ui.close();
    await f.close();
  }
});

test('a failed realtime request cannot be replayed for B during the next start on the same session', async () => {
  const f = await fixture(), ui = await uiOwnerFixture(f.manager);
  const rt = ui.runtime as any;
  const config = audioConfigurationDefaults();
  config.conversation.mode = 'realtime';
  config.conversation.interaction = 'turn_based';
  ui.settings.update({ voice: config, voiceRevision: 0 });
  const states: NativeRealtimeAudioState[] = [];
  const requests = new RealtimeAudioRequests(state => states.push(state));
  const live = ui.handlers.get(CH_REALTIME_AUDIO_COMMAND)!;
  const send = (command: NativeRealtimeAudioCommand, owner: NativeRealtimeAudioRequest) =>
    live(ui.event, command, owner);
  const run = (command: NativeRealtimeAudioCommand) => requests.run(ui.sessionId, command, send);
  const scope = (id: string) => JSON.stringify({ store_scope: 'test', account_id: id, identity_generation: 1 });
  const select = (id: string) => {
    rt.cachedAudioSessionContext = { sessionId: ui.sessionId, profileId: 'openai', accountScope: scope(id) };
  };
  let operationId = '';
  const client = Object.assign(new EventEmitter(), { close() {}, sendCommand(cmd: any) {
    if (cmd.type === 'start_realtime_audio') operationId = JSON.parse(cmd.request_json).operationId;
  } });
  const emit = (event: object) => client.emit('event', { type: 'realtime_audio_event', session_id: ui.sessionId,
    event_json: JSON.stringify({ ...event, operationId }) });
  const ready = (id: string) => emit({ type: 'session_ready', profileId: 'openai', accountScope: scope(id),
    inputFormat: { encoding: 'pcm16', channels: 1, sampleRateHz: 24000 } });
  rt.wireClient(client, ++rt.generation);
  rt.activeWorkspace = rt.projectPath;
  rt.verifiedRealtimeAudio = true;
  f.manager.checkRealtime = async () => ({ supported: true, ready: true, profileId: 'openai', providerId: 'openai' });
  f.manager.startRealtimeCapture = async () => started('mic') as any;
  f.manager.stopRealtimeCapture = async () => {};
  ui.event.sender.send = ((_channel: string, state: NativeRealtimeAudioState) => {
    if (state?.phase) requests.receive(state);
  }) as any;
  try {
    select('A');
    await run('start');
    ready('A');
    await tick();
    assert.equal(states.at(-1)?.phase, 'listening');
    emit({ type: 'error', reasonCode: 'quota_exhausted', message: 'ignored' });
    const failed = states.at(-1)!;
    assert.equal(failed.phase, 'failed');
    assert.equal(failed.detail, 'Cloud audio quota exhausted');
    await tick();
    select('B');
    await run('stop');
    const pending = run('start');
    const next = states.at(-1)!;
    assert.equal(next.phase, 'checking');
    assert.notEqual(next.requestId, failed.requestId);
    requests.receive({ phase: 'paused', generation: 900, detail: '' });
    requests.receive({ ...failed, generation: 901 });
    assert.equal(states.at(-1), next);
    await pending;
    ready('B');
    await tick();
    requests.receive({ ...failed, generation: 902 });
    await send('stop', { sessionId: ui.sessionId, requestId: failed.requestId! });
    assert.equal(rt.realtimeAudioSubscribers.size, 1, 'a late stop for A cannot cancel B');
    assert.equal(states.at(-1)?.phase, 'listening');
    assert.equal(states.at(-1)?.requestId, next.requestId);
    assert.deepEqual(states.slice(states.indexOf(next)).map(s => s.phase), ['checking', 'requestingPermission', 'listening']);
    await run('stop');
    assert.equal(rt.realtimeAudioSubscribers.size, 0);
  } finally { await ui.close(); await f.close(); }
});

test('stale realtime start rejection cannot overwrite a new owner, while current quota is immediately visible', async () => {
  const states: NativeRealtimeAudioState[] = [];
  const requests = new RealtimeAudioRequests(state => states.push(state));
  let reject!: (err: Error) => void;
  const old = requests.run('s', 'start', () => new Promise<void>((_, no) => { reject = no; }));
  await requests.run('s', 'stop', async () => {});
  await requests.run('s', 'start', async (_, owner) => {
    requests.receive({ ...owner, generation: 1, phase: 'listening', detail: 'B' });
  });
  reject(new Error('Cloud audio quota exhausted'));
  await old;
  assert.equal(states.at(-1)?.detail, 'B');
  await requests.run('s', 'stop', async () => {});
  await assert.rejects(requests.run('s', 'start', async () => { throw new Error('Cloud audio quota exhausted'); }));
  assert.equal(states.at(-1)?.phase, 'configurationRequired');
  assert.equal(states.at(-1)?.detail, 'Cloud audio quota exhausted');
});
