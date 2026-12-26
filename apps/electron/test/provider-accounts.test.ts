import { buildCredentialEnvelope } from '../src/main/host-utils.ts';
import { orderedProviderAccounts, parseProviderAccountRouting } from '../src/shared/providerAccounts.ts';
import { providerById } from '../src/shared/providers.ts';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DesktopProviderAccounts, providerAccountRenewFailureCode, providerAccountSessionStore, runtimeAccountCredential, withFileRefreshIntents, withProviderAccountLock } from '../src/main/provider-accounts.ts';
import { ProviderAudioHost } from '../src/main/audio/providerAudioHost';
import { audioConfigurationDefaults } from '../src/shared/generatedAudioConfiguration';
import { CodexTokenManager } from '../src/main/codex-tokens.ts';
import type { ProviderCredentialBroker } from '../src/main/credential-broker.ts';
import type { ProviderAccountCommand, ProviderAccountSnapshot, ProviderSignInProgress } from '../src/shared/providerAccounts.ts';

const NOW = 1_000_000_000_000;
const A = 'acct.11111111-1111-4111-8111-111111111111';
const B = 'acct.22222222-2222-4222-8222-222222222222';
function broker() {
  const values = new Map<string, string>();
  const writes: string[] = [];
  let failWrites = false;
  return { values, writes, get failWrites() { return failWrites; }, set failWrites(value) { failWrites = value; },
    health: async () => ({ protocolVersion: 1, buildVersion: 'test' }),
    listStatus: async (ids: readonly string[]) => ids.map(providerId => ({ providerId, configured: values.has(providerId) })),
    resolve: async (id: string) => values.get(id),
    preview: async (providerId: string) => ({ providerId, configured: values.has(providerId) }),
    set: async (id: string, value: string) => { if (failWrites && !id.endsWith('.intent')) throw new Error('mock storage failure'); writes.push(id); values.set(id, value); return { providerId: id, configured: true }; },
    delete: async (id: string) => { writes.push(`delete:${id}`); values.delete(id); },
    listPluginSecrets: async () => [], previewPluginSecret: async () => ({ pluginId: '', key: '', configured: false }),
    resolvePluginSecret: async () => undefined, setPluginSecret: async () => ({ pluginId: '', key: '', configured: false }), deletePluginSecret: async () => {},
  } satisfies ProviderCredentialBroker & { values: Map<string, string>; writes: string[]; failWrites: boolean };
}
const fresh = { access_token: 'access-a', refresh_token: 'refresh-a', expires_at: NOW / 1000 + 3600, account_id: 'upstream-a', subject: 'user-a', fedramp: false };
function fixture(lockRoot?: string, fetch?: typeof globalThis.fetch, usage: Pick<ConstructorParameters<typeof DesktopProviderAccounts>[0], 'identityFetch' | 'customProfiles' | 'queryLimits' | 'queryHistory' | 'accountHome' | 'providerDefinition' | 'configuredApiBinding'> = {}) {
  const storage = broker();
  const accountStorage = storage;
  let publishHook: (versions: readonly import('../src/main/provider-accounts').ProviderAccountCredentialVersion[]) => Promise<void> = async () => {};
  const tokens = new CodexTokenManager({ store: providerAccountSessionStore(accountStorage, undefined, version => publishHook([version])), now: () => NOW, ...(fetch ? { fetch } : {}) });
  let data: ProviderAccountSnapshot = { storeScope: 'mock-broker', configRevision: 0, accounts: [], health: [] };
  let session = fresh;
  let loginHook: (signal: AbortSignal, onAuthorized: () => void) => Promise<typeof fresh> = async (_signal, onAuthorized) => { onAuthorized(); return session; };
  let changedHook: (snapshot: ProviderAccountSnapshot) => Promise<void> = async () => {};
  const registry = async (request: ProviderAccountCommand) => {
    if (request.action === 'list') return structuredClone(data);
    assert.equal(request.expectedRevision, data.configRevision);
    const revision = ++data.configRevision;
    if (request.action === 'add') data.accounts.push({ accountId: request.accountId!, providerId: request.providerId!, displayName: request.displayName!, authKind: request.authKind!,
      executionBindingId: request.executionBindingId!, credentialRef: { storeScope: data.storeScope, secretRef: `acct.${request.accountId}` }, enabled: true, userPriority: data.accounts.length, configRevision: revision, identityGeneration: 1 });
    else if (request.action === 'set_credential' || request.action === 'logout') { const account = data.accounts.find(a => a.accountId === request.accountId)!; account.identityGeneration++; account.configRevision = revision; }
    else if (request.action === 'remove') data.accounts = data.accounts.filter(a => a.accountId !== request.accountId);
    else if (request.action === 'reorder') for (const account of data.accounts) account.userPriority = request.accountIds!.indexOf(account.accountId);
    else if (request.action === 'enable') data.accounts.find(a => a.accountId === request.accountId)!.enabled = request.enabled!;
    else if (request.action === 'update' && request.displayName) data.accounts.find(a => a.accountId === request.accountId)!.displayName = request.displayName;
    return structuredClone(data);
  };
  const service = new DesktopProviderAccounts({ ...usage, withAccountMutationLock: lockRoot ? (id, operation) => withProviderAccountLock(lockRoot, id, operation) : undefined, registry, broker: accountStorage, tokens, login: (signal, onAuthorized) => loginHook(signal, onAuthorized), changed: snapshot => changedHook(snapshot), publishVersions: versions => publishHook(versions), probe: async () => {} });
  return { service, storage, tokens, registry, set publish(value: typeof publishHook) { publishHook = value; }, set login(value: typeof loginHook) { loginHook = value; }, set changed(value: typeof changedHook) { changedHook = value; }, set session(value: typeof fresh) { session = value; }, mutateRevision() { data.configRevision++; } };
}

test('usage reads only enabled OAuth limits and keeps inference and reporting credentials separate', async t => {
  const limits = t.mock.fn(async (grant: {accessToken: string}) => {
    assert.equal(grant.accessToken, 'access-a');
    return { week: { usedPercent: 68, resetsAt: null }, month: null };
  });
  const { service } = fixture(undefined, undefined, { queryLimits: limits });
  t.after(() => service.dispose());
  await service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key', displayName: 'Metered' }, 'key-a');
  const saved = await service.command({ action: 'add', expectedRevision: 1, providerId: 'openai', executionBindingId: 'openai-chatgpt', authKind: 'oauth', displayName: 'My plan' });
  const loaded = await service.usageAccounts();
  assert.deepEqual(loaded.providers.map(p => p.id), ['openai']);
  assert.equal(loaded.accounts.length, 1);
  assert.equal(loaded.accounts[0].name, 'My plan');
  assert.deepEqual(loaded.accounts[0].week, { usedPercent: 68, resetsAt: null });
  assert.equal(loaded.accounts[0].month, null);
  const id = saved.accounts.find(account => account.authKind === 'oauth')!.accountId;
  await service.command({ action: 'enable', expectedRevision: saved.configRevision, accountId: id, enabled: false });
  assert.equal((await service.usageAccounts()).accounts[0].state, 'disabled');
  assert.equal(limits.mock.callCount(), 1);
  assert.doesNotMatch(JSON.stringify(loaded), /access-a|key-a|refresh-a/);
});

test('chat weekly limits share one selected credential read under the mutation lock', async t => {
  const lockRoot = await mkdtemp(join(tmpdir(), 'weekly-account-lock-'));
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const queryLimits = t.mock.fn(async (grant: { accessToken: string; organizationId?: string }) => {
    assert.deepEqual(grant, { accessToken: 'access-a', organizationId: 'upstream-a', fedramp: false });
    started.resolve();
    await release.promise;
    return { week: { usedPercent: 0, resetsAt: null }, month: null };
  });
  const f = fixture(lockRoot, undefined, { queryLimits });
  t.after(async () => { release.resolve(); await f.service.dispose(); await rm(lockRoot, { recursive: true, force: true }); });
  await f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key' }, 'other-key');
  const snapshot = await f.service.command({ action: 'add', expectedRevision: 1, providerId: 'openai', executionBindingId: 'openai-chatgpt', authKind: 'oauth' });
  const account = snapshot.accounts.find(a => a.authKind === 'oauth')!;
  const key = { id: account.accountId, scope: snapshot.storeScope, generation: account.identityGeneration };
  const reference = account.credentialRef.secretRef;
  await f.tokens.current(reference);
  t.mock.method(f.service, 'snapshot', () => assert.fail('unexpected projected directory'));
  t.mock.method(f.storage, 'listStatus', () => assert.fail('unexpected broker listing'));
  const reads = t.mock.method(f.storage, 'resolve');
  const pending = t.mock.method(f.tokens, 'hasPendingCommit');
  f.publish = async () => assert.fail('fresh quota read published a credential revision');

  await assert.rejects(f.service.accountWeek({ ...key, scope: 'another-store' }));
  const first = f.service.accountWeek(key);
  const second = f.service.accountWeek({ ...key });
  const windows = f.service.accountLimits(key);
  await started.promise;
  release.resolve();
  assert.deepEqual(await Promise.all([first, second]), [0, 0].map(usedPercent => ({ usedPercent, resetsAt: null })));
  assert.deepEqual(await windows, { week: { usedPercent: 0, resetsAt: null }, month: null });
  assert.equal(queryLimits.mock.callCount(), 1);
  const refs = reads.mock.calls.map(call => call.arguments[0]);
  assert.equal(refs.filter(ref => ref === reference).length, 1);
  assert.ok(refs.every(ref => [reference, `${reference}.mutation`, `${reference}.intent`].includes(ref)));
  assert.deepEqual(pending.mock.calls.map(call => call.arguments[0]), [reference, reference]);
});

