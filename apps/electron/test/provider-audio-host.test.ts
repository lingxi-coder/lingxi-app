import { fileURLToPath } from 'node:url';
import type { ProviderAccountLaunch } from '../src/main/provider-accounts';
import assert from 'node:assert/strict';
import { audioAccountIssue, audioAccountMessages } from '../src/shared/audioAccountIssue';
import { after, test } from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { spawn } from 'node:child_process';
import { ProviderAudioHost } from '../src/main/audio/providerAudioHost';
import { audioConfigurationDefaults } from '../src/shared/generatedAudioConfiguration';

// Every process in this file is mocked; binary discovery must not depend on a
// developer having built an unrelated workspace checkout.
const originalServerBin = process.env['LINGXI_BRIDGE_SERVER_BIN'];
process.env['LINGXI_BRIDGE_SERVER_BIN'] = fileURLToPath(new URL('./fixtures/provider-audio-host-mock-binary', import.meta.url));
after(() => {
  if (originalServerBin === undefined) delete process.env['LINGXI_BRIDGE_SERVER_BIN'];
  else process.env['LINGXI_BRIDGE_SERVER_BIN'] = originalServerBin;
});

function host(respond: (request: any) => unknown, accounts?: ProviderAccountLaunch, realtime = false) {
  let kills = 0;
  const requests: any[] = [];
  const credentials: string[] = [];
  const service = new ProviderAudioHost({
    realtimeSupported: () => realtime,
    resolveProviderAccounts: async () => accounts ?? { providerAccountHome: '/mock/home', providerAccounts: { storeScope: 'mock', configRevision: 0, accounts: [], health: [] }, providerAccountCredentials: {} },
    isPackaged: false, resourcesPath: '/unused', cwd: () => '/tmp',
    session: () => ({ sessionId: 'session', profileId: 'named-profile', accountScope: 'account' }),
    spawnProcess: ((bin, args, opts) => {
      assert.deepEqual(args, ['--audio-service-json']);
      assert.equal(opts.cwd, '/tmp');
      assert.ok(!String(bin).includes('secret'));
      const child = new EventEmitter() as any;
      child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); child.kill = () => { kills++; return child.emit('close', 0); };
      child.stdin.on('data', (bytes: Buffer) => {
        const request = JSON.parse(bytes.toString());
        assert.ok(Object.keys(request).every((key) => ['profilesJson', 'credentials', 'region', 'kind', 'request', 'audioBase64', 'mimeType', 'text', 'expectedVoice'].includes(key)), 'must match strict Rust envelope');
        requests.push(request);
        queueMicrotask(async () => {
          const result = request.kind === 'preview_batch'
            ? await Promise.all(request.request.map((entry: unknown) => respond({ kind: 'preview', request: entry }))) : await respond(request);
          child.stdout.write(JSON.stringify(result));
          child.emit('close', 0);
        });
      });
      return child;
    }) as typeof spawn,
  });
  return { service, requests, credentials, get kills() { return kills; } };
}
const capability = { supported: true, readiness: 'ready', profileId: 'named-profile', providerId: 'openai', credentialId: 'vault-key', modelId: 'tts', models: [{ id: 'tts', voices: [] }], streaming: false, realtime: false };

test('provider audio uses exact session profile and sends credentials only on host stdin', async () => {
  const { service, requests, credentials } = host((request) => request.kind === 'capabilities' ? capability : { pcmBase64: 'AAAA', sampleRateHz: 24_000, usage: {} });
  const config = audioConfigurationDefaults(); config.speech.source = 'provider';
  const result = await service.execute('speech', config, { text: 'hello' }, { sessionId: 'session', profileId: 'named-profile', accountScope: 'account' }, new AbortController().signal);
  assert.equal(result.type, 'synthesized');
  assert.deepEqual(credentials, []);
  assert.equal(requests[0].request.session.profileId, 'named-profile');
  assert.equal('providerKeys' in requests[0], false);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].kind, 'synthesize');
  assert.equal(requests[0].request.cloud.binding, 'follow_session');
});

test('bridge rejects unsupported provider operation without local fallback', async () => {
  const { service, requests, credentials } = host(() => ({ error: { kind: 'unsupported', message: 'Unsupported' } }));
  const config = audioConfigurationDefaults(); config.recognition.source = 'provider';
  const result = await service.execute('recognition', config, { audioBase64: 'AAAA', mimeType: 'audio/wav' }, undefined, new AbortController().signal);
  assert.equal(result.type, 'failed'); assert.equal(requests.length, 1); assert.deepEqual(credentials, []);
});

