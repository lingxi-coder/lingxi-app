import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MediaCaptureStopError } from '../src/main/audio/nativeAudioManager';
import type { AudioOperationResultDto } from '@lingxi/bridge-client';
import { RealtimeAudioController, type RealtimeAudioRuntime } from '../src/main/audio/realtimeAudioController';
import { audioConfigurationDefaults } from '../src/shared/generatedAudioConfiguration';
import type { NativeAudioEvent } from '../src/shared/nativeAudio';
import { botLiveTarget } from '../src/main/audio/botLiveRelay';
import { voiceReplyWave, chatRecordingDestination, chatAudioModel, checkedClip, isRecordedTurn, recordingDestination, type RecordedTurn, type NativeRealtimeAudioState } from '../src/shared/realtimeAudio';
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((yes) => { resolve = yes; }); return { promise, resolve }; }
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
function setup(options: {
  startCapture?: () => Promise<any>;
  stopCapture?: () => Promise<void>;
  inputCloseObserverMs?: number;
  retainRuntime?: (runtime: RealtimeAudioRuntime) => () => void;
} = {}) {
  let event: ((eventJson: string) => void) | undefined;
  let device: ((event: NativeAudioEvent) => void) | undefined;
  const diagnostics: Array<{ stage: string; reason?: string }> = [];
  const inputs: any[] = []; const starts: any[] = []; const states: NativeRealtimeAudioState[] = []; const usage: any[] = [];
  const playback = deferred<AudioOperationResultDto>();
  const runtime: RealtimeAudioRuntime = { sessionId: 's', realtimeAudioSupported: true,
    onRealtimeAudioEvent: (callback) => { event = callback; return () => { event = undefined; }; },
    startRealtimeAudio: (json) => starts.push(JSON.parse(json)), realtimeAudioInput: (json) => inputs.push(JSON.parse(json)), stopRealtimeAudio: () => undefined };
  let current: RealtimeAudioRuntime | undefined = runtime;
  let captureCount = 0; let stopCount = 0; const played: string[] = [];
  const controller = new RealtimeAudioController({ diagnostic: (stage, reason) => diagnostics.push({ stage, reason }), currentRuntime: () => current, publish: (state) => states.push(state), audio: {
    onEvent: (callback) => { device = callback; return () => { device = undefined; }; },
    startRealtimeCapture: async () => { captureCount++; return options.startCapture ? options.startCapture() : { type: 'recording_started', handle: 'h' }; },
    stopRealtimeCapture: async () => { stopCount++; return options.stopCapture?.(); },
    playRealtimeAudio: async (_session, pcm) => { played.push(pcm); return playback.promise; },
  }, inputCloseObserverMs: options.inputCloseObserverMs, retainRuntime: options.retainRuntime, recordUsage: (metadata, value) => usage.push({ metadata, value }) });
  return { controller, runtime, inputs, starts, states, played, playback, usage, diagnostics, send: (item: unknown) => event?.(JSON.stringify({ operationId: starts.at(-1)?.operationId, ...(item as object) })), capture: (item: NativeAudioEvent) => device?.(item), setCurrent: (value?: RealtimeAudioRuntime) => { current = value; }, captures: () => captureCount, stops: () => stopCount };
}
const ready = { type: 'session_ready', model: 'realtime', inputFormat: { encoding: 'pcm16', sampleRateHz: 24_000, channels: 1 }, outputFormat: { encoding: 'pcm16', sampleRateHz: 24_000, channels: 1 }, capabilities: {} };
const delta = { type: 'audio_delta', audioBase64: 'AAA=', sampleRateHz: 24_000, channels: 1, encoding: 'pcm16', itemId: 'item' };
const chunk = { type: 'capture_chunk' as const, owner: { kind: 'session' as const, id: 's' }, identity: { id: '00000000-0000-4000-8000-000000000099', generation: 1, service_epoch: 2 }, sequence: 0, pcmBase64: 'AAA=', sampleRateHz: 24_000 };

test('realtime playback completion is acknowledged only after device playback, then capture resumes', async () => {
  const f = setup(); const config = audioConfigurationDefaults(); config.conversation.mode = 'realtime';
  await f.controller.start(config); f.send(ready); await tick();
  assert.equal(f.captures(), 1); await f.controller.commit();
  assert.deepEqual(f.inputs, [{ type: 'commit', operationId: f.starts[0].operationId }]);
  f.send(delta); f.send({ type: 'turn_completed' }); await tick();
  assert.equal(f.captures(), 1); assert.deepEqual(f.played, ['AAA=']);
  f.playback.resolve({ type: 'playback_completed', duration_ms: 20 }); await tick(); await tick();
  assert.deepEqual(f.inputs[1], { type: 'playback_completed', operationId: f.starts[0].operationId, itemId: 'item' }); assert.equal(f.captures(), 2);
  assert.equal(f.starts[0].cloud.binding, 'follow_session'); assert.equal(f.starts[0].session, undefined);
  await f.controller.stop();
});

test('unexpected device result cannot acknowledge a voice reply or resume capture', async () => {
  const f = setup();
  await f.controller.start(audioConfigurationDefaults()); f.send(ready); await tick();
  await f.controller.commit();
  f.send({ ...delta, audioBase64: 'AQI=' });
  f.send({ type: 'turn_completed' });
  f.playback.resolve({ type: 'owner_ended' });
  await tick();
  assert.equal(f.states.at(-1)?.phase, 'failed');
  assert.equal(f.captures(), 1);
  assert.deepEqual(f.inputs.map(i => i.type), ['commit']);
  assert.equal(f.diagnostics.some(d => d.stage === 'reply_played'), false);
});

test('navigation keeps realtime audio on its captured owner until explicitly stopped', async () => {
  let retained = 0; let released = 0;
  const f = setup({ retainRuntime: () => { retained++; return () => { released++; }; } });
  await f.controller.start(audioConfigurationDefaults()); f.send(ready); await tick();
  f.setCurrent({ ...f.runtime, sessionId: 'other' });
  f.capture(chunk);
  assert.deepEqual(f.inputs[0], { type: 'audio', operationId: f.starts[0].operationId, audioBase64: 'AAA=' });
  await f.controller.commit();
  f.send(delta); f.send({ type: 'turn_completed' }); await tick();
  assert.deepEqual(f.played, ['AAA=']); assert.equal(f.controller.sessionId, 's');
  assert.equal(retained, 1); assert.equal(released, 0);
  f.playback.resolve({ type: 'playback_completed', duration_ms: 20 }); await tick(); await tick();
  assert.equal(f.captures(), 2);
  await f.controller.stop(); assert.equal(released, 1);
  assert.equal(f.states.at(-1)?.sessionId, 's');
});

