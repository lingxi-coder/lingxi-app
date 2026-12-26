import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BotConflictError } from '../src/main/bots/store.js';
import { botUi } from '../src/main/bots/rendererIpc.js';
import { botChanges, draftFromBot } from '../src/renderer/bridge/botForm';
import { botReplyFormat, defaultBotVoice, parseBotVoice, resolveBotVoice, type BotVoice } from '../src/shared/botVoice';
import { audioConfigurationDefaults } from '../src/shared/generatedAudioConfiguration';
import { defaultNativeAudioSnapshot } from '../src/shared/nativeAudio';
import { botFixture } from './bot-helpers.js';
import { pinEnglish } from './bot-ui-helpers.js';
import { BotVoiceTab, type BotVoiceBridge } from '../src/renderer/components/BotVoiceTab';
import { botVoiceProblem, botVoiceProblemLabel, type BotVoiceProblem } from '../src/renderer/audio/botVoiceStatus';
import { tr } from '../src/renderer/i18n/locale';
import { BotReplyPlayer, botSpeechRequest, type BotSpeechEnvironment, type BotSpeechState } from '../src/renderer/audio/botReplyPlayer';
import type { TrackedSpeechEvent, UseBridge } from '../src/renderer/bridge/bridgeTypes';

(globalThis as { React?: typeof React }).React = React;
pinEnglish();

test('old records inherit, voice-only patches preserve access, skills, auto-reply and revision checks', t => {
  const { store } = botFixture(t);
  const old = store.create({ name: 'Synthetic', description: 'Fixture' });
  assert.ok(!('voice' in store.get(old.bot_id)));
  const current = store.update(old.bot_id, old.revision, { remote: true, skillProfile: { mode: 'code' },
    autoReply: { ...old.autoReply, approval: 'always', keywords: ['test'] } });
  const bot = botUi(current);
  const voice: BotVoice = { version: 1, reply: 'voice', rate: 1.25, service: { source: 'system' }, voice: null };
  const draft = draftFromBot(bot, '');
  assert.deepEqual(botChanges(bot, '', draft).patch, {});
  const { patch } = botChanges(bot, '', { ...draft, voice });
  assert.deepEqual(patch, { voice });
  const saved = store.update(old.bot_id, current.revision, patch);
  assert.deepEqual(store.get(old.bot_id).voice, voice);
  assert.deepEqual(saved.autoReply, current.autoReply);
  assert.deepEqual(saved.skillProfile, current.skillProfile);
  assert.deepEqual(saved.scope, current.scope);
  assert.equal(saved.remote, true);
  assert.equal(store.update(old.bot_id, saved.revision, patch).revision, saved.revision);
  assert.throws(() => store.update(old.bot_id, current.revision, { voice: defaultBotVoice }), BotConflictError);
  assert.equal(store.update(old.bot_id, saved.revision, { voice: defaultBotVoice }).voice, undefined);
});

test('reject unrecognized and unsafe preferences without changing the Bot', t => {
  const { store } = botFixture(t);
  const bot = store.create({ name: 'Fixture' });
  for (const data of [{ version: 2 }, { reply: 'always' }, { rate: 0.4 }, { rate: 3 }, { rate: NaN },
    { autoPlayReplies: true }, { service: { source: 'provider', profileId: 'profile' } },
    { service: { source: 'system', token: 'fake' } }, { modelId: 'https://invalid.test' },
    { voice: { source: 'provider', id: 'voice', token: 'fake' } }]) {
    assert.throws(() => store.update(bot.bot_id, bot.revision, { voice: { ...defaultBotVoice, ...data } as BotVoice }));
  }
  assert.deepEqual(store.get(bot.bot_id), bot);
});