test('a provider voice from another profile fails before provider dispatch', async () => {
  const { service, requests } = host(request => {
    assert.deepEqual(request.expectedVoice, { profileId: 'another-profile', modelId: 'tts' });
    return { error: { kind: 'invalid_request', message: 'Voice mismatch' } };
  });
  const config = audioConfigurationDefaults(); config.speech.source = 'provider'; config.speech.voice = { source: 'provider', id: 'alloy', profileId: 'another-profile', modelId: 'tts' };
  const result = await service.execute('speech', config, { text: 'hello' }, undefined, new AbortController().signal);
  assert.equal(result.type, 'failed'); if (result.type === 'failed') assert.equal(result.error.kind, 'invalid_request');
  assert.equal(requests.length, 1);
});

test('provider preflight checks active quota blocks each time and never uploads while blocked', async () => {
  let blocked = true;
  const { service, requests } = host(request => request.kind === 'capabilities'
    ? { ...capability, ...(blocked ? { accountIssue: 'quota_exhausted' } : {}) }
    : { error: { kind: 'unavailable', reasonCode: 'quota_exhausted', message: 'Account unavailable' } });
  const config = audioConfigurationDefaults(); config.recognition.source = 'provider';
  const session = { sessionId: 's', profileId: 'named-profile', accountScope: 'owner' };
  const probe = await service.probeOperation('recognition', config, session);
  assert.equal(probe?.capability.readiness, 'unreachable');
  assert.equal(probe?.reason, audioAccountMessages.quota_exhausted);
  const result = await service.execute('recognition', config, { audioBase64: 'AAAA', mimeType: 'audio/wav' }, session, new AbortController().signal);
  assert.deepEqual(result, { type: 'failed', error: { kind: 'unavailable', message: audioAccountMessages.quota_exhausted } });
  assert.equal(requests[0].audioBase64, undefined);
  assert.deepEqual(requests.map(item => item.kind), ['capabilities', 'transcribe']);
  blocked = false;
  assert.equal((await service.probeOperation('recognition', config, session))?.capability.readiness, 'ready');
});

test('fresh provider and aggregate account errors retain their safe reason without retrying', async () => {
  for (const [expected, error] of [
    ['quota_exhausted', { kind: 'provider_error', reasonCode: 'quota_exhausted' }],
    ['rate_limited', { kind: 'provider_error', reasonCode: 'rate_limited' }],
    ['needs_auth', { kind: 'provider_error', reasonCode: 'needs_auth' }],
    ['access_denied', { kind: 'provider_error', reasonCode: 'access_denied' }],
    ['quota_exhausted', { kind: 'all_accounts_unavailable', accounts: [{ reasonCode: 'quota_exhausted' }] }],
    ['accounts_unavailable', { kind: 'all_accounts_unavailable', accounts: [{ reasonCode: 'quota_exhausted' }, { reasonCode: 'needs_auth' }] }],
  ] as const) {
    const { service, requests } = host(request => request.kind === 'capabilities' ? capability : { error: { ...error, message: 'private-canary' } });
    const config = audioConfigurationDefaults(); config.recognition.source = 'provider';
    const result = await service.execute('recognition', config, { audioBase64: 'AAAA', mimeType: 'audio/wav' }, undefined, new AbortController().signal);
    assert.deepEqual(result, { type: 'failed', error: { kind: 'unavailable', message: audioAccountMessages[expected] } });
    assert.deepEqual(requests.map(request => request.kind), ['transcribe']);
  }
});

test('Bot duplex admission uses the explicit Rust capability for the selected model', async () => {
  for (const agentDuplex of [true, false, undefined, 'true']) {
    const { service } = host(() => ({ ...capability, agentDuplex }), undefined, true);
    const config = audioConfigurationDefaults();
    config.conversation.mode = 'realtime';
    config.conversation.interaction = 'interruptible';
    const snapshot = await service.capabilities(config);
    assert.equal(snapshot.realtimeReadiness?.agentDuplex, agentDuplex === true);
  }
});

test('credential presence alone does not turn a rejected capability into ready', async () => {
  const { service } = host(() => ({ ...capability, readiness: 'needs_configuration' }));
  const snapshot = await service.capabilities(audioConfigurationDefaults());
  assert.ok(snapshot.providerCapabilities?.every((entry) => entry.readiness === 'configurationRequired'));
  assert.equal(snapshot.realtimeReadiness?.ready, false);
});

test('usage and actual route preserve the provider-resolved model and account instead of catalog guesses', async () => {
  const context = { operationId: 'provider-operation', profileId: 'named-profile', providerId: 'openai', modelId: 'actual-audio-model', accountScope: 'credential-account' };
  const { service } = host((request) => request.kind === 'capabilities' ? capability : { pcmBase64: 'AAA=', sampleRateHz: 24_000, usage: { characters: 5 }, usageContext: context });
  const config = audioConfigurationDefaults(); config.speech.source = 'provider';
  const usage: unknown[] = []; const routes: unknown[] = [];
  const result = await service.execute('speech', config, { text: 'hello', onUsage: (value, route) => usage.push({ value, route }), onResolvedRoute: (route) => routes.push(route) }, undefined, new AbortController().signal);
  assert.equal(result.type, 'synthesized'); assert.deepEqual(routes, [context]); assert.deepEqual(usage, [{ value: { characters: 5 }, route: context }]);
});

