import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VoicePreviewRequests, watchVoiceQuotaDeadlines } from '../src/renderer/audio/voiceQuotaRefresh';
import { dictationGate } from '../src/renderer/audio/audioFeatureGate';
import type { ProviderAccountHealth } from '../src/shared/providerAccounts';
import { defaultNativeAudioSnapshot } from '../src/shared/nativeAudio';
import { voiceAccountName, voiceAccountOptions, voiceQuotaDeadlines, voiceTrialKey, withKnownVoiceQuota } from '../src/renderer/audio/voiceAccounts';
import { audioConfigurationDefaults, normalizeAudioConfiguration } from '../src/shared/generatedAudioConfiguration';

test('two keys for one provider remain individually selectable and survive normalization', () => {
  const directory = { storeScope: 's', configRevision: 1, health: [], accounts: ['A', 'B'].map(accountId => ({
    accountId, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key' as const,
    displayName: 'Work', userPriority: 0, configRevision: 1, identityGeneration: 1, enabled: true,
    credentialRef: { storeScope: 's', secretRef: 'acct.' + accountId },
  })) };
  const choices = (id: string | null) => voiceAccountOptions(directory, ['openai', 'account.unknown'], id,
    { profile: id => id, automatic: 'Automatic', unavailable: 'Unavailable' });
  assert.deepEqual(choices(null).map(item => item.value), ['account.A', 'account.B', 'openai']);
  assert.equal(new Set(choices(null).map(item => item.label)).size, 3);
  const first = new Map(choices(null).map(({ value, label }) => [value, label]));
  const reordered = { ...directory, accounts: [...directory.accounts].reverse() };
  const names = new Set<string>();
  for (const option of voiceAccountOptions(reordered, [], null, { profile: x => x, automatic: 'Automatic', unavailable: '-' })) {
    assert.equal(option.label, first.get(option.value));
    if (!option.value.startsWith('account.')) continue;
    const name = voiceAccountName(reordered, option.value)!;
    assert.equal(option.label, 'openai · ' + name);
    assert.equal(voiceAccountName(reordered, 'openai', JSON.stringify({
      store_scope: 's', account_id: option.value.slice(8), identity_generation: 1,
    })), name);
    assert.ok(!name.includes('acct.') && !name.includes(option.value));
    names.add(name);
  }
  assert.equal(names.size, 2);
  const cfg = audioConfigurationDefaults();
  for (const kind of ['conversation', 'speech', 'recognition'] as const) {
    cfg[kind].cloud = { binding: 'explicit_profile', profileId: choices(null)[1].value, modelId: null };
    assert.equal(normalizeAudioConfiguration(JSON.parse(JSON.stringify(cfg)))[kind].cloud.profileId, 'account.B');
  }
  directory.accounts[1].displayName = 'Alternate';
  assert.equal(voiceAccountName(directory, 'account.B'), 'Alternate');
  assert.equal(voiceAccountName(directory, 'openai'), undefined);
  const scope = JSON.stringify({ store_scope: 's', account_id: 'B', identity_generation: 1 });
  assert.equal(voiceAccountName(directory, 'openai', scope), 'Alternate');
  directory.accounts[1].identityGeneration++;
  assert.equal(voiceAccountName(directory, 'openai', scope), undefined);
  directory.accounts[1].enabled = false;
  assert.equal(choices('account.B').find(row => row.value === 'account.B')?.disabled, true);
  assert.equal(choices(null).some(row => row.value === 'account.B'), false);
  assert.equal(choices('openai').some(row => row.value === 'openai'), true);
});