test('input is intentional, not inferred from file extension, and voice preference does not grant playback', () => {
  assert.deepEqual((['text','dictation','audio_file','voice_message','call'] as const).map(input => botReplyFormat(input)),
    ['text','text','text','voice','live']);
  assert.equal(botReplyFormat('voice_message', { version: 1, reply: 'text' }), 'text');
  assert.equal(botReplyFormat('text', { version: 1, reply: 'voice' }), 'voice');
  const global = audioConfigurationDefaults();
  const prefs = parseBotVoice({ version: 1, reply: 'voice', modelId: 'm', service: {
    source: 'provider', profileId: 'a', accountScope: 'scope' } });
  assert.equal(resolveBotVoice(global, prefs, 'new').issue, 'account');
  assert.equal(resolveBotVoice({ ...global, rate: 1.2 }, prefs, 'scope').issue, 'rate');
  const valid = resolveBotVoice(global, prefs, 'scope');
  assert.equal(valid.configuration.speech.cloud.modelId, 'm');
  assert.equal(valid.configuration.autoPlayReplies, false);
  assert.equal(global.speech.source, 'automatic');
  assert.equal(resolveBotVoice({ ...global, rate: 1.5 }, defaultBotVoice).configuration.rate, 1.5);
});

function environment(): BotSpeechEnvironment {
  const snapshot = defaultNativeAudioSnapshot();
  snapshot.voices = [{ source: 'system', id: 'system:test', familyId: 'system', label: 'Synthetic voice', languageTag: 'en' }];
  snapshot.capabilities = { service_epoch: 1, support_revision: 1, supported_operations: ['speak'], readiness: [], max_payload_bytes: 4096 };
  return { global: audioConfigurationDefaults(), preferences: defaultBotVoice, snapshot,
    owner: { botId: 'fixture', botRevision: 1, voiceRevision: 0, sessionId: 'test' } };
}
test('voice settings render without asking for microphone access or starting playback', () => {
  const env = environment();
  const bridge = { audioSnapshot: env.snapshot } as BotVoiceBridge;
  const render = (value: BotVoice) => renderToStaticMarkup(React.createElement(BotVoiceTab, {
    bridge, value, disabled: false, onChange: () => assert.fail('unexpected edit'),
  }));
  const html = render(env.preferences);
  for (const text of ['Match input','Always voice','Always text','Synthetic voice','Restore defaults','Auto-reply']) assert.ok(html.includes(text), text);
  assert.ok(!html.includes('bots_voice_'));
  assert.match(html, /Team Bots hosted on a Mac/);
  assert.match(render({ ...defaultBotVoice, service: { source: 'provider', profileId: 'sim', accountScope: 'sim' } }),
    /Team Bots will reply in text/);
  assert.doesNotMatch(render({ ...defaultBotVoice, reply: 'text' }), /Team Bots/);
  const missing: BotVoice = { version: 1, reply: 'follow', voice: { source: 'system', id: 'gone' } };
  assert.match(render(missing), /Voice unavailable/);
  assert.equal(botSpeechRequest({ ...env, preferences: missing }, 'Text'), undefined);
});

function playback(request?: UseBridge['audioRequest']) {
  const env = environment();
  const token = { sessionId: 'test', clientTurnId: 'one', purpose: 'composer' as const };
  const tracked = { token, queued: Promise.resolve() };
  const states: BotSpeechState[] = [];
  const problems: (BotVoiceProblem | undefined)[] = [];
  let receive: ((event: TrackedSpeechEvent) => void) | undefined;
  let cancels = 0;
  const calls: Parameters<UseBridge['audioExecute']>[] = [];
  const done = Promise.withResolvers<Awaited<ReturnType<UseBridge['audioExecute']>>>();
  const player = new BotReplyPlayer({
    audioRequest: request ?? (async () => ({ type: 'snapshot', snapshot: env.snapshot })),
    subscribeTrackedSpeech(_token, fn) { receive = fn; return () => { receive = undefined; }; },
    audioExecute(...args) { calls.push(args); return done.promise; },
    async audioCancel(lease) { assert.deepEqual(lease, calls.at(-1)?.[3]); cancels++; },
  }, () => env, (state, problem) => { states.push(state); problems.push(problem); });
  const complete = (terminal: 'turn_ended' | 'stale' = 'turn_ended') => receive?.({
    token, type: 'completion', sequence: 1, text: '**Approved**', terminal,
  });
  return { env, player, tracked, states, problems, calls, complete, done, cancels: () => cancels };
}