test('a ready native endpoint keeps a null model and profile-scoped voice without inventing an ID', async () => {
  const nativeCapability = { ...capability, modelId: null, models: [{ id: null, voices: [{ id: 'native-voice', label: 'Native voice' }] }] };
  const { service, requests } = host((request) => request.kind === 'preview' ? nativeCapability : { pcmBase64: 'AAA=', sampleRateHz: 24_000, usage: { characters: 1 }, usageContext: { operationId: 'native-operation', profileId: 'named-profile', providerId: 'xai', modelId: '', accountScope: 'native-account' } });
  const config = audioConfigurationDefaults(); config.speech.source = 'provider'; config.speech.voice = { source: 'provider', profileId: 'named-profile', modelId: null, id: 'native-voice' };
  const routes: unknown[] = [];
  const result = await service.execute('speech', config, { text: 'a', onResolvedRoute: (route) => routes.push(route) }, undefined, new AbortController().signal);
  assert.equal(result.type, 'synthesized'); assert.equal(requests[0].request.cloud.modelId, null); assert.equal(requests[0].request.voice, 'native-voice');
  assert.equal((routes[0] as { modelId: unknown }).modelId, null);
  const snapshot = await service.capabilities(config);
  assert.deepEqual(snapshot.providerCatalog?.find((entry) => entry.kind === 'speech')?.models, nativeCapability.models);
});


test('audio forwards the canonical account envelope and contains only account authority', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const accounts: ProviderAccountLaunch = { providerAccountHome: '/canonical/host', providerAccounts: { storeScope: 'broker-channel', configRevision: 1, health: [], accounts: [
    { accountId: id, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key', displayName: 'A', enabled: true, userPriority: 0, configRevision: 1, identityGeneration: 1,
      credentialRef: { storeScope: 'broker-channel', secretRef: `acct.${id}` } }] }, providerAccountCredentials: { [id]: { credential_revision: 1, identity_generation: 1, kind: { kind: 'api_key', key: 'account-only-secret' } } } };
  const { service, requests } = host(request => request.kind === 'capabilities' ? { ...capability, profileId: 'openai', credentialId: 'openai' } : { pcmBase64: 'AAAA', sampleRateHz: 24_000 }, accounts);
  const config = audioConfigurationDefaults(); config.speech.source = 'provider';
  const result = await service.execute('speech', config, { text: 'hello' }, { sessionId: 'session', profileId: 'openai', accountScope: `account:${id}` }, new AbortController().signal);
  assert.equal(result.type, 'synthesized');
  assert.equal(requests.length, 1);
  for (const request of requests) {
    assert.equal('providerKeys' in request, false);
    assert.equal(request.credentials.provider_account_home, '/canonical/host');
    assert.equal(request.credentials.provider_account_credentials[id].kind.key, 'account-only-secret');
  }
});

test('automatic audio preflight ignores the inactive manual profile and model, with no cross-session lookup', async () => {
  const { service, requests } = host(() => capability);
  const config = audioConfigurationDefaults();
  config.speech.cloud = { binding: 'explicit_profile', modelId: 'old-model', profileId: 'old-profile', workspaceId: 'old-workspace' };
  const probe = await service.probeOperation('speech', config, { sessionId: 's', profileId: 'named-profile', accountScope: 'owner' });
  assert.equal(probe?.capability.defaultModelId, 'tts');
  assert.deepEqual(requests[0].request.cloud, { binding: 'follow_session', profileId: null, modelId: null });
  assert.equal(requests[0].request.session.accountScope, 'owner');
  assert.equal(await service.probeOperation('speech', config, undefined), undefined);
  assert.equal(requests.length, 1);
});

test('a non-default speech rate is never applied to a transcription', async () => {
  const { service, requests } = host(input => input.kind === 'capabilities' ? capability : { text: 'dictation' });
  const config = audioConfigurationDefaults();
  config.rate = 1.5;
  const session = { sessionId: 's', profileId: 'named-profile', accountScope: 'owner' };
  const result = await service.execute('recognition', config, { audioBase64: 'AQI=', mimeType: 'audio/wav' }, session, new AbortController().signal);
  assert.equal(result.type, 'transcript');
  assert.ok(requests.every(item => !('rate' in item.request)));
});

test('aborting a provider probe releases the caller even if the account prompt is still pending', { timeout: 1500 }, async () => {
  const controller = new AbortController();
  let received: AbortSignal | undefined;
  const service = new ProviderAudioHost({
    resolveProviderAccounts: signal => { received = signal; return new Promise(() => {}); },
    isPackaged: false, resourcesPath: '/unused', cwd: () => '/tmp', session: () => undefined,
    spawnProcess: (() => assert.fail('a cancelled probe cannot launch a helper')) as typeof spawn,
  });
  const probe = service.probeOperation('recognition', audioConfigurationDefaults(), { sessionId: 's', profileId: 'p' }, controller.signal);
  controller.abort();
  await assert.rejects(probe, /cancelled/);
  assert.equal(received?.aborted, true);
});