test('known directory quota blocks only the active operation before the preview returns', () => {
  const directory = { storeScope: 's', configRevision: 1,
    health: [{ healthRevision: 1, accountId: 'B', status: 'quota_exhausted' as const, identityGeneration: 1 }],
    accounts: ['A', 'B'].map(accountId => ({
      accountId, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key' as const,
      displayName: accountId, userPriority: 0, configRevision: 1, identityGeneration: 1, enabled: true,
      credentialRef: { storeScope: 's', secretRef: 'ref.' + accountId },
    })) };
  const config = audioConfigurationDefaults();
  const base = defaultNativeAudioSnapshot();
  config.speech.source = 'provider';
  config.speech.cloud = { binding: 'explicit_profile', profileId: 'account.B', modelId: null };
  const gated = withKnownVoiceQuota(config, base, directory);
  assert.equal(gated.providerIssues?.speech, 'quota_exhausted');
  assert.equal(gated.providerIssues?.recognition, undefined);
  assert.equal(base.providerIssues?.speech, undefined);
  assert.equal(voiceAccountName(directory, null, gated.quotaScopes?.speech), 'B');
  config.speech.cloud.profileId = 'account.A';
  assert.equal(withKnownVoiceQuota(config, base, directory), base);
  const switched = withKnownVoiceQuota(config, gated, directory);
  assert.equal(switched.providerIssues?.speech, undefined);
  assert.equal(switched.quotaScopes?.speech, undefined);
  config.speech.cloud.profileId = 'openai';
  assert.equal(withKnownVoiceQuota(config, base, directory), base);
  config.speech.cloud.profileId = 'account.B';
  config.conversation.mode = 'realtime';
  assert.equal(withKnownVoiceQuota(config, base, directory), base);
  config.conversation.cloud = { ...config.speech.cloud };
  const live = withKnownVoiceQuota(config, base, directory);
  assert.equal(live.providerIssues?.speech, undefined);
  assert.equal(live.realtimeReadiness?.reason, 'quota_exhausted');
  directory.accounts[1].identityGeneration++;
  assert.equal(withKnownVoiceQuota(config, base, directory), base);
  const renewed = withKnownVoiceQuota(config, live, directory);
  assert.equal(renewed.quotaScopes?.realtime, undefined);
  assert.equal(renewed.realtimeReadiness, undefined);
});

test('dictation blocks only the selected recognition credential and fences late callbacks after a switch', () => {
  const config = audioConfigurationDefaults();
  config.recognition.source = 'provider';
  config.recognition.cloud = { binding: 'follow_session', modelId: null, profileId: null };
  const directory = { storeScope: 's', configRevision: 1, health: [
    { accountId: 'A', status: 'quota_exhausted' as const, healthRevision: 1, identityGeneration: 1 },
  ], accounts: ['A', 'B'].map(accountId => ({
    accountId, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key' as const,
    displayName: 'Studio ' + accountId, userPriority: 0, configRevision: 1, identityGeneration: 1, enabled: true,
    credentialRef: { storeScope: 's', secretRef: 'test.' + accountId },
  })) };
  const gate = (id: string) => dictationGate(config, { ...defaultNativeAudioSnapshot(), sessionContext: {
    sessionId: 'chat', profileId: 'openai', accountScope: JSON.stringify({
      account_id: id, identity_generation: 1, store_scope: 's' }),
  } }, directory);
  assert.equal(gate('A').issue, 'quota_exhausted');
  assert.equal(gate('A').accountName(), 'Studio A');
  assert.equal(gate('B').issue, undefined);
  assert.notEqual(gate('A').selectionKey, gate('B').selectionKey);
  config.recognition.cloud = { binding: 'explicit_profile', profileId: 'account.B', modelId: null };
  const pinned = gate('A');
  assert.equal(pinned.issue, undefined);
  assert.equal(pinned.selectionKey, gate('B').selectionKey);
  directory.accounts[1].identityGeneration++;
  assert.notEqual(pinned.selectionKey, gate('A').selectionKey);
});

