import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { browserAudio } from '../../../packages/teams/audio-interaction';
import { CaptureCleanupRequired, openCallMicrophone } from '../../../packages/teams/call-microphone';
import { DirectVoiceCall, type CallState, type CallTask, type DirectVoicePort, type VoiceReply } from '../../../packages/teams/direct-voice';
import { directBotPort, knownPlaybackWarning } from '../src/renderer/audio/directBotCall';
import { audioAccountMessages, type AudioAccountIssue } from '../src/shared/audioAccountIssue';
import { tr } from '../src/renderer/i18n/locale';
import { defaultBotVoice } from '../src/shared/botVoice';
import { defaultNativeAudioSnapshot } from '../src/shared/nativeAudio';
import { audioConfigurationDefaults } from '../src/shared/generatedAudioConfiguration';
import { BotSpeechGrants } from '../../../packages/teams/speech-grants';
import { isMemberExecutionCommand } from '../../../packages/teams/execution-validation';

function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>(complete => { resolve = complete; });
  return { promise, resolve };
}

function fixture(overrides: Partial<DirectVoicePort> = {}, duplex = true) {
  const states: CallState[] = [];
  const sent: string[] = [];
  const counts = { muted: false, close: 0, allow: 0, open: 0, transcribe: 0, release: 0, off: 0, stopTask: 0, stopSpeech: 0, play: 0 };
  let input!: (samples: Int16Array) => void, lost!: () => void;
  let result!: (reply?: VoiceReply) => void, stage!: (stage: 'thinking' | 'approval') => void;
  const port: DirectVoicePort = {
    current: () => true,
    allow: async () => { counts.allow++; return true; },
    async open(_signal, frames, disconnect) {
      counts.open++; input = frames; lost = disconnect;
      return { duplex, mute: value => { counts.muted = value; }, close: async () => { counts.close++; } };
    },
    recognize: async () => { counts.transcribe++; return 'temporary speech'; },
    release: async () => { counts.release++; },
    async submit(text, id) {
      sent.push(text);
      return {
        id,
        observe(update, receive) { stage = update; result = receive; return () => { counts.off++; }; },
        async cancel() { counts.stopTask++; },
      } satisfies CallTask;
    },
    ...overrides,
  };
  const call = new DirectVoiceCall(port, s => states.push(s));
  const frames = (number: number, value: number) => { for (let i = 0; i < number; i++) input(new Int16Array(320).fill(value)); };
  const say = async () => { frames(18, 3200); frames(34, 0); await setImmediate(); };
  const playback = deferred<void>();
  return { call, states, sent, counts, frames, say, port, lost: () => lost(), result: (v?: VoiceReply) => result(v),
    approve: () => stage('approval'), speak: () => result({ text: 'final', play: () => {
      counts.play++; return { done: playback.promise, stop: async () => { counts.stopSpeech++; playback.resolve(); } };
    } }) };
}

test('speech is temporary until confirmed, barge-in stops only output, hanging up never cancels the background task', async () => {
  const f = fixture();
  await f.call.start();
  f.call.mute(true);
  await f.say();
  assert.equal(f.counts.transcribe, 0);
  f.call.mute(false);
  await f.say();
  assert.equal(f.call.snapshot.phase, 'review');
  assert.deepEqual(f.sent, []);
  await Promise.all([f.call.confirm('user edit'), f.call.confirm('duplicate')]);
  f.approve(); assert.equal(f.call.snapshot.task, 'approval');
  f.speak(); assert.equal(f.call.snapshot.phase, 'speaking');
  f.frames(3, 2000);
  assert.equal(f.counts.stopSpeech, 0);
  f.frames(1, 2000);
  await setImmediate();
  assert.equal(f.counts.stopSpeech, 1);
  assert.equal(f.call.snapshot.phase, 'capturing');
  f.frames(10, 2400); f.frames(35, 0); await setImmediate();
  await f.call.confirm('continue in background');
  await Promise.all([f.call.hangup(), f.call.hangup()]);
  f.speak();
  assert.equal(f.counts.stopTask, 0);
  assert.equal(f.counts.play, 1);
  assert.equal(f.counts.close, 1);
  assert.equal(f.counts.release, 1);
  assert.equal(f.counts.off, 2);
  assert.equal(f.call.snapshot.phase, 'ended');
  assert.equal(f.call.snapshot.draft, '');
  assert.deepEqual(f.sent, ['user edit', 'continue in background']);
});