test('recognition passes the selected audio model duration to the native recorder', async () => {
  const { service } = host(() => ({ ...capability, modelId: 'asr', models: [{ id: 'asr', voices: [] }], maxDurationSeconds: 30 }));
  const probe = await service.probeOperation('recognition', audioConfigurationDefaults(), { sessionId: 's', profileId: 'named-profile' });
  assert.equal(probe?.maxDurationSeconds, 30);
});

test('known quota blocks are reported before reading credentials and are rechecked on retry', async () => {
  const account = (id: string) => ({
    accountId: id, providerId: 'openai', executionBindingId: 'openai', enabled: true,
    authKind: 'api_key' as const, displayName: id, userPriority: 0, configRevision: 1, identityGeneration: 2,
    credentialRef: { storeScope: 'store', secretRef: id },
  });
  const directory = {
    storeScope: 'store', configRevision: 1, accounts: [account('A')],
    health: [{ accountId: 'A', identityGeneration: 2, status: 'quota_exhausted' as const, cooldownUntilMs: Date.now() + 60_000, healthRevision: 1 }],
  };
  let reads = 0;
  const service = new ProviderAudioHost({
    realtimeSupported: () => true,
    isPackaged: false, resourcesPath: '/unused', cwd: () => '/tmp', session: () => undefined,
    resolveProviderAccounts: async (_signal, check) => {
      check?.(directory);
      reads++;
      throw new Error('reached credential access');
    },
    spawnProcess: () => assert.fail('no child should start'),
  });
  const config = audioConfigurationDefaults();
  const probe = (accountScope?: string) => service.probeOperation('recognition', config,
    { sessionId: 's', profileId: 'openai', accountScope });
  const pinned = JSON.stringify({ account_id: 'A', store_scope: 'store', identity_generation: 2 });
  await assert.rejects(probe(), /quota exhausted/);
  assert.equal(reads, 0);
  directory.accounts.push({ ...account('C'), providerId: 'other', executionBindingId: 'other' });
  await assert.rejects(probe(), /quota exhausted/);
  config.recognition.source = 'provider';
  config.recognition.cloud = { binding: 'explicit_profile', profileId: 'openai', modelId: null };
  await assert.rejects(probe(), /quota exhausted/);
  await assert.rejects(probe('ignored'), /quota exhausted/);
  config.recognition.cloud = { binding: 'follow_session', profileId: null, modelId: null };
  await assert.rejects(service.checkRealtime(config, { sessionId: 's', profileId: 'openai', accountScope: pinned }, new AbortController().signal), /quota exhausted/);
  assert.equal(reads, 0);
  directory.accounts.push({ ...account('chatgpt'), executionBindingId: 'openai-chatgpt' });
  await assert.rejects(probe(), /quota exhausted/);
  directory.accounts.push(account('B'));
  config.conversation.mode = 'realtime';
  const preview = await service.capabilities(config, { sessionId: 's', profileId: 'openai', accountScope: pinned });
  assert.equal(preview.realtimeReadiness?.reason, audioAccountMessages.quota_exhausted);
  assert.equal(preview.realtimeReadiness?.ready, false);
  assert.equal(preview.providerIssues?.recognition, 'quota_exhausted');
  assert.equal(reads, 0);
  config.recognition.cloud = { binding: 'explicit_profile', profileId: 'account.A', modelId: null };
  await assert.rejects(probe(), /quota exhausted/);
  config.speech.source = 'provider';
  config.speech.cloud = config.recognition.cloud;
  await assert.rejects(service.probeOperation('speech', config, undefined), /quota exhausted/);
  config.recognition.cloud = { binding: 'follow_session', profileId: null, modelId: null };
  await assert.rejects(probe(pinned), /quota exhausted/);
  await assert.rejects(service.checkRealtime(config, { sessionId: 's', profileId: 'openai', accountScope: pinned }, new AbortController().signal), /quota exhausted/);
  const outcome = await service.execute('recognition', config, { audioBase64: 'AQI=' },
    { sessionId: 's', profileId: 'openai', accountScope: pinned }, new AbortController().signal);
  assert.deepEqual(outcome, { type: 'failed', error: { kind: 'unavailable', message: audioAccountMessages.quota_exhausted } });
  assert.equal(reads, 0);
  await assert.rejects(probe(), /reached credential access/);
  directory.health[0]!.identityGeneration = 1;
  await assert.rejects(probe(pinned), /reached credential access/);
  directory.health[0]!.identityGeneration = 2;
  directory.health[0]!.cooldownUntilMs = Date.now() - 1;
  await assert.rejects(probe(pinned), /reached credential access/);
  assert.equal(reads, 3);
});