test('realtime usage records only the operation-reported account across navigation', async () => {
  const f = setup();
  await f.controller.start(audioConfigurationDefaults(), { kind: 'realtime', configurationRevision: 4,
    profileId: 'logical-pool', providerId: 'openai', accountScope: 'profile:guessed', sessionId: 's' });
  f.setCurrent({ ...f.runtime, sessionId: 'other' });
  const operationId = f.starts[0].operationId;
  f.send({ type: 'usage', usageContext: { operationId, profileId: 'account.selected', providerId: 'openai', modelId: 'm' } });
  assert.equal(f.usage[0].metadata.sessionId, 's');
  assert.equal(f.usage[0].metadata.profileId, 'account.selected');
  assert.equal('accountScope' in f.usage[0].metadata, false, 'a preflight guess cannot become the executed account');
  const accountScope = '{"store_scope":"host","account_id":"selected","identity_generation":2}';
  f.send({ type: 'usage', usageContext: { operationId, profileId: 'account.selected', providerId: 'openai', modelId: 'm', accountScope } });
  assert.equal(f.usage[1].metadata.accountScope, accountScope);
  assert.equal(f.usage[1].metadata.sessionId, 's');
  await f.controller.stop();
});

test('a timed-out capture close retains its runtime until the exact device close finishes', async () => {
  const held = deferred<void>(); let released = 0;
  const f = setup({ stopCapture: () => held.promise, inputCloseObserverMs: 15,
    retainRuntime: () => () => { released++; } });
  await f.controller.start(audioConfigurationDefaults()); f.send(ready); await tick();
  await assert.rejects(f.controller.stop(), /remains unconfirmed/);
  assert.equal(released, 0);
  held.resolve(); await tick(); await tick();
  assert.equal(released, 1);
});

test('interruptible playback drops pending audio and never commits or restarts the microphone', async () => {
  const f = setup(); const config = audioConfigurationDefaults(); config.conversation.interaction = 'interruptible';
  await f.controller.start(config); f.send(ready); await tick();
  f.send(delta); f.send(delta); f.capture(chunk); await f.controller.commit();
  assert.deepEqual(f.inputs.map(input => input.type), ['audio']);
  f.send({ type: 'interrupted' });
  f.playback.resolve({ type: 'playback_completed', duration_ms: 3 }); await tick();
  assert.deepEqual(f.played, ['AAA=']);
  assert.equal(f.captures(), 1); assert.equal(f.stops(), 0);
  f.send({ ...delta, audioBase64: 'AQI=' }); await tick();
  assert.deepEqual(f.played, ['AAA=', 'AQI=']);
  await f.controller.stop();
});

test('ordered device input stays on the authenticated runtime lane and sequence gaps stop the session', async () => {
  const f = setup(); await f.controller.start(audioConfigurationDefaults()); f.send(ready); await tick();
  const chunk = { type: 'capture_chunk' as const, owner: { kind: 'session' as const, id: 's' }, identity: { id: '00000000-0000-4000-8000-000000000099', generation: 1, service_epoch: 2 }, sequence: 0, pcmBase64: 'AAA=', sampleRateHz: 24_000 };
  f.capture(chunk); assert.deepEqual(f.inputs[0], { type: 'audio', operationId: f.starts[0].operationId, audioBase64: 'AAA=' });
  f.capture({ ...chunk, sequence: 2 }); await tick(); assert.equal(f.states.at(-1)?.phase, 'failed'); assert.equal(f.inputs.length, 1);
});

test('same-session output carries an operation fence so old queued audio cannot enter replacement playback', async () => {
  const f = setup(); await f.controller.start(audioConfigurationDefaults());
  const oldOperation = f.starts[0].operationId;
  await f.controller.start(audioConfigurationDefaults());
  f.send({ ...delta, operationId: oldOperation }); await tick();
  assert.deepEqual(f.played, []); await f.controller.stop();
});


test('transport backpressure ends input and releases capture even when the socket is disconnected', async () => {
  const f = setup(); await f.controller.start(audioConfigurationDefaults()); f.send(ready); await tick();
  f.runtime.realtimeAudioInput = () => { throw new Error('Realtime audio input queue is full'); };
  f.runtime.stopRealtimeAudio = () => { throw new Error('bridge client not connected'); };
  f.capture({ type: 'capture_chunk', owner: { kind: 'session', id: 's' }, identity: { id: '00000000-0000-4000-8000-000000000099', generation: 1, service_epoch: 2 }, sequence: 0, pcmBase64: 'AAA=', sampleRateHz: 24_000 });
  await tick(); assert.equal(f.states.at(-1)?.phase, 'failed'); assert.match(f.states.at(-1)?.detail ?? '', /queue is full/);
  assert.deepEqual(f.inputs, []);
  assert.equal(f.diagnostics.some(d => d.stage.startsWith('input_')), false);
});

test('commit closes the input gate before a held native stop and dispatches only once', async () => {
  const held = deferred<void>();
  const f = setup({ stopCapture: () => held.promise });
  await f.controller.start(audioConfigurationDefaults()); f.send(ready); await tick();
  f.capture(chunk);
  const first = f.controller.commit();
  f.capture({ ...chunk, sequence: 1 });
  const duplicate = f.controller.commit();
  f.send(ready); await tick();
  assert.equal(f.stops(), 1); assert.equal(f.captures(), 1);
  assert.deepEqual(f.inputs, [{ type: 'audio', operationId: f.starts[0].operationId, audioBase64: 'AAA=' }]);
  held.resolve(); await first; await duplicate;
  assert.deepEqual(f.inputs[1], { type: 'commit', operationId: f.starts[0].operationId });
  await f.controller.stop(); assert.equal(f.stops(), 1);
});

test('a failed stop keeps the input closed and blocks restart without dispatching stop again', async () => {
  const f = setup({ stopCapture: async () => { throw new Error('device stop failed'); } });
  await f.controller.start(audioConfigurationDefaults()); f.send(ready); await tick();
  await assert.rejects(f.controller.commit(), /device stop failed/);
  f.capture(chunk);
  assert.deepEqual(f.inputs, []); assert.equal(f.states.at(-1)?.phase, 'failed');
  await assert.rejects(f.controller.start(audioConfigurationDefaults()), /device stop failed/);
  assert.equal(f.captures(), 1); assert.equal(f.stops(), 1);
});