test('a completed voice turn offers playback, stop waits for receipt, replay never resubmits a task', async () => {
  const { player, tracked, states, calls, complete, done, env, cancels } = playback();
  player.track(tracked, 'voice_message');
  complete();
  assert.equal(states.at(-1), 'ready');
  assert.equal(calls.length, 0);
  const playing = player.play();
  player.play();
  assert.deepEqual(calls[0][0], { type: 'speak', text: 'Approved' });
  assert.equal(calls[0][2], undefined);
  assert.equal(calls.length, 1);
  player.stop();
  await Promise.resolve();
  assert.equal(cancels(), 1);
  assert.equal(states.at(-1), 'stopping');
  done.resolve({ snapshot: env.snapshot, result: { type: 'owner_ended' } });
  await playing;
  assert.equal(states.at(-1), 'ready');
  await player.play();
  assert.equal(calls.length, 2);
  assert.notDeepEqual(calls[0][3], calls[1][3]);
});
test('cloud preflight can be interrupted without sending any reply text to the provider', async () => {
  const { player, env, tracked, complete, calls, states, cancels } = playback();
  env.preferences = { version: 1, reply: 'voice', service: { source: 'provider', profileId: 'cloud', accountScope: 'mock' } };
  env.owner.accountScope = 'mock';
  env.owner.profileId = 'local';
  env.snapshot.sessionContext = { accountScope: 'mock', profileId: 'local', sessionId: 'test' };
  env.snapshot.providerCapabilities = [{ profileId: 'cloud', providerId: 'provider', kind: 'speech',
    supported: true, readiness: 'ready', defaultModelId: 'm1', modelIds: ['m1'] }];
  player.track(tracked, 'text');
  complete();
  const preparing = player.play();
  player.stop();
  await preparing;
  assert.equal(states.at(-1), 'ready');
  assert.equal(calls.length, 0);
  assert.equal(cancels(), 0);
  player.clear();
});