test('only selected quota deadlines recheck, and expiry cannot authorize a microphone', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const targets = { window: new EventTarget(), document: new EventTarget() };
  const directory = { storeScope: 's', configRevision: 1,
    health: ['A', 'B'].map((accountId, index) => ({ accountId, status: 'quota_exhausted' as const,
      healthRevision: 1, identityGeneration: 1, cooldownUntilMs: index ? 1500 : 2000 })),
    accounts: ['A', 'B'].map(accountId => ({
      accountId, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key' as const,
      displayName: accountId, userPriority: 0, configRevision: 1, identityGeneration: 1, enabled: true,
      credentialRef: { storeScope: 's', secretRef: 'ref.' + accountId },
    })) };
  const config = audioConfigurationDefaults();
  const snapshot = defaultNativeAudioSnapshot();
  snapshot.sessionContext = { sessionId: 'chat', profileId: 'openai',
    accountScope: JSON.stringify({ store_scope: 's', account_id: 'A', identity_generation: 1 }) };
  config.recognition.source = 'provider';
  config.recognition.cloud = { binding: 'follow_session', profileId: null, modelId: null };
  config.speech.source = 'provider';
  config.speech.cloud = { binding: 'explicit_profile', profileId: 'account.A', modelId: null };
  const group = { ...snapshot, sessionContext: { ...snapshot.sessionContext, accountScope: 'unbound' },
    providerIssues: { recognition: 'quota_exhausted' as const } };
  assert.deepEqual(voiceQuotaDeadlines(config, group, directory), [1500, 2000]);
  const key = voiceTrialKey(config.recognition, snapshot, directory);
  assert.equal(voiceTrialKey(config.recognition, snapshot, { ...directory, health: directory.health.slice(0, 1) }), key);
  assert.notEqual(voiceTrialKey(config.recognition, snapshot, { ...directory, health: [] }), key);
  const deadlines = voiceQuotaDeadlines(config, snapshot, directory);
  assert.deepEqual(deadlines, [2000]);
  let requests = 0;
  const off = watchVoiceQuotaDeadlines(deadlines, () => { requests++; }, targets);
  t.mock.timers.tick(999);
  assert.equal(requests, 0);
  const blocked = withKnownVoiceQuota(config, snapshot, directory);
  t.mock.timers.tick(1);
  targets.window.dispatchEvent(new Event('focus'));
  targets.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(requests, 1);
  assert.equal(withKnownVoiceQuota(config, snapshot, directory, 1999).providerIssues?.recognition, 'quota_exhausted');
  assert.equal(withKnownVoiceQuota(config, blocked, directory, 2000).providerIssues?.recognition, 'quota_exhausted');
  assert.equal(withKnownVoiceQuota(config, snapshot, directory, 2000).providerIssues?.recognition, 'quota_exhausted');
  snapshot.providerCapabilities = [{ kind: 'recognition', profileId: 'openai', providerId: 'openai', supported: true,
    readiness: 'ready', defaultModelId: 'm', modelIds: ['m'] }];
  assert.equal(withKnownVoiceQuota(config, snapshot, directory, 2000).providerIssues?.recognition, undefined);
  assert.equal(withKnownVoiceQuota(config, snapshot, directory, 2000).providerIssues?.speech, 'quota_exhausted');
  off?.();
  let overdue = 0;
  watchVoiceQuotaDeadlines([1500, 2000], () => { overdue++; }, targets, 1000);
  assert.equal(overdue, 1);
  watchVoiceQuotaDeadlines([1500, 2000], () => { overdue++; }, targets, 2000);
  assert.equal(overdue, 1);

  config.conversation.mode = 'realtime';
  config.conversation.cloud = { binding: 'explicit_profile', profileId: 'account.B', modelId: null };
  assert.deepEqual(voiceQuotaDeadlines(config, snapshot, directory), [1500, 2000]);
  directory.accounts[1].identityGeneration++;
  assert.deepEqual(voiceQuotaDeadlines(config, snapshot, directory), [2000]);
  const changed = watchVoiceQuotaDeadlines([2300], () => { requests++; }, targets);
  changed?.();
  t.mock.timers.tick(300);
  assert.equal(requests, 1);
  const resume = watchVoiceQuotaDeadlines([3000, 3100], () => { requests++; }, targets);
  t.mock.timers.setTime(3200);
  targets.window.dispatchEvent(new Event('focus'));
  targets.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(requests, 2);
  resume?.();
});

test('an expired-account recheck cannot clear a newer failure or replace a switched session', async () => {
  const previews = new VoicePreviewRequests();
  const published: string[] = [];
  let checks = 0;
  const response = (id: string) => ({ type: 'snapshot' as const, snapshot: { ...defaultNativeAudioSnapshot(),
    sessionContext: { sessionId: 'chat', accountScope: id, profileId: 'openai' } } });
  const refresh = (pending: Promise<ReturnType<typeof response>>) => previews.refresh('chat', () => pending,
    snapshot => published.push(snapshot.sessionContext!.accountScope!), () => { checks++; });
  const old = Promise.withResolvers<ReturnType<typeof response>>();
  const first = refresh(old.promise);
  await refresh(Promise.resolve(response('B')));
  old.resolve(response('A'));
  await first;
  assert.deepEqual(published, ['B']);
  const restoring = refresh(Promise.resolve(response('B')));
  previews.published({ ...response('B').snapshot, providerIssues: { recognition: 'quota_exhausted' } });
  await restoring;
  const switching = refresh(Promise.resolve(response('B')));
  previews.published(response('C').snapshot);
  await switching;
  const cancelled = refresh(Promise.resolve(response('C')));
  previews.invalidate();
  await cancelled;
  await assert.rejects(refresh(Promise.reject(new Error('offline'))), /offline/);
  assert.deepEqual(published, ['B']);
  assert.equal(checks, 2);
});