test('a settings snapshot batches three previews, and one bad entry does not hide the others', async () => {
  const { service, requests } = host(req => req.request.kind === 'recognition' ? { invalid: true } : capability, undefined, true);
  const snapshot = await service.capabilities(audioConfigurationDefaults());
  assert.equal(requests.length, 1);
  assert.equal(requests[0].kind, 'preview_batch');
  assert.deepEqual(requests[0].request.map((entry: any) => entry.kind), ['recognition', 'speech', 'realtime']);
  assert.deepEqual(snapshot.providerCatalog?.map(item => item.kind), ['speech']);
  assert.equal(snapshot.realtimeReadiness?.ready, true);
});

test('a media deadline remains a timeout and does not echo diagnostics or require configuration', async () => {
  const { service } = host(() => ({ error: { kind: 'timeout', message: 'private' } }));
  const result = await service.execute('recognition', audioConfigurationDefaults(), { audioBase64: 'AQI=' }, undefined, new AbortController().signal);
  assert.deepEqual(result, { type: 'failed', error: { kind: 'timeout', message: audioAccountMessages.request_timeout } });
});


test('a realtime quota rejection survives Electron IPC without exposing arbitrary provider text', async () => {
  const { service } = host(() => ({ ...capability, accountIssue: 'quota_exhausted' }), undefined, true);
  const ready = await service.checkRealtime(audioConfigurationDefaults(), { sessionId: 's', profileId: 'openai' }, new AbortController().signal);
  assert.equal(ready?.ready, false);
  assert.equal(ready?.reason, audioAccountMessages.quota_exhausted);
  const prefix = "Error invoking remote method 'lingxi:realtime-audio': Error: ";
  assert.equal(audioAccountIssue(prefix + ready?.reason), 'quota_exhausted');
  assert.equal(audioAccountIssue(prefix + ready?.reason + ' private data'), undefined);
});


test('a per-item preview rejection retains quota without hiding a good sibling or leaking provider text', async () => {
  const { service } = host(({request}) => request.kind === 'realtime'
    ? { error: { kind: 'unavailable', reasonCode: 'quota_exhausted', message: 'private' } }
    : { ...capability, ...(request.kind === 'recognition' ? { accountIssue: 'quota_exhausted' } : {}) },
    undefined, true);
  const state = await service.capabilities(audioConfigurationDefaults());
  assert.equal(state.realtimeReadiness?.reason, audioAccountMessages.quota_exhausted);
  assert.equal(state.providerIssues?.recognition, 'quota_exhausted');
  assert.equal(state.providerCapabilities?.find(c => c.kind === 'speech')?.readiness, 'ready');
  assert.equal(JSON.stringify(state).includes('private'), false);
});

test('independent audio routes report the exhausted side first and retain healthy dictation', async () => {
  const cfg = audioConfigurationDefaults();
  cfg.recognition.source = cfg.speech.source = 'provider';
  cfg.speech.cloud = { binding: 'explicit_profile', profileId: 'account.B', modelId: null };
  const session = { sessionId: 'fixture', profileId: 'openai',
    accountScope: JSON.stringify({ store_scope: 'store', account_id: 'A', identity_generation: 1 }) };
  const accounts = ['A', 'B'].map(accountId => ({
    accountId, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key' as const,
    displayName: 'Test', userPriority: 0, configRevision: 1, identityGeneration: 1, enabled: true,
    credentialRef: { storeScope: 'store', secretRef: 'acct.' + accountId },
  }));
  const providerAccounts = { storeScope: 'store', accounts, configRevision: 1, health: [
    { accountId: 'B', identityGeneration: 1, status: 'quota_exhausted' as const, healthRevision: 1 },
  ] };
  const { service, requests } = host(() => ({ ...capability, profileId: 'openai' }), undefined, true);
  const reads: string[] = [];
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  let hold = true;
  service['options'].resolveProviderAccounts = async (_, select) => {
    const ids = select!(providerAccounts);
    assert.ok(ids);
    reads.push(...ids);
    if (hold) await slow;
    return { providerAccounts, providerAccountCredentials: {} };
  };
  const updates: Awaited<ReturnType<typeof service.capabilities>>[] = [];
  const first = await service.capabilities(cfg, session, { onComplete: result => updates.push(result) });
  assert.equal(first.providerIssues?.speech, 'quota_exhausted');
  assert.deepEqual(reads, ['A']);
  assert.equal(requests.length, 0);
  hold = false;
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(updates.length, 1);
  assert.equal(updates[0].providerCapabilities?.[0].kind, 'recognition');
  assert.equal(updates[0].providerCapabilities?.[0].readiness, 'ready');
  assert.equal(updates[0].providerIssues?.speech, 'quota_exhausted');
  assert.equal(first.providerCapabilities?.length, 0);
  // Identical provider and model, distinct keys. Only the explicit target is eligible.
  await assert.rejects(service.probeOperation('speech', cfg, session), /quota exhausted/);
  cfg.speech.cloud.profileId = 'account.A';
  await service.probeOperation('speech', cfg, session);
  assert.deepEqual(reads, ['A', 'A']);
  accounts[0].enabled = false;
  await assert.rejects(service.probeOperation('speech', cfg, session), /No cloud audio account/);
  assert.deepEqual(reads, ['A', 'A']);
});