test('Settings and chat share one 401 rotation while Settings retains every quota window', async t => {
  const firstQuery = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const windows = {
    week: { usedPercent: 48, resetsAt: null },
    month: { usedPercent: 32, resetsAt: null },
    monthlyCredits: { usedPercent: 12, resetsAt: null, unit: 'credits' as const },
  };
  const refresh = t.mock.fn(async () => Response.json({ access_token: 'rotated-access', refresh_token: 'rotated-refresh', expires_in: 3600 }));
  const queried: string[] = [];
  const f = fixture(undefined, refresh, { queryLimits: async grant => {
    queried.push(grant.accessToken);
    if (grant.accessToken === 'access-a') {
      firstQuery.resolve();
      await release.promise;
      return { status: 'unauthorized' };
    }
    return windows;
  } });
  t.after(async () => { release.resolve(); await f.service.dispose(); });
  const snapshot = await f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai-chatgpt', authKind: 'oauth' });
  const account = snapshot.accounts[0];
  const dashboard = f.service.usageAccounts();
  await firstQuery.promise;
  const weekly = f.service.accountWeek({ id: account.accountId, scope: snapshot.storeScope, generation: account.identityGeneration });
  release.resolve();
  const [report, week] = await Promise.all([dashboard, weekly]);
  assert.equal(report.accounts[0].state, 'ready');
  assert.deepEqual(report.accounts[0].week, windows.week);
  assert.deepEqual(report.accounts[0].month, windows.month);
  assert.deepEqual(report.accounts[0].monthlyCredits, windows.monthlyCredits);
  assert.deepEqual(week, windows.week);
  assert.deepEqual(queried, ['access-a', 'rotated-access']);
  assert.equal(refresh.mock.callCount(), 1);
});

test('chat discards a provider reply when its account changes or begins a credential update', async t => {
  for (const change of ['disabled', 'generation', 'pending'] as const) {
    await t.test(change, async t => {
      let mutate = async () => {};
      const f = fixture(undefined, undefined, { queryLimits: async () => {
        await mutate();
        return { week: { usedPercent: 60, resetsAt: null }, month: null };
      } });
      t.after(() => f.service.dispose());
      const snapshot = await f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai-chatgpt', authKind: 'oauth' });
      const account = snapshot.accounts[0];
      mutate = async () => {
        if (change === 'pending') f.storage.values.set(`${account.credentialRef.secretRef}.mutation`, '{}');
        else await f.registry({ action: change === 'generation' ? 'set_credential' : 'enable', accountId: account.accountId, expectedRevision: snapshot.configRevision, enabled: false });
      };
      await assert.rejects(f.service.accountWeek({ id: account.accountId, scope: snapshot.storeScope, generation: account.identityGeneration }));
    });
  }
});

test('a rejected weekly quota token retries once against the current credential revision', async t => {
  for (const scenario of ['recovered', 'rejected again', 'already rotated', 'refresh rejected', 'service error'] as const) {
    await t.test(scenario, async t => {
      const refresh = t.mock.fn(async () => scenario === 'refresh rejected'
        ? Response.json({ error: 'invalid_grant' }, { status: 400 })
        : Response.json({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600 }));
      let rotateElsewhere = () => {};
      const queried: string[] = [];
      const f = fixture(undefined, refresh, { queryLimits: async grant => {
        queried.push(grant.accessToken);
        if (scenario === 'service error') throw new Error('Quota service unavailable.');
        if (queried.length === 1) {
          if (scenario === 'already rotated') rotateElsewhere();
          return { status: 'unauthorized' };
        }
        if (scenario === 'rejected again') return { status: 'unauthorized' };
        return { week: { usedPercent: 40, resetsAt: null }, month: null };
      } });
      t.after(() => f.service.dispose());
      const snapshot = await f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai-chatgpt', authKind: 'oauth' });
      const account = snapshot.accounts[0], reference = account.credentialRef.secretRef;
      rotateElsewhere = () => {
        const record = JSON.parse(f.storage.values.get(reference)!);
        record.credential_revision++;
        record.kind.access_token = 'new-access';
        f.storage.values.set(reference, JSON.stringify(record));
      };
      const result = f.service.accountWeek({ id: account.accountId, scope: snapshot.storeScope, generation: account.identityGeneration });
      if (scenario === 'service error') await assert.rejects(result);
      else if (scenario === 'rejected again' || scenario === 'refresh rejected') assert.deepEqual(await result, { status: 'needs_auth' });
      else assert.deepEqual(await result, { usedPercent: 40, resetsAt: null });
      assert.deepEqual(queried, scenario === 'refresh rejected' || scenario === 'service error' ? ['access-a'] : ['access-a', 'new-access']);
      assert.equal(refresh.mock.callCount(), scenario === 'already rotated' || scenario === 'service error' ? 0 : 1);
    });
  }
});

test('an official history is cached for the same account binding without its management key', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'provider-usage-'));
  const queryHistory = t.mock.fn(async (query: { managementCredential: string }) => {
    assert.equal(query.managementCredential, 'report-credential');
    return { state: 'available' as const, scope: 'organization' as const, observedAt: NOW, days: [] };
  });
  const { service } = fixture(undefined, undefined, { accountHome: async () => dir, queryHistory });
  t.after(async () => { await service.dispose(); await rm(dir, { recursive: true, force: true }); });
  const added = await service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key', displayName: 'API key' }, 'inference-only');
  const query = { provider: 'openai', managementCredential: 'report-credential' };
  const history = await service.queryUsage(query);
  assert.deepEqual((await service.usageAccounts()).providers[0].history, history);
  assert.doesNotMatch(await readFile(join(dir, 'usage', 'openai.json'), 'utf8'), /report-credential|inference-only/);
  await service.command({ action: 'enable', expectedRevision: added.configRevision, accountId: added.accounts[0].accountId, enabled: false });
  assert.equal((await service.usageAccounts()).providers[0].history, undefined);
  await assert.rejects(service.queryUsage(query));
  assert.equal(queryHistory.mock.callCount(), 1);
});