test('Flow binds each operation separately and revokes stale success and failure callbacks on a switch', async () => {
  const { composerVoice } = await import('../src/renderer/audio/composerVoice');
  const voice = audioConfigurationDefaults();
  voice.recognition.source = 'provider';
  voice.speech.source = 'provider';
  const directory = { storeScope: 's', configRevision: 1, health: [] as ProviderAccountHealth[],
    accounts: ['A', 'B'].map(accountId => ({
      accountId, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key' as const,
      displayName: 'Studio ' + accountId, userPriority: 0, configRevision: 1, identityGeneration: 1, enabled: true,
      credentialRef: { storeScope: 's', secretRef: 'test.' + accountId },
    })) };
  const current = (id: string) => composerVoice(voice, { ...defaultNativeAudioSnapshot(), sessionContext: {
    sessionId: 'chat', profileId: 'openai', accountScope: JSON.stringify({
      account_id: id, identity_generation: 1, store_scope: 's' }),
  } }, directory, 'chat');
  const begin = (kind: 'recognition' | 'speech') => ({ kind, selectionKey: current('A').selectionKeys[kind] });
  for (const operation of [begin('recognition'), begin('speech')]) {
    assert.equal(current('A').matches(operation), true);
    assert.equal(current('B').matches(operation), false);
  }
  voice.recognition.cloud = { binding: 'explicit_profile', profileId: 'account.A', modelId: null };
  const recording = begin('recognition');
  assert.equal(current('B').matches(recording), true);
  directory.health.push({ accountId: 'B', identityGeneration: 1, healthRevision: 1, status: 'quota_exhausted' });
  assert.equal(current('A').matches(recording), true);
  assert.equal(current('A').conversation.quotaOperation, undefined);
  assert.equal(current('B').conversation.quotaOperation, 'speech');
  assert.match(current('B').quotaDetail('speech'), /Studio B/);
  const shared = composerVoice(voice, { ...defaultNativeAudioSnapshot(), providerIssues: {
    recognition: 'quota_exhausted', speech: 'quota_exhausted',
  } }, directory, 'chat', 'speech');
  assert.equal(shared.conversation.quotaOperation, 'speech');
  assert.equal(shared.dictation.gate.quotaOperation, 'recognition');
  directory.accounts[0]!.identityGeneration++;
  assert.equal(current('B').matches(recording), false);
  voice.speech.source = 'automatic';
  voice.speech.voice = { source: 'system', id: 'local' };
  assert.equal(current('B').matches(begin('speech')), true);
  assert.equal(current('B').conversation.quotaOperation, undefined);
});

test('automatic and tapped quota guides expire together while unrelated runtime failures survive recovery', async () => {
  const { composerVoice } = await import('../src/renderer/audio/composerVoice');
  const { blockedAudioGuidance, quotaGuidance } = await import('../src/renderer/audio/audioFeatureGate');
  const voice = audioConfigurationDefaults();
  voice.recognition.source = 'provider';
  const snapshot = defaultNativeAudioSnapshot();
  const blocked = composerVoice(voice, { ...snapshot, providerIssues: { recognition: 'quota_exhausted' } }, undefined, 'chat');
  const recovered = composerVoice(voice, snapshot, undefined, 'chat');
  const automatic = blocked.fromGate(quotaGuidance('recognition'));
  const runtime = quotaGuidance('recognition');
  let checks = 0;
  for (const gate of [blocked.dictation.gate, blocked.conversation]) {
    const tapped = blocked.fromGate(blockedAudioGuidance(gate, async () => ++checks));
    assert.ok(automatic?.gateKey);
    assert.equal(tapped?.gateKey, automatic.gateKey);
    assert.equal(blocked.clearRecovered(tapped), tapped);
    assert.equal(recovered.clearRecovered(tapped), null);
  }
  assert.equal(checks, 2);
  assert.equal(recovered.clearRecovered(automatic), null);
  assert.equal(recovered.clearRecovered(runtime), runtime);
  assert.equal(blocked.clearRecovered(null), null, 'dismissal stays dismissed');
});
