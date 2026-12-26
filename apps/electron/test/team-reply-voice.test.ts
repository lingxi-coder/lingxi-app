import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { audioConfigurationDefaults } from '../src/shared/generatedAudioConfiguration.js';
import { defaultNativeAudioSnapshot } from '../src/shared/nativeAudio.js';
import { defaultBotVoice, type BotVoice } from '../src/shared/botVoice.js';
import { localTeamVoice, teamVoiceWave, TeamVoiceQueue, type TeamVoiceHost, type VoiceWork } from '../src/main/teams/replyVoice.js';

const sample = Buffer.alloc(4800);
for (let i = 0; i < sample.length; i += 2) sample.writeInt16LE(Math.round(18000 * Math.sin(i / 20)), i);
const pcm = sample.toString('base64');
const preset = 'a'.repeat(64);
const version = 'b'.repeat(64);

test('helper mono PCM becomes a canonical Team voice message without silently clipping long or corrupt input', async () => {
  const wav = Buffer.from(await teamVoiceWave(pcm, 24000), 'base64');
  assert.equal(wav.length, 44 + 3200);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.readUInt32LE(40), 3200);
  assert.ok(wav.readInt16LE(46) > 0);
  for (const bad of ['', pcm + '!', 'YQ==', Buffer.alloc(60 * 32000 + 2).toString('base64')]) {
    await assert.rejects(teamVoiceWave(bad, 16000));
  }
  for (const bad of [NaN, 44100.5, 7999, 48001]) await assert.rejects(teamVoiceWave(pcm, bad));
});

test('16 kHz Bot playback preserves every signed PCM16 value through WAV conversion', async () => {
  const input = Buffer.alloc(65536 * 2);
  for (let i = 0; i < 65536; i++) input.writeInt16LE(i - 32768, i * 2);
  const wave = Buffer.from(await teamVoiceWave(input.toString('base64'), 16000), 'base64');
  assert.deepEqual(wave.subarray(44), input);
});

function localFixture() {
  const global = audioConfigurationDefaults();
  const snapshot = defaultNativeAudioSnapshot();
  const settings = { global, voice: { ...defaultBotVoice } as BotVoice };
  const operations: unknown[] = [];
  const host = localTeamVoice({
    getSnapshot: () => snapshot,
    cancelUiAudioOperations: async () => {},
    async executeUiAudioOperation(operation, owner, _revision, _config, credentials) {
      operations.push(operation);
      assert.match(owner, /^team-synthesis-/);
      assert.deepEqual(credentials, {});
      return { snapshot, result: { type: 'synthesized', pcm_base64: pcm, sample_rate_hz: 24000 } };
    },
  }, id => id === 'bot' ? settings : undefined);
  return { settings, snapshot, operations, host };
}

test('Team voice inherits follow, uses synthesize only, changes preference with Bot, never borrows a cloud session', async () => {
  const { settings, operations, host } = localFixture();
  assert.equal(host.preference('missing', 'voice_message'), undefined);
  assert.equal(host.preference('bot', 'text'), undefined);
  const request = host.preference('bot', 'voice_message')!;
  assert.equal(request.mode, 'follow');
  const signal = new AbortController().signal;
  await host.synthesize('bot', request.preset, 'approved words', signal);
  assert.deepEqual(operations.map(op => (op as { type: string }).type), ['synthesize']);
  settings.voice = { ...defaultBotVoice, reply: 'voice' };
  assert.equal(host.preference('bot', 'text')?.mode, 'voice');
  await assert.rejects(host.synthesize('bot', request.preset, 'stale', signal), /PRESET_CHANGED/);
  settings.voice.reply = 'text';
  assert.equal(host.preference('bot', 'voice_message'), undefined);
  settings.voice = { ...defaultBotVoice, service: { source: 'provider', profileId: 'fake', accountScope: 'simulation' } };
  assert.equal(host.preference('bot', 'voice_message'), undefined);
  settings.voice = { ...defaultBotVoice };
  settings.global.speech.source = 'provider';
  assert.equal(host.preference('bot', 'voice_message'), undefined);
  assert.equal(operations.length, 1);
});

test('an unavailable pinned voice, network-only voice or mismatched offline model cannot fall back to another voice', async () => {
  const { settings, operations, host, snapshot } = localFixture();
  const speak = () => host.synthesize('bot', host.preference('bot', 'voice_message')!.preset, 'message', new AbortController().signal);
  settings.voice = { ...defaultBotVoice, service: { source: 'system' }, voice: { source: 'system', id: 'local-test' } };
  await assert.rejects(speak(), /UNAVAILABLE/);
  snapshot.voices.push({ id: 'system:local-test', label: 'test', languageTag: 'en', familyId: 'test', source: 'system', networkRequired: true });
  await assert.rejects(speak(), /UNAVAILABLE/);
  snapshot.voices[0]!.networkRequired = false;
  await speak();
  settings.voice.voice = { source: 'offline', modelId: 'a', id: 'sim' };
  assert.equal(host.preference('bot', 'voice_message'), undefined);
  settings.voice.service = { source: 'offline' };
  settings.voice.modelId = 'b';
  assert.equal(host.preference('bot', 'voice_message'), undefined);
  settings.voice.modelId = 'a';
  await assert.rejects(speak(), /UNAVAILABLE/);
  snapshot.voices.push({ id: 'sherpa:a:sim', label: 'test', languageTag: 'en', familyId: 'a', source: 'sherpa' });
  await speak();
  assert.equal(operations.length, 2);
});