test('two API accounts have independent Broker slots; ordering and deletion preserve the other account', async () => {
  const { service, storage } = fixture();
  let snapshot = await service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key', displayName: 'A' }, 'key-a');
  snapshot = await service.command({ action: 'add', expectedRevision: snapshot.configRevision, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key', displayName: 'B' }, 'key-b');
  const [a, b] = snapshot.accounts;
  assert.notEqual(a.credentialRef.secretRef, b.credentialRef.secretRef);
  snapshot = await service.command({ action: 'reorder', expectedRevision: snapshot.configRevision, providerId: 'openai', accountIds: [b.accountId, a.accountId] });
  assert.equal(snapshot.accounts.find(row => row.accountId === b.accountId)?.userPriority, 0);
  snapshot = await service.command({ action: 'remove', expectedRevision: snapshot.configRevision, accountId: a.accountId });
  assert.equal(storage.values.has(a.credentialRef.secretRef), false);
  assert.equal(JSON.parse(storage.values.get(b.credentialRef.secretRef)!).kind.key, 'key-b');
  assert.equal(snapshot.accounts.length, 1);
});

test('reordering commits while runtime delivery is still pending', { timeout: 3000 }, async () => {
  const f = fixture();
  const add = (expectedRevision: number, displayName: string) => f.service.command({
    action: 'add', expectedRevision, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key', displayName,
  }, 'key-' + displayName);
  const first = await add(0, 'A');
  const second = await add(first.configRevision, 'B');
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  let started = false;
  f.changed = async () => { started = true; await pending; };
  try {
    const accountIds = second.accounts.map(row => row.accountId).reverse();
    const saved = await f.service.command({ action: 'reorder', expectedRevision: second.configRevision, providerId: 'openai', accountIds });
    assert.ok(started);
    assert.equal(saved.accounts.find(row => row.accountId === accountIds[0])?.userPriority, 0);
    assert.equal((await f.service.snapshot()).configRevision, saved.configRevision);
  } finally { finish(); }
});

test('status reads do not write Broker credentials and snapshots contain no secrets', async () => {
  const { service, storage } = fixture();
  await service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key' }, 'private-key-a');
  storage.writes.length = 0;
  const snapshot = await service.snapshot();
  assert.equal(storage.writes.length, 0);
  assert.equal(JSON.stringify(snapshot).includes('private-key-a'), false);
});

test('Qwen saves and reconnects each regional key in the catalog group while retaining the execution binding', async t => {
  for (const [binding, group, custom] of [['qwen','qwen-cn',false],['qwen-intl','qwen-sg',false],['qwen','qwen',true]] as const) {
    const f = fixture(undefined,undefined,{
      providerDefinition: id => ({...providerById('openai')!, id, available:true}),
      configuredApiBinding: () => custom,
    });
    t.after(() => f.service.dispose());
    const saved = await f.service.command({action:'add',providerId:binding,executionBindingId:binding,authKind:'api_key',expectedRevision:0}, 'first');
    const [account] = orderedProviderAccounts(saved, binding);
    assert.equal(account.providerId,group);
    assert.equal(account.executionBindingId,binding);
    await f.service.command({action:'reconnect',accountId:account.accountId,expectedRevision:saved.configRevision},'rotated');
    const launch = await f.service.launchApiKeyAccount(account.accountId,group,binding);
    assert.deepEqual(launch.providerAccountCredentials[account.accountId].kind,{kind:'api_key',key:'rotated'});
  }
});

test('selected API-key loading never probes or refreshes unrelated accounts', async () => {
  const f = fixture();
  try {
    let snapshot = await f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key' }, 'selected-key');
    snapshot = await f.service.command({ action: 'add', expectedRevision: snapshot.configRevision, providerId: 'openai', executionBindingId: 'openai-chatgpt', authKind: 'oauth' });
    const selected = snapshot.accounts[0], reads: string[] = [], pendingChecks: string[] = [];
    const resolve = f.storage.resolve;
    f.storage.resolve = async reference => { reads.push(reference); return resolve(reference); };
    f.storage.listStatus = async () => { throw new Error('Unrelated credential presence must not be probed'); };
    f.tokens.hasPendingCommit = async reference => { pendingChecks.push(reference); return false; };
    f.tokens.current = async () => { throw new Error('Unrelated OAuth refresh must not run'); };
    const versions: string[] = [];
    f.publish = async rows => { versions.push(...rows.map(row => row.accountId)); };
    const launch = await f.service.launchApiKeyAccount(selected.accountId, 'openai', 'openai');
    assert.deepEqual(Object.keys(launch.providerAccountCredentials), [selected.accountId]);
    assert.deepEqual(reads, [`${selected.credentialRef.secretRef}.mutation`, selected.credentialRef.secretRef]);
    assert.deepEqual(pendingChecks, [selected.credentialRef.secretRef]);
    assert.deepEqual(versions, [selected.accountId]);
    assert.deepEqual(launch.providerAccountCredentials[selected.accountId].kind, { kind: 'api_key', key: 'selected-key' });
  } finally { await f.service.dispose(); }
});

test('selected API-key loading excludes disabled, mismatched and pending credentials', async () => {
  for (const failure of ['disabled', 'provider', 'binding', 'identity', 'kind', 'pending'] as const) {
    const f = fixture();
    try {
      const snapshot = await f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key' }, 'selected-key');
      const account = snapshot.accounts[0], reference = account.credentialRef.secretRef;
      if (failure === 'disabled') await f.service.command({ action: 'enable', expectedRevision: snapshot.configRevision, accountId: account.accountId, enabled: false });
      if (failure === 'identity' || failure === 'kind') {
        const stored = JSON.parse(f.storage.values.get(reference)!);
        if (failure === 'identity') stored.identity_generation++;
        else stored.kind = { kind: 'oauth', ...fresh, issuer: 'https://auth.openai.com', scopes: [] };
        f.storage.values.set(reference, JSON.stringify(stored));
      }
      if (failure === 'pending') f.storage.values.set(`${reference}.mutation`, '{}');
      f.tokens.current = async () => { throw new Error('OAuth refresh must not run'); };
      const launch = await f.service.launchApiKeyAccount(account.accountId, failure === 'provider' ? 'other' : 'openai', failure === 'binding' ? 'other' : 'openai');
      assert.deepEqual(Object.keys(launch.providerAccountCredentials), [], failure);
    } finally { await f.service.dispose(); }
  }
});

test('selected API-key loading rechecks account metadata after acquiring its mutation lock', async () => {
  const f = fixture();
  try {
    const snapshot = await f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key' }, 'selected-key');
    const account = snapshot.accounts[0];
    const options = (f.service as unknown as { options: { withAccountMutationLock: (reference: string, operation: () => Promise<void>) => Promise<void> } }).options;
    options.withAccountMutationLock = async (_reference, operation) => {
      await f.registry({ action: 'enable', expectedRevision: snapshot.configRevision, accountId: account.accountId, enabled: false });
      await operation();
    };
    const launch = await f.service.launchApiKeyAccount(account.accountId, 'openai', 'openai');
    assert.deepEqual(Object.keys(launch.providerAccountCredentials), []);
  } finally { await f.service.dispose(); }
});

test('two OAuth identities coexist; duplicate login cannot overwrite an existing grant', async () => {
  const f = fixture();
  let snapshot = await f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai-chatgpt', authKind: 'oauth', displayName: 'A' });
  f.session = { ...fresh, access_token: 'access-b', refresh_token: 'refresh-b', account_id: 'upstream-b', subject: 'user-b' };
  snapshot = await f.service.command({ action: 'add', expectedRevision: snapshot.configRevision, providerId: 'openai', executionBindingId: 'openai-chatgpt', authKind: 'oauth', displayName: 'B' });
  const saved = new Map(f.storage.values);
  await assert.rejects(f.service.command({ action: 'add', expectedRevision: snapshot.configRevision, providerId: 'openai', executionBindingId: 'openai-chatgpt', authKind: 'oauth' }), /already added/);
  assert.deepEqual(f.storage.values, saved);
  f.tokens.dispose();
});

test('reconnecting as another OAuth subject refuses to replace the original account', async () => {
  const f = fixture();
  const snapshot = await f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai-chatgpt', authKind: 'oauth' });
  f.session = { ...fresh, account_id: 'different', subject: 'different' };
  const saved = new Map(f.storage.values);
  await assert.rejects(f.service.command({ action: 'reconnect', expectedRevision: snapshot.configRevision, accountId: snapshot.accounts[0].accountId }), /different account/);
  assert.deepEqual(f.storage.values, saved);
  f.tokens.dispose();
});

test('named accounts refresh independently and never send the refresh token to the runtime', async () => {
  const storage = broker();
  const writes = providerAccountSessionStore(storage);
  await writes.set(A, JSON.stringify({ ...fresh, expires_at: NOW / 1000 + 1 }));
  await writes.set(B, JSON.stringify({ ...fresh, account_id: 'b', expires_at: NOW / 1000 + 1, refresh_token: 'refresh-b' }));
  const exchanged: string[] = [];
  const tokens = new CodexTokenManager({ store: writes, now: () => NOW, fetch: (async (_url, init) => {
    const request = JSON.parse(String(init?.body)); exchanged.push(request.refresh_token);
    return new Response(JSON.stringify({ access_token: `new-${request.refresh_token}`, refresh_token: `rotated-${request.refresh_token}`, expires_in: 3600 }));
  }) as typeof fetch });
  await Promise.all([tokens.current(A), tokens.current(A), tokens.current(B), tokens.current(B)]);
  assert.deepEqual(exchanged.sort(), ['refresh-a', 'refresh-b']);
  const wire = runtimeAccountCredential(JSON.parse(storage.values.get(A)!));
  assert.equal(wire.kind.kind, 'oauth');
  assert.equal(JSON.stringify(wire).includes('rotated-'), false);
  assert.equal(wire.kind.kind === 'oauth' && wire.kind.access_token, 'new-refresh-a');
  if (wire.kind.kind === 'oauth') assert.equal(wire.kind.refresh_token, null);
});

test('failed rotation persistence publishes nothing and retries saving the new grant without exchanging again', async () => {
  const storage = broker(); const writes = providerAccountSessionStore(storage);
  await writes.set(A, JSON.stringify({ ...fresh, expires_at: NOW / 1000 + 1 }));
  let exchanges = 0; const published: string[] = [];
  const tokens = new CodexTokenManager({ store: writes, now: () => NOW, fetch: (async () => { exchanges++; storage.failWrites = true;
    return new Response(JSON.stringify({ access_token: 'new-access', refresh_token: 'rotated-secret', expires_in: 3600 })); }) as typeof fetch });
  tokens.subscribe(session => { if (session) published.push(session.access_token); });
  await assert.rejects(tokens.current(A), /安全存储/);
  assert.deepEqual(published, []);
  assert.equal(storage.values.has(`${A}.intent`), true);
  storage.failWrites = false;
  assert.equal((await tokens.current(A))?.access_token, 'new-access');
  assert.equal(exchanges, 1);
  assert.equal(storage.values.has(`${A}.intent`), false);
  assert.equal(JSON.parse(storage.values.get(A)!).kind.refresh_token, 'rotated-secret');
});

test('an abandoned refresh intent prevents a second authority from reusing the old refresh token', async () => {
  const storage = broker(); const writes = providerAccountSessionStore(storage);
  await writes.set(A, JSON.stringify({ ...fresh, expires_at: NOW / 1000 + 1 }));
  await storage.set(`${A}.intent`, JSON.stringify({ owner: 'crashed-process' }));
  let exchanges = 0;
  const tokens = new CodexTokenManager({ store: writes, now: () => NOW, fetch: (async () => { exchanges++; throw new Error(); }) as typeof fetch });
  await assert.rejects(tokens.current(A), /未确认/);
  await assert.rejects(tokens.renew(A), /未确认/);
  assert.equal(exchanges, 0);
});


test('API key replacement increments identity generation and credential revision without changing account identity', async () => {
  const f = fixture();
  const first = await f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key' }, 'original');
  const a = first.accounts[0];
  const replaced = await f.service.command({ action: 'reconnect', expectedRevision: first.configRevision, accountId: a.accountId }, 'replacement');
  assert.equal(replaced.accounts[0].accountId, a.accountId);
  assert.equal(replaced.accounts[0].identityGeneration, 2);
  const record = JSON.parse(f.storage.values.get(a.credentialRef.secretRef)!);
  assert.equal(record.credential_revision, 2);
  assert.equal(record.identity_generation, 2);
  assert.equal(record.kind.key, 'replacement');
  assert.equal(f.storage.values.has(`${a.credentialRef.secretRef}.mutation`), false);
});

test('logout targets only its account and leaves the account visible for reconnection', async () => {
  const f = fixture();
  let snapshot = await f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key' }, 'first');
  snapshot = await f.service.command({ action: 'add', expectedRevision: snapshot.configRevision, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key' }, 'second');
  const [a,b] = snapshot.accounts;
  await assert.rejects(f.service.command({ action: 'logout', expectedRevision: snapshot.configRevision - 1, accountId: a.accountId }), /changed/);
  assert.equal(f.storage.values.has(a.credentialRef.secretRef), true, 'a stale revision cannot clear the credential');
  snapshot = await f.service.command({ action: 'logout', expectedRevision: snapshot.configRevision, accountId: a.accountId });
  assert.equal(snapshot.accounts.length, 2);
  assert.equal(f.storage.values.has(a.credentialRef.secretRef), false);
  assert.equal(f.storage.values.has(b.credentialRef.secretRef), true);
  assert.equal(snapshot.health.find(h => h.accountId === a.accountId)?.status, 'needs_auth');
});

test('an interrupted credential mutation is visible and is excluded from runtime injection', async () => {
  const f = fixture();
  const snapshot = await f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key' }, 'private');
  const account = snapshot.accounts[0];
  await f.storage.set(`${account.credentialRef.secretRef}.mutation`, JSON.stringify({ operation: 'crashed' }));
  const launch = await f.service.launch();
  assert.equal(launch.providerAccounts.health.find(h => h.accountId === account.accountId)?.reason, 'credential_update_pending');
  assert.deepEqual(Object.keys(launch.providerAccountCredentials), []);
});

test('atomic file intents allow exactly one of two independent refresh authorities to exchange', async () => {
  const root = await mkdtemp(join(tmpdir(), 'provider-refresh-'));
  try {
    const storage = broker();
    const sessions = providerAccountSessionStore(storage);
    await sessions.set(A, JSON.stringify({ ...fresh, expires_at: NOW / 1000 + 1 }));
    const store = withFileRefreshIntents(sessions, async () => root);
    let exchanges = 0;
    const create = () => new CodexTokenManager({ store, now: () => NOW,
      withAccountLock: (id, op) => withProviderAccountLock(root, id, op),
      fetch: (async () => { exchanges++; await new Promise(resolve => setTimeout(resolve, 10));
        return new Response(JSON.stringify({ access_token: 'new', refresh_token: 'new-refresh', expires_in: 3600 })); }) as typeof fetch });
    const one = create(), two = create();
    await Promise.all([one.current(A), two.current(A)]);
    assert.equal(exchanges, 1);
    await store.set(`${A}.intent`, JSON.stringify({ owner: 'first' }));
    await assert.rejects(store.set(`${A}.intent`, JSON.stringify({ owner: 'second' })), { code: 'EEXIST' });
    const afterCrash = create();
    await assert.rejects(afterCrash.renew(A), /未确认/);
    assert.equal(exchanges, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a cached OAuth authority adopts another owner’s newer persisted credential before serving it', async () => {
  const storage = broker(); const store = providerAccountSessionStore(storage);
  await store.set(A, JSON.stringify(fresh));
  const tokens = new CodexTokenManager({ store, now: () => NOW });
  assert.equal((await tokens.current(A))?.access_token, fresh.access_token);
  await store.set(A, JSON.stringify({ ...fresh, access_token: 'new-owner-access', refresh_token: 'new-owner-refresh' }));
  assert.equal((await tokens.current(A))?.access_token, 'new-owner-access');
});

test('a pending rotation cannot overwrite a newer authorization after its intent has been cleared', async () => {
  const storage = broker(); const store = providerAccountSessionStore(storage);
  await store.set(A, JSON.stringify({ ...fresh, expires_at: NOW / 1000 + 1 }));
  const tokens = new CodexTokenManager({ store, now: () => NOW, fetch: (async () => { storage.failWrites = true;
    return new Response(JSON.stringify({ access_token: 'pending', refresh_token: 'pending-refresh', expires_in: 3600 })); }) as typeof fetch });
  await assert.rejects(tokens.current(A));
  storage.failWrites = false;
  await store.set(A, JSON.stringify({ ...fresh, access_token: 'new-sign-in', refresh_token: 'new-sign-in-refresh' }));
  await store.delete(`${A}.intent`);
  await assert.rejects(tokens.current(A), /已更改/);
  assert.equal(JSON.parse(storage.values.get(A)!).kind.access_token, 'new-sign-in');
});


test('two independent Desktop lifecycle services cannot run the rejected concurrent API key replacement', async () => {
  const root = await mkdtemp(join(tmpdir(), 'provider-mutation-'));
  try {
    const f = fixture(root);
    const snapshot = await f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key' }, 'initial');
    const account = snapshot.accounts[0];
    const other = new DesktopProviderAccounts({ registry: f.registry, broker: f.storage,
      tokens: new CodexTokenManager({ store: providerAccountSessionStore(f.storage), now: () => NOW }),
      withAccountMutationLock: (id, operation) => withProviderAccountLock(root, id, operation),
      login: async () => fresh, changed: async () => {}, publishVersions: async () => {}, probe: async () => {} });
    const request = { action: 'reconnect' as const, expectedRevision: snapshot.configRevision, accountId: account.accountId };
    const results = await Promise.allSettled([f.service.command(request, 'key-a'), other.command(request, 'key-b')]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(results.filter(result => result.status === 'rejected').length, 1);
    const accepted = results[0].status === 'fulfilled' ? 'key-a' : 'key-b';
    const record = JSON.parse(f.storage.values.get(account.credentialRef.secretRef)!);
    assert.equal(record.kind.key, accepted);
    assert.equal(record.identity_generation, 2);
    assert.equal(record.credential_revision, 2);
    assert.equal(f.storage.values.has(`${account.credentialRef.secretRef}.mutation`), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('same-subject OAuth reconnect advances identity generation while normal rotation retains it', async () => {
  const f = fixture();
  const first = await f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai-chatgpt', authKind: 'oauth' });
  const account = first.accounts[0];
  f.session = { ...fresh, access_token: 'new-authorization', refresh_token: 'new-grant' };
  const next = await f.service.command({ action: 'reconnect', expectedRevision: first.configRevision, accountId: account.accountId });
  assert.equal(next.accounts[0].identityGeneration, 2);
  const record = JSON.parse(f.storage.values.get(account.credentialRef.secretRef)!);
  assert.equal(record.identity_generation, 2);
  assert.equal(record.credential_revision, 2);
  f.tokens.dispose();
});


test('OAuth duplicate identity is the subject plus workspace, allowing different users in one workspace', async () => {
  const f = fixture();
  let snapshot = await f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai-chatgpt', authKind: 'oauth' });
  f.session = { ...fresh, subject: 'second-user' };
  snapshot = await f.service.command({ action: 'add', expectedRevision: snapshot.configRevision, providerId: 'openai', executionBindingId: 'openai-chatgpt', authKind: 'oauth' });
  assert.equal(snapshot.accounts.length, 2);
  f.session = { ...fresh, account_id: 'another-workspace' };
  snapshot = await f.service.command({ action: 'add', expectedRevision: snapshot.configRevision, providerId: 'openai', executionBindingId: 'openai-chatgpt', authKind: 'oauth' });
  assert.equal(snapshot.accounts.length, 3);
  f.tokens.dispose();
});

test('routing events display only a known current account identity and drop unrecognized fields', async () => {
  const f = fixture();
  const snapshot = await f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key' }, 'key');
  const account = snapshot.accounts[0];
  const event = parseProviderAccountRouting({ logicalCallId: 'call-1', model: 'gpt', attempt: 1, status: 'selected', selectedAccountId: account.accountId,
    identityGeneration: account.identityGeneration, configRevision: account.configRevision, access_token: 'must-not-forward' });
  assert.equal(JSON.stringify(event).includes('must-not-forward'), false);
  assert.equal(f.service.recordRouting(event), true);
  assert.equal(f.service.recordRouting({ ...event, selectedAccountId: 'unknown' }), false);
  await f.service.command({ action: 'reconnect', expectedRevision: snapshot.configRevision, accountId: account.accountId }, 'replacement');
  assert.equal(f.service.recordRouting(event), false);
});


test('ordinary OAuth token rotation preserves the authoritative stored generation ahead of stale metadata', async () => {
  const storage = broker();
  const store = providerAccountSessionStore(storage, () => 1);
  await store.set(A, JSON.stringify(fresh), 2);
  await store.set(A, JSON.stringify({ ...fresh, access_token: 'rotated', refresh_token: 'rotated-refresh' }));
  const record = JSON.parse(storage.values.get(A)!);
  assert.equal(record.identity_generation, 2);
  assert.equal(record.credential_revision, 2);
});


test('OAuth cancellation is correlated to its operation and a stale cancel cannot abort the next flow', async () => {
  const f = fixture();
  let began!: () => void;
  let seenSignal: AbortSignal | undefined;
  const started = new Promise<void>(resolve => { began = resolve; });
  f.login = signal => { seenSignal = signal; began(); return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('Sign-in cancelled.')), { once: true })); };
  const first = f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai-chatgpt', authKind: 'oauth', operationId: 11 });
  await started;
  f.service.cancel(99);
  assert.equal(seenSignal?.aborted, false);
  f.service.cancel(11);
  await assert.rejects(first, /cancelled/);
  assert.equal(f.storage.values.size, 0);
  f.login = async signal => { f.service.cancel(11); assert.equal(signal.aborted, false); return fresh; };
  const next = await f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai-chatgpt', authKind: 'oauth', operationId: 22 });
  assert.equal(next.accounts.length, 1);
  f.tokens.dispose();
});

test('OAuth add and reconnect report a committed snapshot before slow runtime delivery', async t => {
  const f = fixture();
  t.after(() => f.service.dispose());
  const phases: ProviderSignInProgress[] = [];
  const sources: string[] = [];
  f.tokens.subscribe((_session, _id, source) => sources.push(source));
  for (const action of ['add', 'reconnect'] as const) {
    const before = await f.service.snapshot();
    let release!: () => void;
    const delivery = new Promise<void>(resolve => { release = resolve; });
    let started!: () => void;
    const delivering = new Promise<void>(resolve => { started = resolve; });
    f.changed = () => { started(); return delivery; };
    phases.length = 0;
    const command = f.service.command({ action, accountId: before.accounts[0]?.accountId, expectedRevision: before.configRevision,
      providerId: 'openai', executionBindingId: 'openai-chatgpt', authKind: 'oauth' }, undefined, undefined, event => phases.push(event));
    await delivering;
    try {
      assert.deepEqual(phases.map(event => event.phase), ['exchanging', 'saving', 'saved']);
      const saved = phases.at(-1);
      assert.ok(saved?.phase === 'saved');
      assert.equal(saved.snapshot.accounts[0].identityGeneration, action === 'add' ? 1 : 2);
      assert.equal(saved.snapshot.health[0].status, 'ready');
      assert.doesNotMatch(JSON.stringify(phases), /access-a|refresh-a|upstream-a|user-a/);
    } finally { release(); }
    await command;
  }
  assert.deepEqual(sources, ['sign-in', 'sign-in']);
});

test('OAuth never reports saved when publishing the credential version fails', async t => {
  const f = fixture();
  t.after(() => f.service.dispose());
  const phases: string[] = [];
  f.publish = async () => { throw new Error('ledger unavailable'); };
  await assert.rejects(f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai',
    executionBindingId: 'openai-chatgpt', authKind: 'oauth' }, undefined, undefined, event => phases.push(event.phase)), /ledger unavailable/);
  assert.deepEqual(phases, ['exchanging', 'saving']);
});

test('runtime delivery failure cannot delete an account and secret after metadata commit', async () => {
  const f = fixture();
  f.changed = async () => { throw new Error('runtime disconnected'); };
  await assert.rejects(f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key' }, 'committed-key'), /disconnected/);
  const snapshot = await f.service.snapshot();
  assert.equal(snapshot.accounts.length, 1);
  assert.equal(JSON.parse(f.storage.values.get(snapshot.accounts[0].credentialRef.secretRef)!).kind.key, 'committed-key');
  assert.equal(f.storage.values.has(`${snapshot.accounts[0].credentialRef.secretRef}.mutation`), false);
});


test('runtime handshake reloads a rotated API identity from the canonical registry without OAuth rotation', async () => {
  const f = fixture();
  await f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key' }, 'old-key');
  const stale = await f.service.snapshot();
  const account = stale.accounts[0];
  const current = await f.service.command({ action: 'reconnect', expectedRevision: stale.configRevision, accountId: account.accountId }, 'new-key');
  f.service.latestSnapshot = stale;
  const writes = f.storage.writes.length;
  await f.service.renewForRuntime(account.accountId, current.accounts[0].identityGeneration, 0);
  assert.equal(f.storage.writes.length, writes);
  assert.equal(f.service.latestSnapshot?.accounts[0].identityGeneration, 2);
  assert.equal(JSON.parse(f.storage.values.get(account.credentialRef.secretRef)!).kind.key, 'new-key');
});


test('runtime refresh diagnostics classify API key rejection without exposing arbitrary errors', async () => {
  const f = fixture();
  const snapshot = await f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key' }, 'synthetic-private-key');
  const account = snapshot.accounts[0];
  await assert.rejects(f.service.renewForRuntime(account.accountId, account.identityGeneration, 1), error => {
    assert.equal(providerAccountRenewFailureCode(error), 'api_key_rejected');
    return true;
  });
  assert.equal(providerAccountRenewFailureCode(new Error('synthetic-private-key')), 'authority_unavailable');
  f.tokens.dispose();
});

test('cold launch and renewal report the failed credential stage without leaking errors', async () => {
  const f = fixture();
  const snapshot = await f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key' }, 'synthetic-private-key');
  const account = snapshot.accounts[0];
  const events: any[] = [];
  (f.service as any).options.onCredentialDiagnostic = (event: unknown) => events.push(event);
  const resolve = f.storage.resolve;
  f.storage.resolve = async id => {
    if (id === account.credentialRef.secretRef) throw new Error('synthetic-private-key');
    return resolve(id);
  };
  const launch = await f.service.launch();
  assert.equal(Object.keys(launch.providerAccountCredentials).length, 0);
  assert.equal(events.at(-1)?.stage, 'broker_read');
  assert.equal(events.at(-1)?.outcome, 'failed');
  assert.equal(events.at(-1)?.healthReason, 'credential_unavailable');
  await assert.rejects(f.service.renewForRuntime(account.accountId, account.identityGeneration, 0), error => {
    assert.equal(providerAccountRenewFailureCode(error), 'broker_read_failed');
    assert.doesNotMatch(String(error), /synthetic-private-key/);
    return true;
  });
  assert.doesNotMatch(JSON.stringify(events), /synthetic-private-key/);
  f.storage.resolve = resolve;
  f.storage.values.set(account.credentialRef.secretRef, 'synthetic-private-key');
  await assert.rejects(f.service.renewForRuntime(account.accountId, account.identityGeneration, 0), error => providerAccountRenewFailureCode(error) === 'decode_failed');
  f.tokens.dispose();
});

test('malformed secure-store payloads cannot echo credential bytes through an account error', async () => {
  const f = fixture();
  const snapshot = await f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key' }, 'initial');
  const account = snapshot.accounts[0];
  f.storage.values.set(account.credentialRef.secretRef, 'private-broken-secret');
  for (const action of ['test', 'reconnect'] as const) await assert.rejects(f.service.command({ action, expectedRevision: snapshot.configRevision, accountId: account.accountId }, 'replacement'), error => !String(error).includes('private-broken-secret'));
});

test('model availability projection sends only exact Broker presence and the directory revision', async () => {
  const f = fixture();
  const added = await f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key' }, 'private-key');
  const account = added.accounts[0]!;
  const calls: Array<{ revision: number; presence?: string[] }> = [];
  const options = (f.service as any).options;
  const registry = options.registry;
  options.registry = async (request: ProviderAccountCommand, presence?: string[]) => {
    calls.push({ revision: request.expectedRevision, presence });
    const snapshot = await registry(request);
    return { ...snapshot, modelAvailability: [{ providerId: 'openai', executionBindingId: 'openai', modelId: 'gpt-per-account', eligibleAccountIds: presence ?? [], confirmedAccountIds: [], unverifiedAccountIds: presence ?? [], forbiddenAccountIds: [] }] };
  };
  f.storage.resolve = async reference => { if (reference.endsWith('.intent')) return f.storage.values.get(reference); throw new Error('Listing models must not read credential bytes'); };
  const snapshot = await f.service.snapshot();
  assert.deepEqual(calls, [{ revision: 0, presence: undefined }, { revision: added.configRevision, presence: [account.accountId] }]);
  assert.deepEqual(snapshot.modelAvailability?.[0].eligibleAccountIds, [account.accountId]);
  assert.doesNotMatch(JSON.stringify(calls), /private-key|access_token|refresh_token/);
  f.storage.values.set(`${account.credentialRef.secretRef}.mutation`, 'pending');
  const pending = await f.service.snapshot();
  assert.deepEqual(pending.modelAvailability?.[0].eligibleAccountIds, []);
  assert.equal(pending.health[0].status, 'storage_unavailable');
});

test('rotation publishes its durable version before the new grant and retries a failed ledger commit without rewriting or exchanging', async () => {
  const storage = broker(); let failVersion = true, exchanges = 0, ledgerRevision = 1;
  const store = providerAccountSessionStore(storage, undefined, async version => {
    assert.equal(JSON.parse(storage.values.get(A)!).credential_revision, version.credentialRevision);
    if (failVersion) throw new Error('version ledger unavailable');
    ledgerRevision = version.credentialRevision;
  });
  await store.set(A, JSON.stringify({ ...fresh, expires_at: NOW / 1000 + 1 }), 1);
  const tokens = new CodexTokenManager({ store, now: () => NOW, fetch: (async () => { exchanges++; return Response.json({ access_token: 'rotated-access', refresh_token: 'rotated-refresh', expires_in: 3600 }); }) as typeof fetch });
  const published: string[] = [];
  tokens.subscribe(session => { if (session) { assert.equal(ledgerRevision, 2); published.push(session.access_token); } });
  await assert.rejects(tokens.current(A), /安全存储/);
  assert.equal(await tokens.hasPendingCommit(A), true);
  assert.equal(JSON.parse(storage.values.get(A)!).credential_revision, 2);
  assert.equal(JSON.parse(storage.values.get(A)!).kind.refresh_token, 'rotated-refresh');
  const writes = storage.writes.filter(reference => reference === A).length;
  await assert.rejects(tokens.current(A), /安全存储/);
  assert.equal(storage.writes.filter(reference => reference === A).length, writes, 'retry reuses the durable new revision');
  assert.deepEqual(published, []); assert.equal(ledgerRevision, 1);
  failVersion = false;
  assert.equal((await tokens.current(A))?.access_token, 'rotated-access');
  assert.equal(exchanges, 1); assert.equal(ledgerRevision, 2);
  assert.equal(await tokens.hasPendingCommit(A), false);
  assert.deepEqual(published, ['rotated-access']);
});

test('a stale sidecar retains revision two while the shared version is already three before token publication', async () => {
  const storage = broker(); let ledgerRevision = 1, exchanges = 0;
  const store = providerAccountSessionStore(storage, undefined, async version => { ledgerRevision = version.credentialRevision; });
  await store.set(A, JSON.stringify(fresh), 1);
  await store.set(A, JSON.stringify({ ...fresh, access_token: 'access-two', refresh_token: 'refresh-two' }));
  const staleSidecar = runtimeAccountCredential(JSON.parse(storage.values.get(A)!));
  const rotating = new CodexTokenManager({ store, now: () => NOW, fetch: (async () => { exchanges++; return Response.json({ access_token: 'access-three', refresh_token: 'refresh-three', expires_in: 3600 }); }) as typeof fetch });
  rotating.subscribe(session => { if (session) { assert.equal(staleSidecar.credential_revision, 2); assert.equal(ledgerRevision, 3); } });
  await rotating.renew(A, 'access-two');
  const staleAuthority = new CodexTokenManager({ store, now: () => NOW, fetch: (async () => { throw new Error('spent refresh token must not be exchanged'); }) as typeof fetch });
  assert.equal((await staleAuthority.renew(A, staleSidecar.kind.kind === 'oauth' ? staleSidecar.kind.access_token : ''))?.access_token, 'access-three');
  assert.equal(ledgerRevision, 3); assert.equal(exchanges, 1);
});

for (const authKind of ['api_key', 'oauth'] as const) {
  test(`${authKind} explicit authorization commits metadata and version before delivery; ledger failure remains storage unavailable`, async () => {
    const f = fixture(); const options = (f.service as any).options; let fail = true, delivered = 0;
    options.publishVersions = async ([version]: any[]) => {
      const snapshot = await f.registry({ action: 'list', expectedRevision: 0 });
      assert.equal(snapshot.accounts[0].identityGeneration, version.identityGeneration);
      const stored = JSON.parse(f.storage.values.get(snapshot.accounts[0].credentialRef.secretRef)!);
      assert.equal(stored.credential_revision, version.credentialRevision);
      if (fail) throw new Error('ledger unavailable');
    };
    f.tokens.subscribe(session => { if (session) delivered++; });
    await assert.rejects(f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: authKind === 'oauth' ? 'openai-chatgpt' : 'openai', authKind }, authKind === 'api_key' ? 'new-key' : undefined), /ledger unavailable/);
    const snapshot = await f.service.snapshot(), account = snapshot.accounts[0];
    assert.ok(f.storage.values.has(account.credentialRef.secretRef));
    assert.ok(f.storage.values.has(`${account.credentialRef.secretRef}.mutation`));
    assert.equal(snapshot.health[0].status, 'storage_unavailable'); assert.equal(delivered, 0);
    assert.deepEqual(Object.keys((await f.service.launch()).providerAccountCredentials), []);
    fail = false;
    await f.service.command({ action: 'reconnect', expectedRevision: snapshot.configRevision, accountId: account.accountId }, authKind === 'api_key' ? 'replacement-key' : undefined);
    assert.equal((await f.service.snapshot()).health[0].status, 'ready');
    assert.equal(f.storage.values.has(`${account.credentialRef.secretRef}.mutation`), false);
    assert.equal(delivered, authKind === 'oauth' ? 1 : 0);
  });
}

test('an unpublished rotated Broker grant reports storage unavailable and cannot reach any child', async () => {
  let exchanges = 0;
  const f = fixture(undefined, (async () => { exchanges++; return Response.json({ access_token: 'pending-ledger-access', refresh_token: 'pending-ledger-refresh', expires_in: 3600 }); }) as typeof fetch);
  const added = await f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai-chatgpt', authKind: 'oauth' });
  const account = added.accounts[0], reference = account.credentialRef.secretRef;
  f.publish = async () => { throw new Error('ledger write failed'); };
  await assert.rejects(f.tokens.renew(reference, fresh.access_token), /安全存储/);
  const snapshot = await f.service.snapshot();
  assert.equal(snapshot.health[0].status, 'storage_unavailable');
  assert.equal(snapshot.health[0].reason, 'credential_update_pending');
  assert.deepEqual(Object.keys((await f.service.launch()).providerAccountCredentials), []);
  assert.equal(JSON.parse(f.storage.values.get(reference)!).kind.access_token, 'pending-ledger-access');
  f.publish = async () => {};
  await f.tokens.current(reference);
  assert.equal(exchanges, 1); assert.equal((await f.service.snapshot()).health[0].status, 'ready');
  assert.equal((await f.service.launch()).providerAccountCredentials[account.accountId].credential_revision, 2);
});


test('shutdown rejects new account work and waits for admitted credential loading to release its lock', async () => {
  const root = await mkdtemp(join(tmpdir(), 'provider-shutdown-'));
  const f = fixture(root);
  try {
    const added = await f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key' }, 'private');
    const account = added.accounts[0];
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.publish = async () => { entered(); await gate; };
    const loading = f.service.launch();
    await started;
    let stopped = false;
    const stopping = f.service.dispose().then(() => { stopped = true; });
    await assert.rejects(f.service.launch(), /shutting down/);
    await assert.rejects(f.service.renewForRuntime(account.accountId, account.identityGeneration, 0), /shutting down/);
    await assert.rejects(f.service.command({ action: 'list', expectedRevision: 0 }), /shutting down/);
    assert.equal(stopped, false);
    release();
    assert.ok((await loading).providerAccountCredentials[account.accountId]);
    await stopping;
    assert.deepEqual(await readdir(root), []);
    await f.service.dispose();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('shutdown cancels interactive sign-in and rejects a queued mutation before it starts', async () => {
  const f = fixture();
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  f.login = async signal => {
    entered();
    await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
    return fresh;
  };
  const signingIn = f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai-chatgpt', authKind: 'oauth' });
  const rejectedSignIn = assert.rejects(signingIn, /cancelled/);
  await started;
  const queued = f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai', executionBindingId: 'openai', authKind: 'api_key' }, 'never stored');
  const rejectedQueue = assert.rejects(queued, /shutting down/);
  await f.service.dispose();
  await Promise.all([rejectedSignIn, rejectedQueue]);
  assert.equal(f.storage.values.size, 0);
});

test('a cancelled host probe stops credential collection without poisoning subsequent launches',async()=>{
  const f=fixture(), controller=new AbortController();
  try {
    const added=await f.service.command({action:'add',expectedRevision:0,providerId:'openai',executionBindingId:'openai',authKind:'api_key'},'private');
    f.publish=async()=>{controller.abort();};
    await assert.rejects(f.service.launch(controller.signal),{name:'AbortError'});
    f.publish=async()=>{};
    assert.ok((await f.service.launch()).providerAccountCredentials[added.accounts[0]!.accountId]);
  } finally {await f.service.dispose();}
});

test('team readiness shares scoped credential reads only within an active session and revision', async t => {
  const f = fixture();
  t.after(() => f.service.dispose());
  const added = await f.service.command({action:'add', expectedRevision:0, providerId:'openai',
    executionBindingId:'openai', authKind:'api_key', displayName:'selected'}, 'test-key');
  const target = added.accounts[0]!.credentialRef.secretRef;
  const directory = await f.registry({action:'add', expectedRevision:1, accountId:B, providerId:'other',
    executionBindingId:'other', authKind:'api_key', displayName:'unrelated'});
  f.storage.values.set(directory.accounts[1]!.credentialRef.secretRef, f.storage.values.get(target)!);
  let locks = 0;
  const options = (f.service as any).options;
  options.withAccountMutationLock = async (_ref: string, operation: () => Promise<unknown>) => {
    locks++;
    return operation();
  };
  const baseline = t.mock.method(f.storage, 'resolve');
  await Promise.all(Array.from({length:100}, () => f.service.launch()));
  assert.equal(baseline.mock.calls.filter(call => directory.accounts.some(a => a.credentialRef.secretRef === call.arguments[0])).length,200);
  assert.equal(locks,200);
  locks = 0;
  baseline.mock.restore();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const reads: string[] = [];
  const original = f.storage.resolve;
  f.storage.resolve = async ref => {
    if (directory.accounts.some(a => a.credentialRef.secretRef === ref)) { reads.push(ref); await gate; }
    return original(ref);
  };
  const controller = new AbortController();
  const check = (session = 'a', signal = new AbortController().signal) =>
    f.service.probeTeamAccount('openai', [{profile_name:'openai'}], signal, session);
  const cancelled = check('a', controller.signal);
  const callers = Array.from({length:100}, () => check());
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(cancelled, { name:'AbortError' });
  assert.deepEqual(reads,[target]);
  assert.equal(locks,1);
  const other = check('b');
  await new Promise(resolve => setImmediate(resolve));
  f.mutateRevision();
  const next = check();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reads,[target,target,target]);
  release();
  assert.ok((await Promise.all([...callers,other,next])).every(Boolean));
  f.storage.values.delete(target);
  assert.equal(await check(),false);
});

test('adding five OpenAI accounts saves available identities privately for Desktop without repeat lookups', async t => {
  const requests: string[] = [];
  const f = fixture(undefined, undefined, {
    customProfiles: async () => ({}),
    identityFetch: async (url, options) => {
      requests.push(String(url));
      assert.equal(options?.redirect, 'error');
      assert.equal(options?.credentials, 'omit');
      const header = new Headers(options?.headers).get('authorization');
      if (header === 'Bearer sk-restricted') return new Response('sk-restricted', { status: 403 });
      if (header === 'Bearer sk-service') return Response.json({ object: 'service_account', name: 'Do not use' });
      if (header !== 'Bearer sk-example') throw new Error('Unexpected key');
      return Response.json({ object: 'user', name: 'Ari', email: 'ari@example.org', id: 'internal', orgs: { data: [{ title: 'An org' }] } });
    },
  });
  t.after(() => f.service.dispose());
  for (const [index, key] of [undefined, undefined, 'sk-example', 'sk-restricted', 'sk-service'].entries()) {
    f.login = async () => ({ ...fresh, subject: 'person-' + index, account_id: 'workspace-' + index,
      email: index === 0 ? 'lin@example.org' : 'sun@example.org', name: index === 0 ? '林云' : undefined });
    await f.service.command({ action: 'add', expectedRevision: index, providerId: 'openai',
      executionBindingId: key ? 'openai' : 'openai-chatgpt', authKind: key ? 'api_key' : 'oauth', displayName: 'OpenAI' }, key);
  }
  const directory = await f.service.snapshot();
  const { storeScope, configRevision, accounts } = directory;
  assert.deepEqual(await f.service.displayIdentities('openai', 'another', configRevision), []);
  assert.deepEqual(await f.service.displayIdentities('openai', storeScope, 0), []);
  assert.deepEqual(await f.service.displayIdentities('custom', storeScope, configRevision), []);
  assert.equal(requests.length, 3, 'look up key profiles during add');
  const cached = JSON.parse(f.storage.values.get(accounts[2].credentialRef.secretRef)!);
  assert.deepEqual(cached.profile, { name: 'Ari', email: 'ari@example.org' });
  assert.doesNotMatch(JSON.stringify(runtimeAccountCredential(cached)), /Ari|ari@example|profile/);
  const identities = await f.service.displayIdentities('openai', storeScope, configRevision, 'saved');
  assert.deepEqual(await f.service.displayIdentities('openai', storeScope, configRevision), identities);
  assert.deepEqual(identities, [
    { accountId: accounts[0].accountId, identityGeneration: 1, name: '林云', email: 'lin@example.org' },
    { accountId: accounts[1].accountId, identityGeneration: 1, email: 'sun@example.org' },
    { accountId: accounts[2].accountId, identityGeneration: 1, name: 'Ari', email: 'ari@example.org' },
  ]);
  assert.deepEqual(requests, Array(3).fill('https://api.openai.com/v1/me'));
  assert.doesNotMatch(JSON.stringify(directory), /@example|林云|Ari|sk-example/);
  assert.doesNotMatch(JSON.stringify(identities), /person-|workspace-|sk-|access-a|refresh-a|credential|secretRef/);
  assert.doesNotMatch(JSON.stringify(runtimeAccountCredential(JSON.parse(f.storage.values.get(accounts[0].credentialRef.secretRef)!))), /@example|林云/);
});

test('saved key profiles can be refreshed and reconnect never reuses a previous name', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'provider-names-'));
  let name = 'First';
  let reads = 0;
  const f = fixture(directory, undefined, {
    customProfiles: async () => ({}),
    identityFetch: async () => {
      reads++;
      return name ? Response.json({ object: 'user', name }) : new Response(null, { status: 403 });
    },
  });
  t.after(async () => { await f.service.dispose(); await rm(directory, { recursive: true, force: true }); });
  const initial = await f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai',
    executionBindingId: 'openai', authKind: 'api_key', displayName: 'My alias' }, 'sk-synthetic');
  const account = initial.accounts[0];
  const saved = (revision: number) => f.service.displayIdentities('openai', initial.storeScope, revision, 'saved');
  assert.equal((await saved(1))[0].name, 'First');
  assert.equal(reads, 1);
  assert.equal(account.displayName, 'My alias');
  name = 'Second';
  await f.service.displayIdentities('openai', initial.storeScope, 1, 'refresh');
  assert.equal((await saved(1))[0].name, 'Second');
  assert.equal(reads, 2);
  const raw = JSON.parse(f.storage.values.get(account.credentialRef.secretRef)!);
  assert.equal(raw.profile.name, 'Second');
  assert.equal(raw.credential_revision, 1);
  assert.doesNotMatch(JSON.stringify(await f.service.launch()), /First|Second/);
  name = '';
  await f.service.command({ action: 'reconnect', expectedRevision: 1, accountId: account.accountId }, 'sk-different');
  assert.deepEqual(await saved(2), []);
  assert.equal(reads, 3);
  assert.doesNotMatch(f.storage.values.get(account.credentialRef.secretRef)!, /First|Second/);
});

test('identity lookup never sends overridden, disabled, mismatched or pending credentials', async t => {
  let calls = 0;
  let custom = true;
  const f = fixture(undefined, undefined, { customProfiles: async () => custom ? { openai: {} } : {},
    identityFetch: async () => { calls++; return Response.json({ object: 'user', name: 'Sam' }); } });
  t.after(() => f.service.dispose());
  const { storeScope, accounts: [account] } = await f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai',
    executionBindingId: 'openai', authKind: 'api_key', displayName: 'Local' }, 'sk-secret');
  const read = (revision = 1) => f.service.displayIdentities('openai', storeScope, revision);
  assert.deepEqual(await read(), []);
  custom = false;
  const ref = account.credentialRef.secretRef;
  f.storage.values.set(ref + '.mutation', 'pending');
  assert.deepEqual(await read(), []);
  f.storage.values.delete(ref + '.mutation');
  const grant = f.storage.values.get(ref)!;
  f.storage.values.set(ref, JSON.stringify({ ...JSON.parse(grant), identity_generation: 4 }));
  assert.deepEqual(await read(), []);
  f.storage.values.set(ref, grant);
  await f.service.command({ action: 'enable', expectedRevision: 1, accountId: account.accountId, enabled: false });
  assert.deepEqual(await read(2), []);
  assert.equal(calls, 0);
});