test('without verified echo cancellation only tap interrupts and late playback never overtakes the next request', async () => {
  const f = fixture({}, false);
  await f.call.start(); await f.say(); await f.call.confirm('one'); f.speak();
  await f.say();
  assert.equal(f.call.snapshot.phase, 'speaking');
  assert.equal(f.counts.transcribe, 1);
  await f.call.interrupt();
  await f.say(); await f.call.confirm('two');
  f.frames(8, 2400); f.speak();
  assert.equal(f.counts.play, 1);
  assert.equal(f.counts.stopSpeech, 1);
  await f.call.hangup();
});

test('cancellation is a separate explicit action with no premature success and no duplicate stop', async () => {
  const f = fixture();
  await f.call.start(); await f.say(); await f.call.confirm('work');
  await Promise.all([f.call.stopTask(), f.call.stopTask()]);
  assert.equal(f.counts.stopTask, 1);
  assert.equal(f.call.snapshot.task, 'stopping');
  f.speak(); assert.equal(f.counts.play, 0);
  assert.equal(f.call.snapshot.task, 'idle');
  assert.equal(f.counts.close, 0);
  await f.call.hangup();
});

test('a missing stop receipt becomes unknown and never replays the late answer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  await f.call.start(); await f.say(); await f.call.confirm('confirmed');
  await f.call.stopTask();
  t.mock.timers.tick(15001);
  assert.equal(f.call.snapshot.task, 'unknown');
  assert.equal(f.call.snapshot.issue, 'stop');
  f.approve();
  assert.equal(f.call.snapshot.task, 'unknown');
  f.speak();
  assert.equal(f.counts.play, 0);
  await f.call.hangup();
});

test('permission denial, device or focus loss, hanging up during recognition and stale accounts fail closed', async () => {
  const denied = fixture({ allow: async () => false });
  await denied.call.start();
  assert.equal(denied.counts.open, 0);
  assert.equal(denied.call.snapshot.issue, 'permission');
  const pending = deferred<string>();
  const f = fixture({ recognize: () => pending.promise });
  await f.call.start(); await f.say();
  f.lost(); await setImmediate();
  pending.resolve('late'); await setImmediate();
  assert.equal(f.call.snapshot.draft, '');
  assert.equal(f.call.snapshot.phase, 'ended');
  assert.equal(f.counts.close, 1);
  let active = true;
  const old = fixture({ current: () => active });
  await old.call.start(); await old.say(); active = false;
  await old.call.confirm('must not send'); await setImmediate();
  assert.equal(old.sent.length, 0);
  assert.equal(old.call.snapshot.phase, 'ended');
});

test('a partial microphone open requires a verified close even when permission fails', async () => {
  let blocked = true;
  const f = fixture({ async open() {
    throw new CaptureCleanupRequired(async () => { if (blocked) throw new Error('track still live'); });
  } });
  await f.call.start();
  assert.equal(f.call.snapshot.phase,'unconfirmed');
  blocked = false;
  await f.call.hangup();
  assert.equal(f.call.snapshot.phase,'ended');
});

test('a late permission grant cannot resurrect a call and cleanup failures stay visible until release succeeds', async () => {
  const pending = deferred<Awaited<ReturnType<DirectVoicePort['open']>>>();
  let closes = 0;
  const f = fixture({ open: () => pending.promise });
  const started = f.call.start(); await setImmediate();
  const closing = f.call.hangup();
  assert.equal(f.call.snapshot.phase, 'stopping');
  pending.resolve({ duplex: false, mute() {}, async close() { if (++closes === 1) throw new Error(); } });
  await Promise.all([started, closing]);
  assert.equal(f.call.snapshot.phase, 'unconfirmed');
  await f.call.hangup();
  assert.equal(closes, 2);
  assert.equal(f.call.snapshot.phase, 'ended');
  assert.ok(!f.states.some(s => s.phase === 'listening'));
});