test('stop during an in-flight start waits for that exact start before dispatching cleanup', async () => {
  const starting = deferred<{ type: 'recording_started'; handle: string }>();
  const stopping = deferred<void>();
  const f = setup({ startCapture: () => starting.promise, stopCapture: () => stopping.promise });
  await f.controller.start(audioConfigurationDefaults()); f.send(ready); await tick();
  const commit = f.controller.commit();
  f.capture(chunk); f.send(ready); await tick();
  assert.deepEqual(f.inputs, []); assert.equal(f.stops(), 0); assert.equal(f.captures(), 1);
  starting.resolve({ type: 'recording_started', handle: 'late-start' }); await tick();
  assert.equal(f.stops(), 1);
  assert.notEqual(f.states.at(-1)?.phase, 'listening', 'a late start must not reopen input');
  stopping.resolve(); await commit;
  assert.deepEqual(f.inputs, [{ type: 'commit', operationId: f.starts[0].operationId }]);
  await f.controller.stop();
});

test('session stop joins a pending commit close and a late completion cannot commit', async () => {
  const held = deferred<void>();
  const f = setup({ stopCapture: () => held.promise });
  await f.controller.start(audioConfigurationDefaults()); f.send(ready); await tick();
  const commit = f.controller.commit(); const stop = f.controller.stop();
  f.capture(chunk); await tick(); assert.equal(f.stops(), 1); assert.deepEqual(f.inputs, []);
  held.resolve(); await stop; await commit;
  assert.deepEqual(f.inputs, []);
});

test('an observer timeout does not redispatch and a late start still gets its one background stop', async () => {
  const starting = deferred<{ type: 'recording_started'; handle: string }>();
  const stopping = deferred<void>();
  const f = setup({ startCapture: () => starting.promise, stopCapture: () => stopping.promise, inputCloseObserverMs: 15 });
  await f.controller.start(audioConfigurationDefaults()); f.send(ready); await tick();
  const commit = f.controller.commit();
  await assert.rejects(commit, /remains unconfirmed/);
  for (let index = 0; index < 10; index += 1) {
    await assert.rejects(f.controller.start(audioConfigurationDefaults()), /remains unconfirmed/);
  }
  assert.equal(f.captures(), 1); assert.equal(f.stops(), 0);
  starting.resolve({ type: 'recording_started', handle: 'late-start' }); await tick();
  assert.equal(f.stops(), 1); stopping.resolve(); await tick();
  await f.controller.start(audioConfigurationDefaults());
  assert.deepEqual(f.inputs, []);
});

test('one unresolved close has a bounded observer count and one device stop', async () => {
  const held = deferred<void>();
  const f = setup({ stopCapture: () => held.promise });
  await f.controller.start(audioConfigurationDefaults()); f.send(ready); await tick();
  const commit = f.controller.commit();
  const observers = Array.from({ length: 63 }, () => f.controller.stop());
  await assert.rejects(f.controller.stop(), /too many audio close observers/);
  assert.equal(f.stops(), 1);
  held.resolve(); await Promise.all([commit, ...observers]);
  assert.deepEqual(f.inputs, []);
});

test('a reentrant commit during start closes the already-registered input instance', async () => {
  const held = deferred<void>();
  let emitInput = () => {};
  const f = setup({ startCapture: async () => { emitInput(); return { type: 'recording_started', handle: 'h' }; }, stopCapture: () => held.promise });
  let committing: Promise<void> | undefined; let deliveries = 0;
  f.runtime.realtimeAudioInput = () => { deliveries += 1; if (deliveries === 1) committing = f.controller.commit(); };
  emitInput = () => f.capture(chunk);
  await f.controller.start(audioConfigurationDefaults()); f.send(ready); await tick();
  assert.ok(committing); assert.equal(f.stops(), 1);
  // No extra input can be forwarded while the stop is still pending.
  f.capture({ ...chunk, sequence: 1 });
  assert.equal(deliveries, 1);
  held.resolve(); await committing;
  await f.controller.stop();
});

test('a failed start without admission provenance stays unresolved and does not issue broad owner stop', async () => {
  const f = setup({ startCapture: async () => ({ type: 'failed', error: { kind: 'busy', message: 'device busy' } }) });
  await f.controller.start(audioConfigurationDefaults()); f.send(ready); await tick(); await tick();
  assert.equal(f.states.at(-1)?.phase, 'failed'); assert.equal(f.stops(), 0);
  await assert.rejects(f.controller.start(audioConfigurationDefaults()), /admission and cleanup are unconfirmed/);
  assert.equal(f.captures(), 1);
});


test('stopping playback without an active capture still requests owner teardown', async () => {
  const f = setup(); await f.controller.start(audioConfigurationDefaults()); f.send(delta); await tick();
  assert.equal(f.captures(), 0); assert.deepEqual(f.played, ['AAA=']);
  await f.controller.stop(); assert.equal(f.stops(), 1);
});