test('late profile replies are discarded after a credential replacement and error bodies stay private', async t => {
  let refreshing = false;
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const f = fixture(undefined, undefined, { customProfiles: async () => undefined,
    identityFetch: async (_url, init) => {
      if (!refreshing) return new Response(null, { status: 403 });
      if (new Headers(init?.headers).get('authorization') === 'Bearer sk-old') {
        started.resolve();
        await release.promise;
        return Response.json({ object: 'user', name: 'Previous owner' });
      }
      throw new Error('sk-new should never be exposed');
    } });
  t.after(() => f.service.dispose());
  const initial = await f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai',
    executionBindingId: 'openai', authKind: 'api_key', displayName: 'Local' }, 'sk-old');
  refreshing = true;
  const reading = f.service.displayIdentities('openai', initial.storeScope, 1, 'refresh');
  await started.promise;
  const updated = await f.service.command({ action: 'reconnect', expectedRevision: 1, accountId: initial.accounts[0].accountId }, 'sk-new');
  release.resolve();
  assert.deepEqual(await reading, []);
  assert.deepEqual(await f.service.displayIdentities('openai', updated.storeScope, updated.configRevision), []);
});

test('identity reads fence a pending credential change even when the revision is unchanged', async t => {
  let calls = 0;
  let refreshing = false;
  const f = fixture(undefined, undefined, {
    customProfiles: async () => ({}),
    identityFetch: async () => {
      if (!refreshing) return new Response(null, { status: 403 });
      calls++;
      f.storage.values.set(ref + '.mutation', 'replacing');
      return Response.json({ object: 'user', name: 'Previous owner' });
    },
  });
  t.after(() => f.service.dispose());
  const snapshot = await f.service.command({ action: 'add', expectedRevision: 0, providerId: 'openai',
    executionBindingId: 'openai', authKind: 'api_key', displayName: 'Local' }, 'sk-synthetic');
  const ref = snapshot.accounts[0].credentialRef.secretRef;
  refreshing = true;
  const read = () => f.service.displayIdentities('openai', snapshot.storeScope, snapshot.configRevision, 'refresh');
  const resolve = f.storage.resolve;
  const readSlot = t.mock.method(f.storage, 'resolve', async (id: string) => {
    if (id === ref) f.storage.values.set(ref + '.mutation', 'replacing');
    return resolve(id);
  });
  assert.deepEqual(await read(), []);
  assert.equal(calls, 0);
  readSlot.mock.restore();
  f.storage.values.delete(ref + '.mutation');
  assert.deepEqual(await read(), []);
  assert.equal(calls, 1);
  await f.service.snapshot();
  f.storage.values.delete(ref + '.mutation');
  assert.deepEqual(await read(), []);
  assert.equal(calls, 1, 'a pending snapshot must be refreshed before another request');
  await f.service.snapshot();
  await read();
  assert.equal(calls, 2);
});