test('personal call uses a real scoped transcription grant, the existing tracked Bot prompt and its independent playback lease', async () => {
  const grants = new BotSpeechGrants();
  const inputs: string[] = [];
  const snapshot = defaultNativeAudioSnapshot();
  snapshot.capabilities = { service_epoch: 1, support_revision: 1, supported_operations: ['speak'], readiness: [], max_payload_bytes: 4096 };
  snapshot.voices = [{ id: 'system:sim', source: 'system', languageTag: 'en', label: 'test', familyId: 'sim' }];
  let publish!: (message: unknown) => void;
  let cancels = 0, stops = 0;
  const playback = deferred<any>();
  const token = { sessionId: 'session', clientTurnId: 'token', purpose: 'composer' };
  const target = { bridge: {
    sendTrackedPrompt(text: string) { inputs.push(text); return { token, queued: Promise.resolve() }; },
    subscribeTrackedSpeech(_token: unknown, receive: typeof publish) { publish = receive; return () => {}; },
    async cancelTrackedPrompt() { cancels++; },
    audioExecute(op: any, _revision: unknown, _config: unknown, lease: any) {
      assert.equal(lease.botId, 'simulation'); assert.equal(op.text, 'approved');
      return playback.promise;
    },
    async audioCancel() { stops++; playback.resolve({ result: { type:'owner_ended' } }); },
  }, environment: () => ({ snapshot, global: audioConfigurationDefaults(), preferences: defaultBotVoice,
    owner: { sessionId: 'session', botId: 'simulation', botRevision: 1, voiceRevision: 0 } }) };
  const { port } = directBotPort(request => grants.handle(1, request, {
    scope: () => 'account', allow: async () => true, recognize: async () => 'unconfirmed input',
  }), () => target as any);
  const { open: _, ...bound } = port;
  const f = fixture(bound);
  await f.call.start(); await f.say(); await f.call.confirm('edited text'); await setImmediate();
  publish({ type:'completion', token, terminal:'turn_ended', text:'approved' });
  await setImmediate();
  assert.equal(f.call.snapshot.phase,'speaking');
  await f.say(); await f.call.hangup();
  assert.equal(stops, 1); assert.equal(cancels, 0);
  assert.deepEqual(inputs, ['edited text']);
  grants.dispose();
});

test('shared DM adapter sends only the reviewed text, observes the existing task and cancels the exact target', async () => {
  const commands: any[] = [];
  const snap = { team: { id: 'team_0001', generation: 1 }, uid: 'user', selectedConversationId: 'chat_0001',
    conversation: { kind: 'bot_dm', participants: ['user:user','shared_bot:bot_00001'] },
    messages: [], blockedBotIds: [], bots: [{ state:'published', sharedBotId:'bot_00001', permitted:true }] };
  const target = { workspace: { getSnapshot: () => snap, api: { messages: async (command: any) => {
    assert.equal(isMemberExecutionCommand(command), true); commands.push(command); return { tasks: [{ taskId:'task_0001' }] };
  } } }, teamId: snap.team.id, generation:1, conversationId:snap.selectedConversationId, botId:'bot_00001', uid:'user', tasks: [] as any[] };
  const binding = directBotPort(async () => ({ status:'allowed' }), () => target as any);
  const f = fixture({ submit:binding.port.submit, current:binding.port.current });
  await f.call.start(); await f.say(); await f.call.confirm('confirmed only');
  assert.equal(commands[0].payload.voiceTurn,true);
  assert.equal(commands[0].payload.text,'confirmed only');
  assert.ok(!JSON.stringify(commands).includes('temporary speech'));
  target.tasks.push({ taskId:'task_0001', requester:{uid:'user',generation:1}, conversationId:target.conversationId,
    sharedBotId:target.botId, state:'awaiting_approval' });
  binding.refresh(); assert.equal(f.call.snapshot.task,'approval');
  await f.call.stopTask();
  assert.deepEqual(commands[1].payload, { taskId:'task_0001' });
  snap.bots[0]!.permitted = false;
  f.frames(1,0); await setImmediate();
  assert.equal(f.call.snapshot.phase,'ended');
  assert.equal(commands.length, 2);
});

test('a published Team message survives clock skew, can skip pending speech, and never cancels completed work', async () => {
  const commands: string[] = [];
  const snap = { team: { id: 'team_0001', generation: 1 }, uid: 'user', selectedConversationId: 'chat_0001',
    conversation: { kind: 'bot_dm', participants: ['user:user','shared_bot:bot_00001'] },
    messages: [] as any[], blockedBotIds: [], bots: [{ state:'published', sharedBotId:'bot_00001', permitted:true }] };
  const target = { workspace: { getSnapshot: () => snap, api: { messages: async (command: any) => {
    commands.push(command.action); return { tasks: [{ taskId:'task_0001' }] };
  } } }, teamId: snap.team.id, generation:1, conversationId:snap.selectedConversationId, botId:'bot_00001', uid:'user', tasks: [] };
  const binding = directBotPort(async () => ({ status:'allowed' }), () => target as any);
  const f = fixture({ submit:binding.port.submit, current:binding.port.current });
  await f.call.start(); await f.say(); await f.call.confirm('approved');
  snap.messages.push({ taskId:'task_0001', text:'published', author:{kind:'shared_bot',sharedBotId:target.botId},
    voiceReply: { state:'pending', expiresAt: 1 } });
  binding.refresh(); binding.refresh();
  assert.equal(f.call.snapshot.reply, 'published');
  assert.equal(f.call.snapshot.task, 'rendering');
  await f.call.stopTask();
  await f.call.interrupt();
  assert.equal(f.call.snapshot.task, 'idle');
  snap.messages[0].voiceReply.state='ready'; binding.refresh();
  assert.deepEqual(commands, ['submit']);
  await f.call.hangup();
});