function recordedTurn(): RecordedTurn {
  const wav = Buffer.alloc(44 + 24_000 * 2 + 20);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(24_000, 24);
  wav.writeUInt32LE(48_000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  wav[44] = 23;
  return { type: 'recorded_turn', sessionId: 's', profileId: 'p', revision: 2, accountScope: 'a', model: 'gpt-realtime-2.1', wav };
}

test('recording validation checks the container, duration, PCM alignment and routing identity', () => {
  const turn = recordedTurn();
  assert.ok(isRecordedTurn(structuredClone(turn)));
  assert.deepEqual(checkedClip(turn.wav), { rate: 24000, frames: 24010 });
  for (const offset of [0, 4, 8, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40]) {
    const wav = turn.wav.slice();
    wav[offset] ^= 1;
    assert.equal(isRecordedTurn({ ...turn, wav }), false);
    wav[offset] ^= 1;
  }
  assert.equal(isRecordedTurn({ ...turn, wav: turn.wav.slice(0, -1) }), false);
  assert.equal(isRecordedTurn({ ...turn, accountScope: '' }), false);
  assert.equal(isRecordedTurn({ ...turn, wav: new Uint8Array(1_000_000) }), false);
});

test('a confirmed clip sends exactly its PCM, commits once and never starts live capture after playback', async () => {
  const f = setup();
  const turn = recordedTurn();
  await f.controller.start(audioConfigurationDefaults(), undefined, f.runtime, turn);
  assert.equal(f.inputs.length, 0);
  f.send({ ...ready, model: turn.model, accountScope: turn.accountScope, profileId: turn.profileId });
  assert.deepEqual(f.inputs.map(i => i.type), ['audio', 'audio', 'commit']);
  assert.deepEqual(Buffer.concat(f.inputs.slice(0, 2).map(i => Buffer.from(i.audioBase64, 'base64'))), turn.wav.subarray(44));
  f.send(delta);
  f.send({ ...delta, sampleRateHz: 16000, audioBase64: Buffer.alloc(3200).toString('base64') });
  assert.deepEqual(f.controller.pendingPlayback, { bytes: 3200, durationMs: 100, chunks: 1 });
  f.send({ type: 'turn_completed' });
  f.playback.resolve({ type: 'playback_completed', duration_ms: 10 });
  await tick();
  assert.equal(f.inputs.at(-1).type, 'playback_completed');
  assert.equal(f.controller.pendingPlayback.bytes, 0);
  assert.equal(f.captures(), 0);
  assert.equal(f.states.at(-1)?.phase, 'paused');
  await f.controller.stop();
});

test('a changed account, model, profile or PCM rate fails before sending the recording', async () => {
  for (const mismatch of [{ accountScope: 'other' }, { profileId: 'other' }, { model: 'other' },
    { inputFormat: { ...ready.inputFormat, sampleRateHz: 16000 } }]) {
    const f = setup();
    const turn = recordedTurn();
    await f.controller.start(audioConfigurationDefaults(), undefined, f.runtime, turn);
    f.send({ ...ready, model: turn.model, accountScope: turn.accountScope, profileId: turn.profileId, ...mismatch });
    await tick();
    assert.equal(f.inputs.length, 0);
    assert.equal(f.captures(), 0);
    assert.equal(f.states.at(-1)?.phase, 'failed');
  }
});

test('live Bot calls require a verified interruptible Agent with a matching profile, model, Bot and revisions', () => {
  const configuration = audioConfigurationDefaults();
  configuration.conversation.mode = 'realtime';
  configuration.conversation.interaction = 'interruptible';
  const snapshot = { sessionContext: { sessionId: 'session', profileId: 'profile', accountScope: 'account' },
    realtimeReadiness: { supported: true, ready: true, agentDuplex: true, profileId: 'profile', providerId: 'openai', defaultModelId: 'gpt-realtime-2.1' } };
  const resolve = () => botLiveTarget(snapshot, configuration, 'session', 3, 'testbot', 4);
  assert.deepEqual(resolve(), { sessionId:'session', botId:'testbot', revision:3, botRevision:4,
    profileId:'profile', model:'gpt-realtime-2.1', accountScope:'account' });
  assert.equal(botLiveTarget(snapshot,configuration,'different',3,'testbot',4), undefined);
  assert.equal(botLiveTarget(snapshot,configuration,'session',3,'',4), undefined);
  snapshot.realtimeReadiness.agentDuplex = false;
  assert.equal(resolve(), undefined);
  snapshot.realtimeReadiness.agentDuplex = true;
  assert.equal(botLiveTarget({ ...snapshot, realtimeReadiness: { ...snapshot.realtimeReadiness, agentDuplex: undefined } },
    configuration, 'session', 3, 'testbot', 4), undefined);
  snapshot.realtimeReadiness.ready = false; assert.equal(resolve(), undefined);
  snapshot.realtimeReadiness.ready = true;
  configuration.conversation.interaction = 'turn_based'; assert.equal(resolve(), undefined);
  configuration.conversation.interaction = 'interruptible';
  configuration.conversation.cloud = { binding: 'explicit_profile', profileId: 'profile', modelId: 'gpt-realtime-2.1' };
  assert.equal(resolve(), undefined);
});

test('recording destination never borrows an unrelated profile or an unverified model', () => {
  const config = audioConfigurationDefaults();
  const sessionContext = { sessionId: 's', profileId: 'p', accountScope: 'a' };
  const realtimeReadiness = { supported: true, ready: true, providerId: 'openai', profileId: 'p', defaultModelId: 'gpt-realtime-2.1' };
  const target = () => recordingDestination({ sessionContext, realtimeReadiness }, config, 's', 2);
  assert.equal(target(), undefined);
  config.conversation.mode = 'realtime';
  assert.equal(target()?.model, 'gpt-realtime-2.1');
  config.conversation.cloud.binding = 'explicit_profile';
  assert.equal(target(), undefined);
  config.conversation.cloud.binding = 'follow_session';
  realtimeReadiness.profileId = 'other';
  assert.equal(target(), undefined);
  realtimeReadiness.profileId = 'p';
  realtimeReadiness.providerId = 'google';
  assert.equal(target(), undefined);
  realtimeReadiness.defaultModelId = 'gemini-3.8-live';
  assert.equal(target()?.model, 'gemini-3.8-live');
  sessionContext.accountScope = '';
  assert.equal(target(), undefined);
});

test('ordinary recording accepts audio input models only for the active session', () => {
  const sessionContext = { sessionId: 's', profileId: 'p', accountScope: 'a' };
  for (const model of ['glm-4-voice', 'qwen3.5-omni-flash', 'qwen3.5-omni-plus', 'gpt-audio', 'gemini-2.5-pro']) {
    assert.equal(chatRecordingDestination({ sessionContext }, 'p/' + model, 's')?.model, model);
    assert.equal(chatRecordingDestination({ sessionContext }, model, 'other'), undefined);
    assert.equal(chatRecordingDestination({ sessionContext: { ...sessionContext, accountScope: '' } }, model, 's'), undefined);
  }
  for (const id of ['deepseek-chat', 'kimi-k2', 'glm-4', 'qwen3-asr', 'gpt-realtime', 'custom']) {
    assert.equal(chatAudioModel(id), undefined);
  }
});

test('separate native voice recording pins the selected profile without changing the chat', () => {
  const configuration = audioConfigurationDefaults();
  configuration.conversation.mode = 'realtime';
  configuration.conversation.cloud = { binding: 'explicit_profile', profileId: 'voice', modelId: null };
  const sessionContext = { sessionId: 's', profileId: 'chat', accountScope: 'chat-account' };
  for (const [providerId, defaultModelId] of [['zhipu','glm-realtime'],['qwen','qwen3.8-omni-flash-realtime'],['qwen','qwen3.5-omni-plus-realtime']]) {
    const realtimeReadiness = { supported: true, ready: true, providerId, profileId:'voice', defaultModelId, accountScope: 'voice-account' };
    const target = recordingDestination({ sessionContext, realtimeReadiness }, configuration, 's', 8);
    assert.equal(target?.isolated, true);
    assert.equal(target?.accountScope, 'voice-account');
    assert.equal(target?.profileId, 'voice');
    assert.equal(sessionContext.profileId, 'chat');
    realtimeReadiness.profileId = 'changed';
    assert.equal(recordingDestination({ sessionContext, realtimeReadiness }, configuration, 's', 8), undefined);
  }
});

test('a session switch or configuration edit during connection rejects a reviewed clip before the first byte', async () => {
  const f = setup();
  const clip = { ...recordedTurn(), reviewId: '00000000-0000-4000-8000-000000000002' };
  let current = true;
  await f.controller.start(audioConfigurationDefaults(), undefined, f.runtime, clip, () => current);
  current = false;
  f.send({ ...ready, model: clip.model, accountScope: clip.accountScope, profileId: clip.profileId });
  assert.deepEqual(f.inputs, []);
  assert.equal(f.states.at(-1)?.phase, 'failed');
  assert.equal(f.states.at(-1)?.rejectedReviewId, clip.reviewId);
  await f.controller.stop();
});

test('reviewed recordings bind the voice account generation, including explicit groups', async () => {
  const scope = (id: string, generation: number) => JSON.stringify({ store_scope: 's', account_id: id, identity_generation: generation });
  const sessionContext = { sessionId: 's', profileId: 'account.A', accountScope: scope('A', 1) };
  for (const profileId of ['openai', 'account.B']) {
    const config = audioConfigurationDefaults();
    config.conversation.mode = 'realtime';
    config.conversation.cloud = { binding: 'explicit_profile', profileId, modelId: null };
    const target = (accountScope?: string) => recordingDestination({ sessionContext, realtimeReadiness: {
      supported: true, ready: true, providerId: 'openai', profileId, defaultModelId: 'gpt-realtime-2.1', accountScope,
    } }, config, 's', 8);
    assert.equal(target(), undefined);
    assert.equal(target('unbound'), undefined);
    const clip = { ...recordedTurn(), ...target(scope('B', 1))!, reviewId: '00000000-0000-4000-8000-000000000001' };
    assert.equal(isRecordedTurn(clip), true);
    assert.equal(isRecordedTurn({ ...clip, reviewId: 'invalid' }), false);
    assert.equal(clip.accountScope, scope('B', 1));
    assert.notEqual(target(scope('B', 2))!.accountScope, clip.accountScope);
    for (const accountScope of [scope('B', 1), scope('B', 2), scope('A', 1), undefined]) {
      const f = setup();
      await f.controller.start(config, undefined, f.runtime, clip);
      f.send({ ...ready, isolated: true, model: clip.model, requestedProfileId: profileId, profileId: 'account.B', accountScope });
      await tick();
      assert.deepEqual(f.inputs.map(i => i.type), accountScope === clip.accountScope ? ['audio', 'audio', 'commit'] : []);
      if (accountScope !== clip.accountScope) {
        assert.equal(f.states.at(-1)?.phase, 'failed');
        assert.equal(f.states.at(-1)?.rejectedReviewId, clip.reviewId);
      } else {
        f.send({ type: 'error', message: 'after commit' });
        assert.equal(f.states.at(-1)?.rejectedReviewId, undefined);
      }
      await f.controller.stop();
    }
  }
});

test('isolated GLM and Qwen native replies require explicit isolation and never reopen the mic', async () => {
  for (const model of ['glm-realtime', 'qwen3.8-omni-flash-realtime']) {
    for (const isolated of [false, true]) {
      const f = setup();
      const turn = { ...recordedTurn(), isolated: true, model };
      const data = new DataView(turn.wav.buffer, turn.wav.byteOffset, turn.wav.byteLength);
      data.setUint32(24, 16_000, true);
      data.setUint32(28, 32_000, true);
      const config = audioConfigurationDefaults();
      config.conversation.mode = 'realtime';
      config.conversation.cloud = { binding: 'explicit_profile', profileId: turn.profileId, modelId: model };
      await f.controller.start(config, undefined, f.runtime, turn);
      f.send({ ...ready, isolated, model, requestedProfileId: turn.profileId, profileId: 'account.fixture',
        accountScope: turn.accountScope, inputFormat: { ...ready.inputFormat, sampleRateHz: 16_000 } });
      if (isolated) {
        assert.deepEqual(f.inputs.map(i => i.type), ['audio', 'audio', 'commit']);
        f.send(delta);
        f.send({ type: 'turn_completed' });
        await tick();
        assert.deepEqual(f.played, [delta.audioBase64]);
        f.playback.resolve({ type: 'playback_completed', duration_ms: 20 });
        await tick(); await tick();
        assert.equal(f.inputs.at(-1)?.type, 'playback_completed');
        assert.equal(f.controller.sessionId, undefined);
      } else {
        await tick();
        assert.deepEqual(f.inputs, []);
      }
      assert.equal(f.captures(), 0);
      await f.controller.stop();
    }
  }
});

test('changing the voice recipient preserves the reviewed clip and negotiates PCM geometry', () => {
  const original = new Uint8Array(recordedTurn().wav);
  const before = original.slice();
  const down = voiceReplyWave(original, 'glm-realtime');
  assert.deepEqual(checkedClip(down), { rate: 16000, frames: 16006 });
  assert.deepEqual(checkedClip(voiceReplyWave(down, 'gpt-realtime-2.1')), { rate: 24000, frames: 24009 });
  assert.equal(voiceReplyWave(down, 'qwen3.8-omni-flash-realtime'), down);
  assert.deepEqual(original, before);
  assert.throws(() => voiceReplyWave(original.slice(1), 'glm-realtime'));
});

test('ordinary Chat voice binds the reviewed question without starting a microphone', async () => {
  for (const model of ['gpt-audio-1.5', 'glm-4-voice', 'qwen3.5-omni-plus']) {
    const f = setup();
    const turn = { ...recordedTurn(), isolated: true, chatVoice: true, model, question: 'describe',
      wav: voiceReplyWave(new Uint8Array(recordedTurn().wav), model) };
    const config = audioConfigurationDefaults();
    config.conversation.cloud = { binding: 'explicit_profile', profileId: turn.profileId, modelId: model };
    assert.ok(isRecordedTurn(turn));
    assert.ok(!isRecordedTurn({ ...turn, model: 'deepseek-chat' }));
    await f.controller.start(config, undefined, f.runtime, turn);
    assert.equal(f.starts[0].interaction, 'chat_voice');
    assert.equal(f.starts[0].question, 'describe');
    f.send({ ...ready, model, isolated: true, requestedProfileId: turn.profileId, accountScope: turn.accountScope,
      inputFormat: { ...ready.inputFormat, sampleRateHz: 16000 } });
    assert.deepEqual(f.inputs.map(i => i.type), ['audio', 'audio', 'commit']);
    f.send(delta); f.send({type: 'turn_completed'});
    f.playback.resolve({ type: 'playback_completed', duration_ms: 20 });
    await tick(); await tick();
    assert.equal(f.captures(), 0);
    assert.deepEqual(f.played, ['AAA=']);
    await f.controller.stop();
  }
});

test('continuous playback waits for the pinned microphone and combines small frames without a turn commit', async () => {
  const started = deferred<any>();
  const f = setup({ startCapture: () => started.promise });
  const config = audioConfigurationDefaults();
  config.conversation.mode = 'realtime';
  config.conversation.interaction = 'interruptible';
  config.conversation.cloud = { binding: 'explicit_profile', profileId: 'openai-chatgpt', modelId: 'gpt-live-1.1-codex' };
  await f.controller.start(config);
  const live = { ...ready, continuousAudio: true, isolated: true, requestedProfileId: 'openai-chatgpt', model: 'gpt-live-1.1-codex' };
  f.send(live); f.send(delta);
  f.send({ ...delta, audioBase64: 'AQI=' }); f.send({ ...delta, audioBase64: 'AwQ=' });
  assert.equal(f.captures(), 1);
  assert.deepEqual(f.played, []);
  assert.equal(f.states.some(s => s.phase === 'speaking'), false);
  started.resolve({ type: 'recording_started', handle: 'microphone' });
  await tick();
  assert.deepEqual(f.played, ['AQIDBA==']);
  assert.equal(f.states.at(-1)?.phase, 'speaking');
  f.capture(chunk); await f.controller.commit();
  assert.deepEqual(f.inputs.map(i => i.type), ['audio']);
  f.playback.resolve({ type: 'playback_completed', duration_ms: 20 });
  await tick(); await tick();
  assert.equal(f.captures(), 1);
  assert.equal(f.states.at(-1)?.phase, 'listening');
  await f.controller.stop();
  assert.equal(f.stops(), 1);
});

test('a different negotiated profile or model cannot start capture or change the explicit preference', async () => {
  for (const mismatch of [{ model: 'gpt-realtime-2.1' }, { requestedProfileId: 'openai' }, { isolated: false }]) {
    const f = setup(); const config = audioConfigurationDefaults();
    config.conversation.mode = 'realtime';
    config.conversation.interaction = 'interruptible';
    config.conversation.cloud = { binding: 'explicit_profile', profileId: 'gemini', modelId: 'gemini-live-duplex-1' };
    await f.controller.start(config);
    f.send({ ...ready, continuousAudio: true, isolated: true, model: 'gemini-live-duplex-1', requestedProfileId: 'gemini', ...mismatch });
    await tick(); await tick();
    assert.equal(f.captures(), 0);
    assert.equal(f.states.at(-1)?.phase, 'failed');
    assert.equal(f.starts.length, 1);
    assert.deepEqual(f.starts[0].cloud, config.conversation.cloud);
  }
});

test('continuous silence cannot fill the playback queue while a native play request is pending', async () => {
  const f = setup();
  const config = audioConfigurationDefaults();
  config.conversation.interaction = 'interruptible';
  await f.controller.start(config);
  f.send({ ...ready, continuousAudio: true, isolated: true });
  await tick();
  const silent = { ...delta, audioBase64: Buffer.alloc(960, Buffer.from([1, 0, 255, 255])).toString('base64') };
  f.send(silent);
  f.send({ ...delta, audioBase64: Buffer.alloc(960, Buffer.from([2, 0, 254, 255])).toString('base64') });
  assert.equal(f.played.length, 0);
  assert.equal(f.diagnostics.some(d => d.stage === 'reply_audio'), false);
  f.send({ ...delta, audioBase64: 'AQI=' });
  for (let i = 0; i < 180; ++i) f.send(silent);
  assert.equal(f.controller.pendingPlayback.durationMs, 200);
  assert.equal(f.states.filter(s => s.phase === 'speaking').length, 1);
  f.capture(chunk);
  assert.equal(f.inputs[0].type, 'audio');
  f.send({ ...delta, audioBase64: 'AwQ=' });
  f.playback.resolve({ type: 'playback_completed', duration_ms: 20 });
  await tick(); await tick();
  assert.equal(f.played.at(-1), 'AwQ=');
  assert.equal(f.states.at(-1)?.phase, 'listening');
  assert.equal(f.stops(), 0);
  await f.controller.stop();
});

test('continuous interruption ignores silence while the aborted playback settles and plays the next reply', async () => {
  const f = setup();
  const config = audioConfigurationDefaults();
  config.conversation.interaction = 'interruptible';
  await f.controller.start(config);
  f.send({ ...ready, continuousAudio: true, isolated: true });
  await tick();
  const silent = { ...delta, audioBase64: Buffer.alloc(960, Buffer.from([1, 0, 255, 255])).toString('base64') };
  f.send({ ...delta, audioBase64: 'AQI=' });
  f.send({ ...delta, audioBase64: Buffer.alloc(24_000).toString('base64') });
  assert.ok(f.controller.pendingPlayback.durationMs <= 200);
  f.send({ type: 'interrupted' });
  for (let i = 0; i < 20; ++i) f.send(silent);
  assert.equal(f.controller.pendingPlayback.chunks, 0);
  assert.equal(f.states.at(-1)?.phase, 'listening');
  f.send({ ...delta, audioBase64: 'AwQ=' });
  f.playback.resolve({ type: 'playback_completed', duration_ms: 20 });
  await tick();
  assert.deepEqual(f.played, ['AQI=', 'AwQ=']);
  assert.equal(f.diagnostics.filter(d => d.stage === 'reply_played').length, 1);
  assert.equal(f.captures(), 1);
  assert.equal(f.stops(), 0);
  await f.controller.stop();
});

test('continuous diagnostics distinguish forwarded microphone data and speech-level signal without gating silence', async () => {
  const f = setup();
  const config = audioConfigurationDefaults();
  config.conversation.interaction = 'interruptible';
  const quiet = Buffer.alloc(960, Buffer.from([1, 0, 255, 255]));
  const impulse = Buffer.from(quiet);
  impulse.writeInt16LE(4096);
  const signal = Buffer.alloc(960, Buffer.from([0, 2, 0, 254]));
  for (let call = 1; call <= 2; ++call) {
    await f.controller.start(config);
    f.send({ ...ready, continuousAudio: true, isolated: true });
    await tick();
    f.capture({ ...chunk, owner: { kind: 'session', id: 'other' }, pcmBase64: signal.toString('base64') });
    f.capture({ ...chunk, pcmBase64: quiet.toString('base64') });
    f.capture({ ...chunk, sequence: 1, pcmBase64: impulse.toString('base64') });
    assert.equal(f.diagnostics.at(-1)?.stage, 'input_audio');
    for (const sequence of [2, 3]) f.capture({ ...chunk, sequence, pcmBase64: signal.toString('base64') });
    assert.equal(f.inputs.length, 4 * call);
    assert.deepEqual(f.diagnostics.filter(d => d.stage.startsWith('input_')).map(d => d.stage),
      Array(call).fill(['input_audio', 'input_signal']).flat());
    await f.controller.stop();
  }
  assert.doesNotMatch(JSON.stringify(f.diagnostics), /sessionId|account|operationId|pcmBase64|identity|sequence|rms/i);
});

test('an interruptible greeting waits for the microphone handle even on a turn-oriented provider', async () => {
  const started = deferred<any>();
  const f = setup({ startCapture: () => started.promise });
  const config = audioConfigurationDefaults();
  config.conversation.interaction = 'interruptible';
  await f.controller.start(config);
  f.send(ready);
  f.send({ ...delta, audioBase64: 'AQI=' });
  assert.deepEqual(f.played, []);
  started.resolve({ type: 'recording_started', handle: 'admitted' });
  await tick();
  assert.deepEqual(f.played, ['AQI=']);
  f.playback.resolve({ type: 'playback_completed', duration_ms: 20 });
  await f.controller.stop();
  assert.equal(f.stops(), 1);
});

test('realtime provider errors expose only fixed reasons and stale events cannot fail a new call', async () => {
  for (const [kind, reason] of [
    ['realtime_configuration', 'configuration'], ['realtime_connection', 'connection'], ['timeout', 'timeout'],
    ['needs_configuration', 'account'], ['all_accounts_unavailable', 'account'], ['stale_session', 'session'],
    ['realtime_session', 'session'], ['unsupported', 'configuration'], ['busy', 'busy'],
    ['provider_error', 'provider'], ['unavailable', 'provider'], ['secret-kind', 'provider'],
  ] as const) {
    const f = setup();
    await f.controller.start(audioConfigurationDefaults());
    f.send({ type: 'error', kind, operationId: 'old', message: 'secret-message' });
    assert.equal(f.controller.sessionId, 's');
    f.send({ type: 'error', kind, message: 'secret-message' });
    await tick();
    assert.equal(f.controller.sessionId, undefined);
    assert.equal(f.captures(), 0);
    assert.equal(f.states.at(-1)?.phase, 'failed');
    assert.equal(f.states.at(-1)?.detail, 'realtime_audio/' + reason);
    assert.deepEqual(f.diagnostics.filter(d => d.stage === 'failed'), [{ stage: 'failed', reason }]);
    assert.doesNotMatch(JSON.stringify([f.states, f.diagnostics]), /secret-/);
  }
});

test('realtime diagnostics record the first non-silent reply once and close only after device release', async () => {
  const closing = deferred<void>();
  const f = setup({ stopCapture: () => closing.promise });
  const config = audioConfigurationDefaults();
  config.conversation.mode = 'realtime';
  config.conversation.interaction = 'interruptible';
  await f.controller.start(config);
  f.send({ ...ready, continuousAudio: true, isolated: true });
  await tick();
  f.send(delta);
  assert.deepEqual(f.diagnostics.map(d => d.stage), ['connecting', 'session_ready', 'capture_started']);
  f.send({ ...delta, audioBase64: 'AQI=' });
  f.send({ ...delta, audioBase64: 'AwQ=' });
  assert.equal(f.diagnostics.at(-1)?.stage, 'reply_audio');
  f.playback.resolve({ type: 'playback_completed', duration_ms: 20 });
  await tick();
  const stop = f.controller.stop();
  await tick();
  assert.equal(f.diagnostics.at(-1)?.stage, 'reply_played');
  closing.resolve();
  await stop;
  assert.deepEqual(f.diagnostics.map(d => d.stage), ['connecting', 'session_ready', 'capture_started', 'reply_audio', 'reply_played', 'closed']);
  assert.doesNotMatch(JSON.stringify(f.diagnostics), /AQI=|AwQ=|audioBase64|sessionId|account|operationId/);
});

test('a synchronous bridge failure releases the session and sanitizes the IPC rejection', async () => {
  const f = setup();
  f.runtime.startRealtimeAudio = () => { throw new Error('private-bridge-error'); };
  await assert.rejects(f.controller.start(audioConfigurationDefaults()), { message: 'realtime_audio/session' });
  assert.equal(f.controller.sessionId, undefined);
  assert.deepEqual(f.diagnostics.map(d => d.stage), ['connecting', 'failed', 'closed']);
  assert.doesNotMatch(JSON.stringify([f.states, f.diagnostics]), /private-/);
});

const pinnedScope = '{"store_scope":"store","account_id":"chosen","identity_generation":2}';
const admitted = { kind: 'realtime' as const, configurationRevision: 4, sessionId: 's', profileId: 'openai-chatgpt',
  providerId: 'openai', modelId: 'gpt-live-1.1-codex', accountScope: pinnedScope };
const negotiated = { ...ready, requestedProfileId: admitted.profileId, model: admitted.modelId,
  profileId: 'account.chosen', accountScope: '{"identity_generation":2,"account_id":"chosen","store_scope":"store"}' };

test('live follow-session checks the probed logical profile, account and default model before capture', async () => {
  for (const [mismatch, reason] of [
    [{ requestedProfileId: 'openai' }, 'session'],
    [{ model: 'gpt-live-1.2' }, 'configuration'],
    [{ accountScope: undefined }, 'session'],
    [{ accountScope: 'unbound' }, 'session'],
    [{ accountScope: pinnedScope.replace('chosen', 'other') }, 'session'],
    [{ accountScope: pinnedScope.replace(':2}', ':3}') }, 'session'],
    [{ accountScope: pinnedScope.replace('"store"', '"other"') }, 'session'],
  ] as const) {
    const f = setup();
    const config = audioConfigurationDefaults();
    config.conversation.mode = 'realtime';
    assert.equal(config.conversation.cloud.modelId, null);
    let stops = 0;
    f.runtime.stopRealtimeAudio = () => { stops++; };
    await f.controller.start(config, admitted);
    f.send({ ...negotiated, ...mismatch });
    await tick();
    assert.equal(f.captures(), 0);
    assert.equal(stops, 1);
    assert.equal(f.controller.sessionId, undefined);
    assert.equal(f.states.at(-1)?.detail, 'realtime_audio/' + reason);
    assert.equal(f.usage.length, 0);
  }
});

test('live admission accepts managed logical or concrete profiles and ignores unbound or explicit chat scopes', async () => {
  for (const [profileId, accountScope, explicit] of [
    [admitted.profileId, pinnedScope, false],
    ['account.chosen', pinnedScope, false],
    [admitted.profileId, 'unbound', false],
    [admitted.profileId, 'different-chat-scope', true],
  ] as const) {
    const f = setup();
    const config = audioConfigurationDefaults();
    config.conversation.mode = 'realtime';
    if (explicit) config.conversation.cloud = { binding: 'explicit_profile', profileId, modelId: null };
    await f.controller.start(config, { ...admitted, accountScope, profileId });
    f.send({ ...negotiated, sessionId: 'old-session', model: 'incorrect' });
    f.send(negotiated);
    await tick();
    assert.equal(f.captures(), 1);
    assert.equal(f.states.at(-1)?.phase, 'listening');
    const operationId = f.starts[0].operationId;
    f.send({ type: 'usage', usageContext: { operationId, profileId: 'account.chosen', providerId: 'reported' } });
    assert.equal(f.usage[0].metadata.providerId, 'reported');
    assert.equal(f.usage[0].metadata.modelId, null);
    assert.equal('accountScope' in f.usage[0].metadata, false);
    await f.controller.stop();
  }
});

test('error with an exact close receipt releases the realtime owner exactly once, even across repeated stop', async () => {
  for (const confirmed of [true, false]) {
    const closed = deferred<void>();
    let releases = 0;
    const f = setup({ retainRuntime: () => () => { releases++; }, stopCapture: async () => {
      throw new MediaCaptureStopError('recording failed', confirmed, closed.promise);
    } });
    await f.controller.start(audioConfigurationDefaults()); f.send(ready); await tick();
    await assert.rejects(f.controller.stop(), /recording failed/);
    assert.equal(releases, confirmed ? 1 : 0);
    closed.resolve(); await tick();
    await f.controller.stop();
    assert.equal(releases, 1);
    assert.equal(f.stops(), 1);
  }
});

test('played PCM buffers are released while remaining packets stay queued', () => {
  const f = setup();
  const c = f.controller as any;
  c.queue = [1, 2, 3].map(id => ({ data: Buffer.from([id, 0]), bytes: 2, sampleRateHz: 24000 }));
  assert.equal(c.dequeuePlayback().data[0], 1);
  assert.equal(c.queue[0], undefined);
  assert.equal(c.dequeuePlayback().data[0], 2);
  assert.equal(c.dequeuePlayback().data[0], 3);
  assert.equal(c.queue.length, 0);
});


test('a realtime quota event is visible before delayed device close and cannot be overwritten by it', async () => {
  const gate = deferred<void>();
  let releases = 0;
  const f = setup({ stopCapture: () => gate.promise, retainRuntime: () => () => { releases++; } });
  await f.controller.start(audioConfigurationDefaults());
  f.send(ready); await tick();
  f.send({ type: 'error', reasonCode: 'quota_exhausted', message: 'private diagnostic' });
  assert.equal(f.states.at(-1)?.phase, 'failed');
  assert.equal(f.states.at(-1)?.detail, 'Cloud audio quota exhausted');
  assert.equal(releases, 0);
  gate.resolve(); await tick();
  assert.equal(releases, 1);
  assert.equal(f.states.at(-1)?.phase, 'failed');
});

test('account changes during teardown revoke the pending realtime start', async () => {
  const gate = deferred<void>();
  const f = setup({ stopCapture: () => gate.promise });
  await f.controller.start(audioConfigurationDefaults()); f.send(ready); await tick();
  let current = true;
  const replacement = f.controller.start(audioConfigurationDefaults(), undefined, f.runtime, undefined, () => current);
  await tick();
  current = false;
  gate.resolve();
  await assert.rejects(replacement, /context changed/);
  assert.equal(f.starts.length, 1);
  assert.equal(f.captures(), 1);
});

test('realtime readiness and reply waits are bounded but long listening stays active', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = setup();
  await f.controller.start(audioConfigurationDefaults());
  t.mock.timers.tick(120_000);
  assert.equal(f.states.at(-1)?.detail, 'realtime_audio/timeout');
  assert.equal(f.controller.sessionId, undefined);
  await f.controller.start(audioConfigurationDefaults());
  f.send(ready); await tick();
  t.mock.timers.tick(600_000);
  assert.equal(f.states.at(-1)?.phase, 'listening');
  await f.controller.commit();
  t.mock.timers.tick(120_000);
  assert.equal(f.states.at(-1)?.detail, 'realtime_audio/timeout');
  assert.equal(f.stops(), 1);
  assert.equal(f.controller.sessionId, undefined);
});