test('a slow profile cannot expose another row replaced while waiting for the batch', async t => {
  let refreshing = false;
  const f = fixture(undefined, undefined, {
    customProfiles: async () => ({}),
    identityFetch: async () => {
      if (!refreshing) return new Response(null, { status: 403 });
      // Let the local OAuth row finish first. No directory revision has been published yet.
      await new Promise(resolve => setImmediate(resolve));
      f.storage.values.set(first.credentialRef.secretRef + '.mutation', 'replacing');
      return Response.json({ object: 'user', name: 'Second' });
    },
  });
  t.after(() => f.service.dispose());
  f.login = async () => ({ ...fresh, email: 'previous@example.org' });
  const { accounts: [first] } = await f.service.command({ action: 'add', expectedRevision: 0,
    providerId: 'openai', executionBindingId: 'openai-chatgpt', authKind: 'oauth', displayName: 'First' });
  const next = await f.service.command({ action: 'add', expectedRevision: 1, providerId: 'openai',
    executionBindingId: 'openai', authKind: 'api_key', displayName: 'Second' }, 'sk-example');
  refreshing = true;
  assert.deepEqual(await f.service.displayIdentities('openai', next.storeScope, next.configRevision, 'refresh'), [
    { accountId: next.accounts[1].accountId, identityGeneration: 1, name: 'Second' },
  ]);
});