test('autoplay uses one owner and a stale or detached reply stays silent', async () => {
  const { player, tracked, states, calls, complete, done, env } = playback();
  env.global.autoPlayReplies = true;
  player.track(tracked, 'text');
  complete('stale');
  player.track(tracked, 'text');
  player.clear();
  complete();
  assert.equal(calls.length, 0);
  player.track(tracked, 'voice_message');
  complete();
  complete();
  assert.equal(calls.length, 1);
  done.reject(new Error('lost receipt'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(states.at(-1), 'unconfirmed');
  player.play();
  assert.equal(calls.length, 1);
});

function cloud(env: BotSpeechEnvironment) {
  env.directory = { storeScope: 's', configRevision: 1, health: [], accounts: ['A', 'B'].map(accountId => ({
    accountId, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key', displayName: 'Studio ' + accountId,
    userPriority: 0, configRevision: 1, identityGeneration: 1, enabled: true,
    credentialRef: { storeScope: 's', secretRef: 'fake.reference.' + accountId },
  })) };
  env.preferences = { version: 1, reply: 'voice', service: { source: 'provider', profileId: 'account.B', accountScope: 'unbound' } };
  env.owner.accountScope = 'unbound';
  env.owner.profileId = 'openai';
  env.snapshot.sessionContext = { accountScope: 'unbound', profileId: 'openai', sessionId: 'test' };
  env.snapshot.providerCapabilities = [{ profileId: 'account.B', providerId: 'openai', kind: 'speech',
    supported: true, readiness: 'ready', defaultModelId: 'm1', modelIds: ['m1'] }];
  return env.directory;
}

test('a Bot saves one of two sibling credentials and keeps legacy automatic groups on reload', t => {
  const env = environment();
  const directory = cloud(env);
  const { store } = botFixture(t);
  const bot = store.create({ name: 'Fixture' });
  const stored = store.update(bot.bot_id, bot.revision, { voice: env.preferences });
  const render = (value = env.preferences) => renderToStaticMarkup(React.createElement(BotVoiceTab, { value,
    bridge: { audioSnapshot: env.snapshot, bootstrap: { settings: { voice: env.global }, providerAccountSnapshot: directory } } as BotVoiceBridge,
    disabled: false, onChange: () => assert.fail('unexpected edit') }));
  for (const reversed of [false, true]) {
    if (reversed) directory.accounts.reverse();
    const html = render();
    assert.match(html, /OpenAI · Studio A/);
    assert.match(html, /selected="">OpenAI · Studio B/);
    assert.match(html, /OpenAI · Auto/);
    assert.doesNotMatch(html, /fake.reference/);
    const saved = store.get(bot.bot_id).voice!;
    assert.equal(resolveBotVoice(env.global, saved, 'unbound').configuration.speech.cloud.profileId, 'account.B');
    assert.equal(resolveBotVoice(env.global, saved, 'other').issue, 'account');
  }
  directory.accounts.find(a => a.accountId === 'B')!.enabled = false;
  assert.ok(render().includes(tr('desktop_flow_cloud_accounts_unavailable')));
  const group = { ...env.preferences, service: { source: 'provider' as const, accountScope: 'unbound', profileId: 'openai' } };
  assert.match(render(group), /selected="">OpenAI · Auto/);
  store.update(bot.bot_id, stored.revision, { voice: group });
  assert.deepEqual(store.get(bot.bot_id).voice, group);
});

test('Bot playback rejects known quota before an IPC read and never charges a sibling account', async () => {
  let reads = 0;
  const { env, player, tracked, complete, calls, problems } = playback(async () => { reads++; throw Error(); });
  const directory = cloud(env);
  directory.health = [{ status: 'quota_exhausted', accountId: 'B', healthRevision: 2, identityGeneration: 1 }];
  player.track(tracked, 'text');
  complete();
  await player.play();
  assert.equal(reads, 0);
  assert.equal(calls.length, 0);
  assert.deepEqual(problems.at(-1), { code: 'quota_exhausted', accountName: 'Studio B' });
  const { configuration } = resolveBotVoice(env.global, env.preferences, 'unbound');
  directory.accounts[1].identityGeneration = 2;
  assert.equal(botVoiceProblem(configuration, env.snapshot, directory), undefined);
  directory.accounts[1].identityGeneration = 1;
  configuration.speech.cloud.profileId = 'account.A';
  assert.equal(botVoiceProblem(configuration, env.snapshot, directory), undefined);
});

test('Bot speech shows a verified rejection before the final preview and ignores late success', async () => {
  for (const code of ['quota_exhausted', 'needs_auth', 'rate_limited', 'service_error'] as const) {
    const final = Promise.withResolvers<Awaited<ReturnType<UseBridge['audioRequest']>>>();
    const { env, player, tracked, states, problems, complete, calls } = playback(async (command, progress) => {
      assert.equal(command.type, 'get_snapshot');
      if (command.type === 'get_snapshot') assert.equal(command.configuration?.speech.cloud.profileId, 'account.B');
      assert.ok(!JSON.stringify(command).includes('Approved'));
      progress?.({ ...env.snapshot, providerIssues: { speech: code } });
      return final.promise;
    });
    cloud(env);
    player.track(tracked, 'text');
    complete();
    const pending = player.play();
    assert.equal(states.at(-1), 'failed');
    assert.equal(botVoiceProblemLabel(problems.at(-1)!), tr('desktop_flow_cloud_' + code) + ' · Studio B');
    final.resolve({ type: 'snapshot', snapshot: env.snapshot });
    await pending;
    assert.equal(calls.length, 0);
    assert.equal(problems.at(-1)?.code, code);
  }
});

test('Bot speech ignores the global account error and rejects a stale preflight after account switch', async () => {
  const final = Promise.withResolvers<Awaited<ReturnType<UseBridge['audioRequest']>>>();
  const { env, player, tracked, complete, calls, problems } = playback(() => final.promise);
  const directory = cloud(env);
  env.snapshot.providerIssues = { speech: 'quota_exhausted' };
  player.track(tracked, 'text');
  complete();
  const pending = player.play();
  assert.equal(problems.at(-1), undefined);
  directory.configRevision++;
  final.resolve({ type: 'snapshot', snapshot: { ...env.snapshot, providerIssues: {} } });
  await pending;
  assert.equal(calls.length, 0);
  assert.equal(problems.at(-1), undefined);
});