test('a dormant provider preset is excluded from live and local previews', async () => {
  const config = audioConfigurationDefaults();
  config.conversation.mode = 'realtime';
  config.speech.source = 'provider';
  config.speech.cloud = { binding: 'explicit_profile', profileId: 'account.other', modelId: null };
  const { service, requests } = host(() => capability, undefined, true);
  assert.equal((await service.capabilities(config)).realtimeReadiness?.ready, true);
  assert.deepEqual(requests[0].request.map(r => r.kind), ['recognition', 'realtime']);
  config.conversation.mode = 'agent';
  config.speech.source = 'system';
  await service.capabilities(config, undefined, { onComplete: () => {} });
  assert.deepEqual(requests[1].request.map(r => r.kind), ['recognition']);
});

function splitVoiceAccounts(exhausted: 'text' | 'live') {
  const session = { sessionId: 's', profileId: 'openai-chatgpt', accountScope: 'unbound' };
  const providerAccounts = { storeScope: 'store', configRevision: 1, accounts: ['live', 'text'].map(accountId => ({
    accountId, providerId: 'openai', executionBindingId: accountId === 'live' ? 'openai-chatgpt' : 'openai',
    authKind: accountId === 'live' ? 'oauth' as const : 'api_key' as const,
    displayName: 'Studio', userPriority: 0, configRevision: 1, identityGeneration: 1, enabled: true,
    credentialRef: { storeScope: 'store', secretRef: 'acct.' + accountId },
  })), health: [{ accountId: exhausted, identityGeneration: 1, status: 'quota_exhausted' as const, healthRevision: 1 }] };
  return { session, providerAccounts };
}

test('an exhausted live OAuth selection never waits for dictation using a key in the same group', async () => {
  const { session, providerAccounts } = splitVoiceAccounts('live');
  for (const follow of [true, false]) {
    const cfg = audioConfigurationDefaults();
    cfg.conversation.mode = 'realtime';
    cfg.speech.source = 'system';
    cfg.recognition.source = follow ? 'automatic' : 'provider';
    if (!follow) cfg.recognition.cloud = cfg.conversation.cloud = { binding: 'explicit_profile', profileId: 'openai-chatgpt', modelId: null };
    const { service, requests } = host(() => capability, undefined, true);
    let release!: () => void;
    const slow = new Promise<void>(resolve => { release = resolve; });
    const reads: string[] = [];
    service['options'].resolveProviderAccounts = async (_, select) => {
      const ids = select!(providerAccounts);
      reads.push(...ids!);
      await slow;
      return { providerAccounts, providerAccountCredentials: {} };
    };
    const updates: Awaited<ReturnType<typeof service.capabilities>>[] = [];
    const pending = service.capabilities(cfg, session, { onComplete: result => updates.push(result) });
    try {
      const first = await Promise.race([pending, new Promise<undefined>(resolve =>
        setImmediate(() => setImmediate(() => resolve(undefined))))]);
      assert.equal(first?.realtimeReadiness?.reason, audioAccountMessages.quota_exhausted);
      assert.deepEqual(JSON.parse(first!.quotaScopes!.realtime!), {
        store_scope: 'store', account_id: 'live', identity_generation: 1,
      });
      assert.deepEqual(reads, ['text']);
      assert.equal(requests.length, 0);
    } finally { release(); }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(updates[0]?.realtimeReadiness?.reason, audioAccountMessages.quota_exhausted);
    assert.equal(updates[0]?.providerCapabilities?.[0]?.kind, 'recognition');
  }
});

test('draft preview streams quota before returning the completed capability list', async () => {
  const cfg = audioConfigurationDefaults();
  cfg.recognition.source = cfg.speech.source = 'provider';
  cfg.speech.cloud = { binding: 'explicit_profile', profileId: 'account.B', modelId: null };
  const session = { sessionId: 's', profileId: 'account.A', accountScope: 'unbound' };
  const providerAccounts = { storeScope: 's', configRevision: 1, accounts: ['A','B'].map(accountId => ({
    accountId, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key' as const, displayName: 'Work',
    enabled: true, identityGeneration: 1, userPriority: 0, configRevision: 1, credentialRef: { storeScope: 's', secretRef: accountId },
  })), health: [{ accountId: 'B', identityGeneration: 1, status: 'quota_exhausted' as const, healthRevision: 1 }] };
  const { service } = host(() => ({ ...capability, profileId: 'account.A' }));
  let resume!: () => void;
  const slow = new Promise<void>(yes => { resume = yes; });
  service['options'].resolveProviderAccounts = async (_, select) => {
    assert.deepEqual([...select!(providerAccounts)!], ['A']);
    await slow;
    return { providerAccounts, providerAccountCredentials: {} };
  };
  const updates: Awaited<ReturnType<typeof service.capabilities>>[] = [];
  const pending = service.capabilities(cfg, session, { settings: true, onProgress: preview => updates.push(preview) });
  try {
    await new Promise(resolve => setImmediate(() => setImmediate(resolve)));
    assert.equal(updates[0]?.providerIssues?.speech, 'quota_exhausted');
    assert.equal(JSON.parse(updates[0]!.quotaScopes!.speech!).account_id, 'B');
    assert.deepEqual(updates[0]?.providerCatalog, []);
  } finally { resume(); }
  const complete = await pending;
  assert.equal(complete.providerIssues?.speech, 'quota_exhausted');
  assert.equal(complete.providerCatalog?.[0]?.profileId, 'account.A');
  assert.deepEqual(updates[0]?.providerCatalog, []);
});