test('a voice preflight can reject a blocked account before the first broker access', async () => {
  const f = fixture();
  let listCalls = 0;
  f.storage.listStatus = async () => { listCalls++; return []; };
  await assert.rejects(f.service.launch(undefined, snapshot => {
    assert.equal(snapshot.storeScope, 'mock-broker');
    throw new Error('account blocked');
  }), /account blocked/);
  assert.equal(listCalls, 0);
});

test('cancel while reading the initial directory prevents later broker and registry work', async () => {
  const f = fixture();
  const control = new AbortController();
  const calls: string[] = [];
  const options = (f.service as any).options;
  options.registry = async () => {
    calls.push('list');
    control.abort();
    return { storeScope: 'test', configRevision: 1, accounts: [{ accountId: 'a', enabled: true, credentialRef: { secretRef: 'a' } }], health: [] };
  };
  f.storage.listStatus = async () => { calls.push('broker'); return []; };
  await assert.rejects(f.service.launch(control.signal), { name: 'AbortError' });
  assert.deepEqual(calls, ['list']);
});

test('voice preflight rechecks health at unchanged revision and reads only the routed credentials', async () => {
  for (const lateQuota of [true, false]) {
    const f = fixture();
    const make = (id: string, providerId: string) => ({
      accountId: id, providerId, executionBindingId: providerId, authKind: 'api_key',
      credentialRef: { storeScope: 'test', secretRef: id }, identityGeneration: 1, enabled: true,
    });
    let lists = 0;
    const reads: string[] = [];
    (f.service as any).options.registry = async () => ({
      storeScope: 'test', configRevision: 1, accounts: [make('A', 'openai'), make('B', 'other')],
      health: [{ accountId: 'A', identityGeneration: 1, healthRevision: 1, status: ++lists > 1 && lateQuota ? 'quota_exhausted' : 'ready' }],
    });
    f.storage.listStatus = async refs => {
      assert.deepEqual(refs, ['A', 'A.mutation']);
      return [{ providerId: 'A', configured: true }];
    };
    f.storage.resolve = async id => { reads.push(id); return undefined; };
    let children = 0;
    const service = new ProviderAudioHost({
      resolveProviderAccounts: (signal, select) => f.service.launch(signal, select),
      isPackaged: false, resourcesPath: '/unused', cwd: () => '/tmp', session: () => undefined,
      spawnProcess: () => { children++; return assert.fail('no dispatch'); },
    });
    const config = audioConfigurationDefaults();
    config.recognition.source = 'provider';
    config.recognition.cloud = { binding: 'explicit_profile', profileId: 'openai', modelId: null };
    if (lateQuota) {
      await assert.rejects(service.probeOperation('recognition', config, undefined), /quota exhausted/);
      assert.deepEqual(reads, ['A.intent']); // Pending-commit metadata only, never A's API key.
      assert.equal(children, 0);
    } else {
      await f.service.launch(undefined, () => new Set(['A']));
      assert.ok(reads.includes('A'));
      assert.equal(reads.some(id => id.startsWith('B')), false);
    }
    assert.equal(lists, 2);
  }
});