test('a disconnected operation cannot close its replacement and a rejected commit releases the owner', async () => {
  const f = setup();
  const starts: Array<() => void> = [];
  const send = f.runtime.startRealtimeAudio;
  f.runtime.startRealtimeAudio = (json, disconnected) => { starts.push(disconnected!); send(json); };
  await f.controller.start(audioConfigurationDefaults());
  await f.controller.start(audioConfigurationDefaults());
  starts[0]();
  f.send(ready); await tick();
  assert.equal(f.states.at(-1)?.phase, 'listening');
  f.runtime.realtimeAudioInput = () => { throw new Error('private-connection-error'); };
  await assert.rejects(f.controller.commit(), { message: 'realtime_audio/connection' });
  starts[1]();
  assert.equal(f.states.filter(state => state.phase === 'failed').length, 1);
  assert.equal(f.controller.sessionId, undefined);
  assert.equal(f.stops(), 1);
  assert.doesNotMatch(JSON.stringify(f.states), /private-connection-error/);
});

test('failed provider turns stop without a playback acknowledgement or a second capture', async () => {
  for (const [reasonCode, detail] of [
    ['quota_exhausted', 'Cloud audio quota exhausted'],
    ['rate_limited', 'Cloud audio is rate limited'],
    ['needs_auth', 'Cloud audio authentication failed'],
    [undefined, 'realtime_audio/provider'],
  ] as const) {
    const f = setup();
    await f.controller.start(audioConfigurationDefaults());
    f.send(ready); await tick();
    await f.controller.commit();
    const failure = { type: 'turn_completed', status: 'failed', reasonCode, message: 'private diagnostic' };
    f.send({ ...failure, operationId: 'previous' });
    assert.equal(f.states.at(-1)?.phase, 'thinking');
    f.send(failure);
    assert.equal(f.states.at(-1)?.detail, detail);
    f.send({ type: 'agent_turn_completed' });
    f.send({ type: 'closed' });
    await tick();
    assert.equal(f.states.at(-1)?.phase, 'failed');
    assert.equal(f.states.at(-1)?.detail, detail);
    assert.deepEqual(f.inputs.map(i => i.type), ['commit']);
    assert.equal(f.captures(), 1);
    assert.equal(f.controller.sessionId, undefined);
  }
});
