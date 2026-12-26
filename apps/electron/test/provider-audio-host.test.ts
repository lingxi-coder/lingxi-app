import { fileURLToPath } from 'node:url';
import type { ProviderAccountLaunch } from '../src/main/provider-accounts';
import assert from 'node:assert/strict';
import { audioAccountIssue, audioAccountMessages } from '../src/shared/audioAccountIssue';
import { after, test } from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { spawn } from 'node:child_process';
import { ProviderAudioHost, type ProviderAudioHostOptions } from '../src/main/audio/providerAudioHost';
import { audioConfigurationDefaults } from '../src/shared/generatedAudioConfiguration';

// Every process in this file is mocked; binary discovery must not depend on a
// developer having built an unrelated workspace checkout.
const originalServerBin = process.env['LINGXI_BRIDGE_SERVER_BIN'];
process.env['LINGXI_BRIDGE_SERVER_BIN'] = fileURLToPath(new URL('./fixtures/provider-audio-host-mock-binary', import.meta.url));
after(() => {
  if (originalServerBin === undefined) delete process.env['LINGXI_BRIDGE_SERVER_BIN'];
  else process.env['LINGXI_BRIDGE_SERVER_BIN'] = originalServerBin;
});

function host(respond: (request: any) => unknown, accounts?: ProviderAccountLaunch,
  options: Partial<Pick<ProviderAudioHostOptions, 'resolveProviderAccounts' | 'realtimeSupported' | 'session'>> = {}) {
  const requests: any[] = [];
  const credentials: string[] = [];
  let kills = 0;
  const service = new ProviderAudioHost({
    realtimeSupported: () => realtime,
    resolveProviderAccounts: async () => accounts ?? { providerAccountHome: '/mock/home', providerAccounts: { storeScope: 'mock', configRevision: 0, accounts: [], health: [] }, providerAccountCredentials: {} },
    isPackaged: false, resourcesPath: '/unused', cwd: () => '/tmp',
    session: () => ({ sessionId: 'session', profileId: 'named-profile', accountScope: 'account' }),
    ...options,
    spawnProcess: ((bin, args, opts) => {
      assert.deepEqual(args, ['--audio-service-json']);
      assert.equal(opts.cwd, '/tmp');
      assert.ok(!String(bin).includes('secret'));
      const child = new EventEmitter() as any;
      child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
      child.kill = () => { kills++; child.emit('close', 0); };
      child.stdin.on('data', (bytes: Buffer) => {
        const request = JSON.parse(bytes.toString());
        assert.ok(Object.keys(request).every((key) => ['profilesJson', 'credentials', 'region', 'kind', 'request', 'audioBase64', 'mimeType', 'text', 'expectedVoice'].includes(key)), 'must match strict Rust envelope');
        requests.push(request);
        queueMicrotask(async () => { child.stdout.write(JSON.stringify(await respond(request))); child.emit('close', 0); });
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

const owner = { sessionId: 's', profileId: 'named-profile', accountScope: 'owner' };
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function launch(revision = 1, credential = 'fixture'): ProviderAccountLaunch {
  return {
    providerAccountHome: '/mock/home',
    providerAccounts: { storeScope: 'test', configRevision: revision, accounts: [], health: [] },
    providerAccountCredentials: { test: { credential_revision: 1, identity_generation: 1, kind: { kind: 'api_key', key: credential } } },
  };
}

test('a snapshot resolves accounts once and probes all routes independently, in parallel', async () => {
  let reads = 0;
  const gate = Promise.withResolvers<typeof capability>();
  const { service, requests } = host(({ request }) => {
    if (request.kind === 'recognition') return gate.promise;
    if (request.kind === 'speech') return { error: { kind: 'unavailable', message: 'unavailable' } };
    return capability;
  }, undefined, { resolveProviderAccounts: async () => { reads++; return launch(); }, realtimeSupported: () => true });
  const waiting = service.capabilities(audioConfigurationDefaults());
  await tick();
  assert.equal(reads, 1);
  assert.deepEqual(requests.map(r => r.request.kind), ['recognition', 'speech', 'realtime']);
  gate.resolve(capability);
  const snapshot = await waiting;
  assert.deepEqual(snapshot.providerCapabilities?.map(row => row.kind), ['recognition']);
  assert.equal(snapshot.realtimeReadiness?.ready, true);
});

test('a snapshot with no candidate routes never opens the credential store', async () => {
  let reads = 0;
  const { service, requests } = host(() => capability, undefined, {
    session: () => undefined,
    resolveProviderAccounts: async () => { reads++; return launch(); },
  });
  assert.deepEqual((await service.capabilities(audioConfigurationDefaults())).providerCatalog, []);
  assert.equal(reads, 0);
  assert.equal(requests.length, 0);
});

test('identical overlapping probes share only live subprocesses, with independent snapshot values', async () => {
  const gate = Promise.withResolvers<typeof capability>();
  const f = host(() => gate.promise);
  const pending = Array.from({ length: 4 }, () => f.service.capabilities(audioConfigurationDefaults(), { ...owner }));
  await tick();
  assert.equal(f.requests.length, 2);
  gate.resolve(capability);
  const [first, second] = await Promise.all(pending);
  assert.deepEqual(first, second);
  assert.notEqual(first.providerCatalog?.[0]?.models, second.providerCatalog?.[0]?.models);
  await f.service.capabilities(audioConfigurationDefaults(), owner);
  assert.equal(f.requests.length, 4);
});

test('each subscriber can cancel independently and only the last cancellation kills the probes', async () => {
  const gate = Promise.withResolvers<typeof capability>();
  const f = host(() => gate.promise);
  const a = new AbortController();
  const b = new AbortController();
  const first = f.service.capabilities(audioConfigurationDefaults(), owner, a.signal);
  const second = f.service.capabilities(audioConfigurationDefaults(), owner, b.signal);
  await tick();
  assert.equal(f.requests.length, 2);
  a.abort();
  await assert.rejects(first, /cancelled/);
  assert.equal(f.kills, 0);
  b.abort();
  await assert.rejects(second, /cancelled/);
  assert.equal(f.kills, 2);
  const retry = f.service.capabilities(audioConfigurationDefaults(), owner);
  await tick();
  assert.equal(f.requests.length, 4);
  gate.resolve(capability);
  assert.equal((await retry).providerCapabilities?.length, 2);
});

test('cancelling a draft leaves a matching live preflight running, scoped to its captured revision', async () => {
  const gate = Promise.withResolvers<typeof capability>();
  const f = host(() => gate.promise);
  const controller = new AbortController();
  const config = audioConfigurationDefaults();
  const draft = f.service.capabilities(config, owner, controller.signal, 1);
  const matching = f.service.probeOperation('speech', config, owner, undefined, 1);
  const updated = f.service.probeOperation('speech', config, owner, undefined, 2);
  await tick();
  assert.equal(f.requests.length, 3);
  controller.abort();
  await assert.rejects(draft, /cancelled/);
  assert.equal(f.kills, 1, 'only the recognition probe lost all subscribers');
  gate.resolve(capability);
  for (const probe of await Promise.all([matching, updated])) assert.equal(probe?.capability.readiness, 'ready');
});

test('in-flight capability joins respect account rotation, session identity, revisions and request options', async () => {
  let accounts = launch();
  const gate = Promise.withResolvers<typeof capability>();
  const f = host(() => gate.promise, undefined, { resolveProviderAccounts: async () => accounts });
  const config = audioConfigurationDefaults();
  const pending = [
    f.service.capabilities(config, owner, undefined, 1),
    f.service.capabilities(config, owner, undefined, 2),
    f.service.capabilities(config, { ...owner, sessionId: 'other' }, undefined, 1),
    f.service.capabilities(config, { ...owner, accountScope: 'other' }, undefined, 1),
    f.service.capabilities(config, { ...owner, profileId: 'other' }, undefined, 1),
    f.service.capabilities({ ...config, language: 'ja-JP' }, owner, undefined, 1),
    // Only speech depends on rate and its model. Recognition stays shared.
    f.service.capabilities({ ...config, rate: 1.5 }, owner, undefined, 1),
    f.service.capabilities({ ...config, speech: { ...config.speech, source: 'provider',
      cloud: { ...config.speech.cloud, modelId: 'explicit' } } }, owner, undefined, 1),
  ];
  await tick();
  assert.equal(f.requests.length, 14);
  accounts = launch(2);
  pending.push(f.service.capabilities(config, owner, undefined, 1));
  accounts = launch(2, 'rotated');
  pending.push(f.service.capabilities(config, owner, undefined, 1));
  await tick();
  assert.equal(f.requests.length, 18);
  gate.resolve(capability);
  await Promise.all(pending);
});

test('the snapshot deadline includes a hung credential prompt and ignores any late account result', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = Promise.withResolvers<ProviderAccountLaunch>();
  let received: AbortSignal | undefined;
  const f = host(() => capability, undefined, {
    resolveProviderAccounts: signal => { received = signal; return gate.promise; }, realtimeSupported: () => true,
  });
  const waiting = f.service.capabilities(audioConfigurationDefaults());
  t.mock.timers.tick(120_000);
  const snapshot = await waiting;
  assert.equal(received?.aborted, true);
  assert.deepEqual(snapshot.providerCapabilities, []);
  assert.equal(snapshot.realtimeReadiness?.ready, false);
  gate.resolve(launch());
  await tick();
  assert.equal(f.requests.length, 0);
});

test('only unfinished probes are stopped at the original deadline after slow account loading', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = Promise.withResolvers<ProviderAccountLaunch>();
  const f = host(({ request }) => request.kind === 'recognition' ? new Promise(() => {}) : capability,
    undefined, { resolveProviderAccounts: () => gate.promise, realtimeSupported: () => true });
  const waiting = f.service.capabilities(audioConfigurationDefaults());
  t.mock.timers.tick(115_000);
  gate.resolve(launch());
  await tick();
  assert.equal(f.requests.length, 3);
  t.mock.timers.tick(5_000);
  const snapshot = await waiting;
  assert.equal(f.kills, 1);
  assert.deepEqual(snapshot.providerCatalog?.map(row => row.kind), ['speech']);
  assert.equal(snapshot.realtimeReadiness?.ready, true);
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
    ['capabilities', null], ['capabilities', 'tts'], ['synthesize', 'tts'],
  ]);
});

test('standalone automatic audio never revives a stored manual account at dispatch', async () => {
  const config = audioConfigurationDefaults();
  config.speech.cloud = { binding: 'explicit_profile', profileId: 'openai', modelId: 'gpt-4o-mini-tts' };
  const { service, requests } = host(() => ({ ...capability, supported: false, readiness: 'unsupported' }));
  const session = { sessionId: 'test-session', profileId: 'openai-chatgpt', accountScope: 'unbound' };
  const result = await service.execute('speech', config, { text: 'test' }, session, new AbortController().signal);
  assert.deepEqual(requests.map(r => r.kind), ['capabilities']);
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
    assert.equal(requests.length, 2);
    assert.equal(JSON.stringify(result).includes(id), false);
  }
});