test('two transient profile failures recover on opening settings without fetching the other three again', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'provider-profile-recovery-'));
  let calls = 0;
  const f = fixture(dir, undefined, { customProfiles: async () => ({}), identityFetch: async () => {
    if (++calls <= 2) return new Response(null, { status: 503 });
    return Response.json({ object: 'user', name: 'Fixture' });
  } });
  t.after(async () => { await f.service.dispose(); await rm(dir, { recursive: true, force: true }); });
  for (let i = 0; i < 5; i++) await f.service.command({ action: 'add', expectedRevision: i, providerId: 'openai',
    executionBindingId: 'openai', authKind: 'api_key', displayName: 'Local' }, 'sk-synthetic-' + i);
  const { storeScope, configRevision } = await f.service.snapshot();
  const read = () => f.service.displayIdentities('openai', storeScope, configRevision);
  assert.equal((await read()).length, 5);
  assert.equal((await read()).length, 5);
  assert.equal(calls, 7);
});

test('legacy keys retry one failed settings lookup, skip throttled keys and recheck mutation markers', async t => {
  const attempts = new Map<string, number>();
  const f = fixture(undefined, undefined, { customProfiles: async () => ({}), identityFetch: async (_, init) => {
    const key = new Headers(init?.headers).get('authorization')!;
    const count = (attempts.get(key) ?? 0) + 1;
    attempts.set(key, count);
    if (count === 1) return new Response(null, { status: 503 });
    if (key.endsWith('limited')) return new Response(null, { status: 429 });
    if (count === 2) {
      if (key.endsWith('changed')) f.storage.values.set(ref + '.mutation', 'pending');
      throw new DOMException('Timed out', 'TimeoutError');
    }
    return Response.json({ object: 'user', name: 'Fixture' });
  } });
  t.after(() => f.service.dispose());
  for (const [i, suffix] of ['first', 'second', 'limited', 'changed'].entries()) {
    await f.service.command({ action: 'add', expectedRevision: i, providerId: 'openai',
      executionBindingId: 'openai', authKind: 'api_key', displayName: 'Local' }, 'sk-synthetic-' + suffix);
  }
  const d = await f.service.snapshot();
  const ref = d.accounts[3].credentialRef.secretRef;
  const read = (mode?: 'saved') => f.service.displayIdentities('openai', d.storeScope, d.configRevision, mode);
  assert.deepEqual(await read('saved'), []);
  assert.deepEqual((await read()).map(r => r.accountId), d.accounts.slice(0, 2).map(a => a.accountId));
  assert.deepEqual([...attempts.values()], [3, 3, 2, 2]);
});