function jobs() {
  const queue = new TeamVoiceQueue();
  const receipts: (string | undefined)[] = [];
  const grant = { taskId: 'task', version, remainingMs: 90000, text: 'approved words' };
  const work: VoiceWork = {
    job: { deploymentId: 'first', taskId: grant.taskId, preset }, instanceId: 'one', current: () => true,
    claim: async () => grant,
    finish: async (_, revision, wav) => { assert.equal(revision, version); receipts.push(wav); },
  };
  const host: TeamVoiceHost = { preference: () => ({ mode: 'follow', preset }), synthesize: async () => 'synthetic' };
  return { queue, receipts, work, host, grant };
}

test('duplicate wakes coalesce, stale settings and invalid leases do no work, synthesis failure settles as text', async () => {
  const { queue, receipts, work, host, grant } = jobs();
  const first = queue.offer(host, work);
  assert.equal(queue.offer(host, work), undefined);
  await first;
  await queue.offer(host, { ...work, current: () => false });
  await queue.offer({ ...host, preference: () => undefined }, work);
  for (const invalid of [{ taskId: 'other' }, { remainingMs: 100 }, { version: '' }, { text: '  ' }]) {
    await queue.offer(host, { ...work, claim: async () => ({ ...grant, ...invalid }) });
  }
  await queue.offer({ ...host, synthesize: async () => { throw new Error('unavailable'); } }, work);
  assert.deepEqual(receipts, ['synthetic', undefined]);
});

test('a stopped binding releases queued work, aborts synthesis and cannot block an unrelated deployment or publish late', async () => {
  const { queue, receipts, work, host } = jobs();
  let observed: AbortSignal | undefined;
  let settle!: (wav: string) => void;
  const first = queue.offer({ ...host, synthesize: async (_id, _key, _text, signal) => {
    observed = signal;
    return new Promise(resolve => { settle = resolve; });
  } }, work);
  const second = queue.offer(host, { ...work, instanceId: 'two', job: { ...work.job, deploymentId: 'second' } });
  await setImmediate();
  queue.cancel({ deploymentId: 'first' });
  assert.equal(observed?.aborted, true);
  await Promise.all([first, second]);
  settle('late');
  await setImmediate();
  assert.deepEqual(receipts, ['synthetic']);
});

test('account reset before a claim and Bot changes during synthesis suppress all late completions', async () => {
  const { queue, work, host, receipts } = jobs();
  let claims = 0;
  const job = queue.offer(host, { ...work, claim: async (...args) => { claims++; return work.claim(...args); } });
  queue.cancel();
  await job;
  assert.equal(claims, 0);
  await queue.offer({ ...host, synthesize: async () => { queue.cancel({ instanceId: 'one' }); return 'late'; } }, work);
  let valid = true;
  await queue.offer({ ...host, synthesize: async () => { valid = false; return 'stale'; } }, { ...work, current: () => valid });
  assert.deepEqual(receipts, []);
});


test('direct PCM16 encoding matches capture conversion at each supported rate and offset', async () => {
  const { pcm16VoiceWave, voiceWav } = await import('../../../packages/teams/voice-capture.js');
  const input = Buffer.alloc(2004).subarray(2, 2002);
  const floats = new Float32Array(1000);
  for (let i = 0; i < floats.length; i++) {
    const n = [-32768, -1, 0, 1, 32767][i] ?? ((i * 763) & 65535) - 32768;
    input.writeInt16LE(n, i * 2);
    floats[i] = n / (n < 0 ? 32768 : 32767);
  }
  for (const rate of [8000, 16000, 22050, 24000, 44100, 48000]) {
    assert.deepEqual(Buffer.from(pcm16VoiceWave(input, rate)), Buffer.from(await voiceWav([floats], rate).arrayBuffer()));
  }
});


test('a cancelled call offer stops before registering any signalling listener', async () => {
  const { VoiceExchange } = await import('../src/main/audio/voiceExchange.js');
  let closeCount = 0, watchCount = 0;
  let sent!: AbortSignal;
  let complete!: () => void;
  const exchange = new VoiceExchange({
    voiceSeat: async (_uid: string, _body: unknown, signal: AbortSignal) => {
      sent = signal;
      await new Promise<void>(resolve => { complete = resolve; });
      return {ok: true};
    },
    firestore: async () => { watchCount++; throw new Error('unexpected observer'); },
  } as any, {offer: async () => 'offer', link: () => ({ close() { closeCount++; } })} as any);
  const abort = new AbortController();
  const pending = exchange.dial('fixture', {id:'call',bot:'bot',label:'A',model:'m'}, 'B', abort.signal);
  await setImmediate();
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(sent.aborted, true);
  complete(); await setImmediate();
  assert.equal(watchCount, 0);
  assert.equal(closeCount, 1);
});