test('a depleted dictation key reports immediately while the live OAuth credential is pending', async () => {
  const { session, providerAccounts } = splitVoiceAccounts('text');
  for (const route of ['automatic', 'group', 'account']) {
    const cfg = audioConfigurationDefaults();
    cfg.conversation.mode = 'realtime';
    cfg.speech.source = 'system';
    cfg.recognition.source = route === 'automatic' ? 'automatic' : 'provider';
    if (route !== 'automatic') {
      cfg.recognition.cloud = { binding: 'explicit_profile', profileId: route === 'account' ? 'account.text' : 'openai-chatgpt', modelId: null };
    }
    const { service, requests } = host(() => capability, undefined, true);
    let release!: () => void;
    const slow = new Promise<void>(resolve => { release = resolve; });
    const reads: string[] = [];
    service['options'].resolveProviderAccounts = async (_, select) => {
      reads.push(...select!(providerAccounts)!);
      await slow;
      return { providerAccounts, providerAccountCredentials: {} };
    };
    const updates: Awaited<ReturnType<typeof service.capabilities>>[] = [];
    const pending = service.capabilities(cfg, session, { onComplete: result => updates.push(result) });
    try {
      const first = await Promise.race([pending, new Promise<undefined>(resolve =>
        setImmediate(() => setImmediate(() => resolve(undefined))))]);
      assert.equal(first?.providerIssues?.recognition, 'quota_exhausted', route);
      assert.equal(JSON.parse(first!.quotaScopes!.recognition!).account_id, 'text');
      assert.notEqual(first?.realtimeReadiness?.reason, audioAccountMessages.quota_exhausted);
      assert.deepEqual(reads, ['live']);
      assert.equal(requests.length, 0);
    } finally { release(); }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(updates[0]?.realtimeReadiness?.ready, true);
    assert.equal(updates[0]?.providerIssues?.recognition, 'quota_exhausted');
  }
});

const owner = { sessionId: 's', profileId: 'named-profile', accountScope: 'owner' };
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
test('identical overlapping probes share only live subprocesses, with independent snapshot values', async () => {
  const gate = Promise.withResolvers<typeof capability>();
  const f = host(() => gate.promise);
  const pending = Array.from({ length: 4 }, () => f.service.capabilities(audioConfigurationDefaults(), { ...owner }));
  await tick();
  assert.equal(f.requests.length, 1);
  gate.resolve(capability);
  const [first, second] = await Promise.all(pending);
  assert.deepEqual(first, second);
  assert.notEqual(first.providerCatalog?.[0]?.models, second.providerCatalog?.[0]?.models);
  await f.service.capabilities(audioConfigurationDefaults(), owner);
  assert.equal(f.requests.length, 2);
});

test('each subscriber can cancel independently and only the last cancellation kills the probes', async () => {
  const gate = Promise.withResolvers<typeof capability>();
  const f = host(() => gate.promise);
  const a = new AbortController();
  const b = new AbortController();
  const first = f.service.capabilities(audioConfigurationDefaults(), owner, a.signal);
  const second = f.service.capabilities(audioConfigurationDefaults(), owner, b.signal);
  await tick();
  assert.equal(f.requests.length, 1);
  a.abort();
  await assert.rejects(first, /cancelled/);
  assert.equal(f.kills, 0);
  b.abort();
  await assert.rejects(second, /cancelled/);
  assert.equal(f.kills, 1);
  const retry = f.service.capabilities(audioConfigurationDefaults(), owner);
  await tick();
  assert.equal(f.requests.length, 2);
  gate.resolve(capability);
  assert.equal((await retry).providerCapabilities?.length, 2);
});

test('automatic preflight never replaces explicit model admission or retries paid synthesis on failure', async () => {
  const f = host(input => input.kind === 'capabilities' ? capability
    : { error: { kind: 'quota_exhausted', message: 'not available' } });
  const config = audioConfigurationDefaults();
  const probe = await f.service.probeOperation('speech', config, owner);
  config.speech.cloud.modelId = probe!.capability.defaultModelId;
  const result = await f.service.execute('speech', config, { text: 'test' }, owner, new AbortController().signal);
  assert.equal(result.type, 'failed');
  assert.deepEqual(f.requests.map(row => [row.kind, row.request.cloud.modelId]), [
    ['capabilities', null], ['synthesize', 'tts'],
  ]);
});