test('revocation during a call closes the microphone instead of retrying recognition on a revoked grant', async () => {
  const f = fixture({ recognize: async () => { throw new Error('ACCESS_LOST'); } });
  await f.call.start(); await f.say();
  assert.equal(f.call.snapshot.phase, 'ended');
  assert.equal(f.call.snapshot.issue, 'disconnected');
  assert.equal(f.counts.close, 1);
  assert.equal(f.counts.release, 1);
  assert.deepEqual(f.sent, []);
});

test('cancelled permission closes AudioContext immediately and guards the device until a late grant or denial', async t => {
  for (const key of ['AudioContext', 'navigator']) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key));
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const grant of [true, false]) {
    let requests = 0, closed = 0, stopped = 0, reject!: (e: Error) => void, resolve!: (s: MediaStream) => void;
    const permission = new Promise<MediaStream>((ok, fail) => { resolve = ok; reject = fail; });
    class Context extends EventTarget {
      sampleRate = 16000; state = 'suspended';
      audioWorklet = { addModule: async () => undefined };
      async close() { closed++; this.state = 'closed'; }
    }
    const devices = Object.assign(new EventTarget(), { getUserMedia() { requests++; return permission; } });
    Object.defineProperty(globalThis, 'AudioContext', { configurable: true, value: Context });
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: devices } });
    const f = fixture({ open: openCallMicrophone });
    const started = f.call.start();
    await setImmediate();
    const ending = f.call.hangup();
    await setImmediate();
    t.mock.timers.tick(60_000);
    assert.equal(f.call.snapshot.phase, 'unconfirmed');
    assert.equal(f.call.waitingForPermission, true);
    assert.equal(browserAudio.acquire(), undefined);
    assert.equal(f.counts.release, 0);
    assert.equal(closed, 1);
    assert.notEqual(f.call.snapshot.phase, 'ended');
    await assert.rejects(openCallMicrophone(new AbortController().signal, () => {}, () => {}), /CAPTURE_PENDING/);
    assert.equal(requests, 1);
    const tracks = [1,2].map(() => Object.assign(new EventTarget(), {
      readyState: 'live', enabled: true, stop() { stopped++; this.readyState = 'ended'; },
    }));
    if (grant) resolve({ getTracks: () => tracks } as unknown as MediaStream);
    else reject(new Error('permission denied'));
    await Promise.all([started, ending]);
    assert.equal(stopped, grant ? 2 : 0);
    assert.equal(browserAudio.busy, false);
    assert.equal(f.call.waitingForPermission, false);
    assert.equal(f.call.snapshot.phase, 'ended');
    assert.equal(f.counts.transcribe, 0);
    assert.equal(f.counts.release, 1);
    assert.equal(closed, 1);
  }
});

function cloudCall(options: { known?: boolean; issue?: AudioAccountIssue; preview?: 'wait' | 'early' }) {
  const grants = new BotSpeechGrants();
  const snapshot = defaultNativeAudioSnapshot();
  snapshot.capabilities = { service_epoch: 1, support_revision: 1, supported_operations: ['speak'], readiness: [], max_payload_bytes: 4096 };
  const context = { sessionId: 'session', profileId: 'openai', accountScope: 'unbound' };
  snapshot.sessionContext = context;
  snapshot.providerIssues = { speech: 'quota_exhausted' }; // Global A only.
  const global = audioConfigurationDefaults();
  global.speech.source = 'provider';
  global.speech.cloud = { binding: 'explicit_profile', profileId: 'account.A', modelId: null };
  const preferences = { version: 1, reply: 'voice', service: { source: 'provider', profileId: 'account.B', accountScope: 'unbound' } };
  const accounts = ['A', 'B'].map(accountId => ({ displayName: 'Studio ' + accountId, accountId, providerId: 'openai',
    executionBindingId: 'openai', enabled: true, identityGeneration: 1, credentialRef: { storeScope: 's' } }));
  const directory = { configRevision: 1, storeScope: 's', accounts, health: (options.known ? ['A', 'B'] : ['A']).map(accountId =>
    ({ accountId, identityGeneration: 1, status: 'quota_exhausted' })) };
  const ready = { type: 'snapshot', snapshot: { ...snapshot, providerIssues: {}, providerCapabilities: [{
    kind: 'speech', profileId: 'account.B', providerId: 'openai', readiness: 'ready', supported: true, modelIds: ['m'], defaultModelId: 'm',
  }] } };
  const pending = deferred<typeof ready>();
  const token = { sessionId: 'session', clientTurnId: 'token', purpose: 'composer' };
  const counts = { submitted: 0, previews: 0, sent: 0, stopped: 0 };
  let publish!: (event: unknown) => void;
  const target = {
    environment: () => ({ global, preferences, directory, snapshot, owner: { ...context, botId: 'simulation', botRevision: 1, voiceRevision: 0 } }),
    bridge: {
      sendTrackedPrompt() { counts.submitted++; return { token, queued: Promise.resolve() }; },
      subscribeTrackedSpeech(_token: unknown, receive: typeof publish) { publish = receive; return () => {}; },
      async cancelTrackedPrompt() {},
      async audioCancel() { counts.stopped++; },
      async audioRequest(command: any, preview: (value: unknown) => void) {
        counts.previews++;
        assert.equal(command.configuration.speech.cloud.profileId, 'account.B');
        assert.equal('text' in command, false);
        if (options.preview === 'early') preview({ ...ready.snapshot, providerIssues: { speech: 'quota_exhausted' } });
        return options.preview ? pending.promise : ready;
      },
      async audioExecute(command: any) {
        counts.sent++;
        assert.equal(command.text, 'approved');
        return { result: options.issue
          ? { type: 'failed_without_resource', error: { kind: 'unavailable', message: audioAccountMessages[options.issue] } }
          : { type: 'playback_completed' } };
      },
    },
  };
  const { port } = directBotPort(request => grants.handle(1, request, {
    scope: () => 'account', allow: async () => true, recognize: async () => 'input',
  }), () => target as any);
  const { open: _, ...bound } = port;
  const f = fixture(bound);
  const turn = async () => {
    await f.say();
    await f.call.confirm('confirmed');
    await setImmediate();
    publish({ type: 'completion', token, terminal: 'turn_ended', text: 'approved' });
    await setImmediate();
  };
  return { ...f, turn, counts, directory, warning: () => knownPlaybackWarning(target as any), finish: () => pending.resolve(ready),
    async close() { await f.call.hangup(); grants.dispose(); } };
}

test('personal calls isolate the pinned output account and never execute on known quota', async () => {
  for (const known of [true, false]) {
    const f = cloudCall({ known });
    try {
      assert.equal(f.warning(), known ? tr('desktop_flow_cloud_quota_exhausted') + ' · Studio B' : undefined);
      await f.call.start();
      await f.turn();
      assert.equal(f.counts.previews, known ? 0 : 1);
      assert.equal(f.counts.sent, known ? 0 : 1);
      assert.equal(f.call.snapshot.playbackProblem, known ? tr('desktop_flow_cloud_quota_exhausted') + ' · Studio B' : undefined);
    } finally { await f.close(); }
  }
});

test('personal call quota, authentication and rate failures survive listening and retry only speech', async () => {
  for (const issue of ['quota_exhausted', 'needs_auth', 'rate_limited'] as const) {
    const options: { issue?: AudioAccountIssue } = { issue };
    const f = cloudCall(options);
    try {
      await f.call.start();
      await f.turn();
      assert.equal(f.call.snapshot.phase, 'listening');
      assert.equal(f.call.snapshot.playbackProblem, tr('desktop_flow_cloud_' + issue) + ' · Studio B');
      await f.turn();
      assert.equal(f.counts.sent, 1);
      options.issue = undefined;
      await f.call.retryPlayback();
      assert.equal(f.counts.submitted, 2);
      assert.equal(f.counts.sent, 2);
      assert.equal(f.call.snapshot.playbackProblem, undefined);
    } finally { await f.close(); }
  }
});

test('personal calls reject early before final preview and fence cancellation and credential changes', async () => {
  for (const scenario of ['early', 'cancel', 'switch', 'sibling'] as const) {
    const f = cloudCall({ preview: scenario === 'early' ? 'early' : 'wait' });
    try {
      await f.call.start();
      await f.turn();
      if (scenario === 'early') assert.equal(f.call.snapshot.playbackProblem, tr('desktop_flow_cloud_quota_exhausted') + ' · Studio B');
      if (scenario === 'cancel') await f.call.interrupt();
      if (scenario === 'switch') f.directory.accounts[1].identityGeneration++;
      if (scenario === 'sibling') f.directory.health = [];
      f.finish();
      await setImmediate();
      assert.equal(f.counts.sent, scenario === 'sibling' ? 1 : 0);
      assert.equal(f.counts.stopped, 0);
    } finally { await f.close(); }
  }
});