test('standalone automatic audio never revives a stored manual account at dispatch', async () => {
  const config = audioConfigurationDefaults();
  config.speech.cloud = { binding: 'explicit_profile', profileId: 'openai', modelId: 'gpt-4o-mini-tts' };
  const { service, requests } = host(() => ({ error: { kind: 'unsupported', message: 'unsupported' } }));
  const session = { sessionId: 'test-session', profileId: 'openai-chatgpt', accountScope: 'unbound' };
  const result = await service.execute('speech', config, { text: 'test' }, session, new AbortController().signal);
  assert.deepEqual(requests.map(r => r.kind), ['synthesize']);
  assert.deepEqual(requests[0].request.cloud, { binding: 'follow_session', profileId: null, modelId: null });
  assert.deepEqual(requests[0].request.session, session);
  assert.equal(result.type, 'failed');
});

test('account hints come from the actual provider response and contain only a validated ID prefix', async () => {
  const id = 'aaaabbbb-2222-4333-8abc-123456789abc';
  const failure = { kind: 'provider_error', message: 'audio provider returned HTTP 429' };
  const config = audioConfigurationDefaults();
  config.speech.source = 'provider';
  for (const [response, expected] of [
    [{ error: failure, selectedAccountId: id }, ['aaaabbbb']],
    [{ error: failure, selectedAccountId: id + '-canary' }, []],
    [{ error: failure, selectedAccountId: 42 }, []],
    [{ error: failure }, []],
    [{ pcmBase64: 'AAA=', sampleRateHz: 24000, usageContext: {
      profileId: 'account.' + id, operationId: 'test', providerId: 'openai', modelId: 'tts',
    } }, ['aaaabbbb']],
  ] as const) {
    const selected: string[] = [];
    const { service, requests } = host(request => request.kind === 'capabilities' ? capability : response);
    const result = await service.execute('speech', config, { text: 'hello', onAccountPrefix: prefix => selected.push(prefix) }, owner, new AbortController().signal);
    assert.deepEqual(selected, expected);
    assert.deepEqual(requests.map(request => request.kind), ['synthesize']);
    assert.equal(JSON.stringify(result).includes(id), false);
  }
});

test('batch failures preserve structured authentication, binding, timeout and unsupported results per operation', async () => {
  for (const [bad, issue] of [
    [{ error: { kind: 'needs_configuration', message: 'the selected audio account requires authentication' } }, 'needs_auth'],
    [{ error: { kind: 'invalid_request', message: 'the audio account binding is no longer valid' } }, 'accounts_unavailable'],
    [{ error: { kind: 'unavailable', message: 'private-account' } }, 'service_error'],
    [{ error: { kind: 'timeout', message: 'private-account' } }, 'request_timeout'],
    [{ error: { kind: 'unavailable', reasonCode: 'quota_exhausted', message: 'private-account' } }, 'quota_exhausted'],
    [{ error: { kind: 'all_accounts_unavailable', accounts: [{ reasonCode: 'quota_exhausted' }, { reasonCode: 'needs_auth' }] } }, 'accounts_unavailable'],
    [{ malformed: true }, 'service_error'],
    [{ error: null }, 'service_error'],
    [{ error: { kind: 'unsupported', message: 'private-account' } }, undefined],
  ] as const) {
    const { service, requests } = host(({ request }) => request.kind === 'recognition' ? bad : capability);
    const cfg = audioConfigurationDefaults();
    cfg.recognition.source = cfg.speech.source = 'provider';
    const result = await service.capabilities(cfg, owner, { settings: true });
    assert.equal(result.providerIssues?.recognition, issue);
    assert.equal(result.providerCapabilities?.find(item => item.kind === 'speech')?.readiness, 'ready');
    if (!issue) assert.equal(result.providerCapabilities?.find(item => item.kind === 'recognition')?.readiness, 'unsupported');
    assert.equal(requests.length, 1);
    assert.doesNotMatch(JSON.stringify(result), /private-account/);
  }
});

test('configuration revision and authority changes isolate simultaneous batches', async () => {
  const gate = Promise.withResolvers<typeof capability>();
  const f = host(() => gate.promise);
  const config = audioConfigurationDefaults();
  const first = f.service.capabilities(config, owner, {}, 1);
  const second = f.service.capabilities(config, owner, {}, 2);
  await tick();
  f.service['options'].resolveProviderAccounts = async () => ({
    providerAccounts: { storeScope: 'rotated', configRevision: 2, accounts: [], health: [] }, providerAccountCredentials: {},
  });
  const rotated = f.service.capabilities(config, owner, {}, 2);
  await tick();
  assert.equal(f.requests.length, 3);
  gate.resolve(capability);
  await Promise.all([first, second, rotated]);
});
