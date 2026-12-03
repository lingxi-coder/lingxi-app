import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DesktopProviderUsage, type AccountLimitsReply } from '../src/main/provider-usage.ts';
import type { ProviderAccountSnapshot } from '../src/shared/providerAccounts.ts';
import type { ProviderHistory, ReportQuery, UsageAccountKey } from '../../../packages/usage/model.ts';

const directory: ProviderAccountSnapshot = {
  storeScope: 'engine:fixture',
  configRevision: 1,
  health: [],
  scopedHealth: [],
  modelEntitlements: [],
  modelAvailability: [],
  accounts: [
    {
      accountId: 'one',
      providerId: 'openai',
      executionBindingId: 'openai',
      displayName: 'My key',
      authKind: 'api_key',
      enabled: true,
      userPriority: 0,
      identityGeneration: 1,
      configRevision: 1,
      credentialRef: { secretRef: 'acct.one', storeScope: 'engine:fixture' },
    },
  ],
};
const old = { provider: 'openai', managementCredential: 'fixture' };
const available = (scopeId?: string): ProviderHistory => ({
  state: 'available',
  scope: scopeId ? 'api_key' : 'organization',
  scopeId,
  observedAt: 1,
  days: [],
});

test('all desktop storage backends check effective endpoints including shadowed presets and mixed connections', async () => {
  let profiles: unknown = { openai: { type: 'openai', baseUrl: 'https://proxy.example.test/v1' } };
  let reads = 0;
  const service = new DesktopProviderUsage({
    directory: async () => directory,
    customProfiles: async () => profiles,
    history: async () => {
      reads++;
      return available();
    },
    limits: async () => ({ week: null, month: null }),
  });
  assert.equal((await service.usageAccounts()).providers[0]?.reporting, null);
  await assert.rejects(service.queryUsage(old));
  profiles = {
    openai: {
      type: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      connections: [{ id: 'official' }, { id: 'proxy', baseUrl: 'https://proxy.example.test' }],
    },
  };
  await assert.rejects(service.queryUsage(old));
  assert.equal(reads, 0);
  profiles = { openai: { type: 'anthropic', baseUrl: 'https://api.openai.com/v1' } };
  await assert.rejects(service.queryUsage(old));
  profiles = {};
  assert.equal((await service.usageAccounts()).providers[0]?.reporting, 'admin');
  await service.queryUsage(old);
  assert.equal(reads, 1);
});

test('a later key query wins over a slow organization query and survives reopening', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'usage-order-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const opts = {
    directory: async () => directory,
    accountHome: async () => home,
    limits: async () => ({ week: null, month: null }),
    history: async (q: ReportQuery) => {
      if (!q.apiKeyId) {
        started.resolve();
        await release.promise;
      }
      return available(q.apiKeyId);
    },
  };
  const service = new DesktopProviderUsage(opts);
  const first = service.queryUsage(old);
  const superseded = assert.rejects(first, /superseded/);
  await started.promise;
  const next = service.queryUsage({ ...old, apiKeyId: 'key2' });
  release.resolve();
  await superseded;
  await next;
  assert.equal((await new DesktopProviderUsage(opts).usageAccounts()).providers[0]?.history?.scopeId, 'key2');
});

test('OAuth limits survive unreadable API provider settings and an OAuth-only directory skips that read', async () => {
  let api = false,
    reads = 0;
  const service = new DesktopProviderUsage({
    directory: async () => ({
      ...directory,
      accounts: [
        { ...directory.accounts[0]!, authKind: 'oauth', executionBindingId: 'openai-chatgpt' },
        ...(api ? directory.accounts : []),
      ],
    }),
    customProfiles: async () => {
      reads++;
      throw new Error('unavailable');
    },
    limits: async () => ({ week: { usedPercent: 42, resetsAt: null }, month: null }),
  });
  assert.equal((await service.usageAccounts()).accounts[0]?.week?.usedPercent, 42);
  assert.equal(reads, 0);
  api = true;
  const mixed = await service.usageAccounts();
  assert.equal(mixed.accounts[0]?.week?.usedPercent, 42);
  assert.equal(mixed.providersUnavailable, true);
});

test('concurrent weekly reads share only an identical selection and skip the full directory', async () => {
  const key = { id: 'one', scope: directory.storeScope, generation: 1 };
  const queried: UsageAccountKey[] = [];
  const release = Promise.withResolvers<void>();
  let reply: AccountLimitsReply = { week: { usedPercent: 0, resetsAt: null }, month: null };
  const service = new DesktopProviderUsage({
    directory: async () => assert.fail('unexpected directory read'),
    limits: async selected => {
      queried.push(selected);
      await release.promise;
      return reply;
    },
  });
  const selections = [key, { ...key, id: 'two' }, { ...key, scope: 'other' }, { ...key, generation: 2 }];
  const reads = selections.map(selection => service.accountWeek(selection));
  const duplicate = service.accountWeek({ ...key });
  assert.deepEqual(queried, selections);
  release.resolve();
  assert.deepEqual(await Promise.all(reads), selections.map(() => ({ usedPercent: 0, resetsAt: null })));
  assert.deepEqual(await duplicate, { usedPercent: 0, resetsAt: null });

  reply = { week: { usedPercent: 68, resetsAt: Date.now() }, month: null };
  assert.deepEqual(await service.accountWeek(key), { status: 'expired' });
  reply = { status: 'needs_auth' };
  assert.deepEqual(await service.accountWeek(key), { status: 'needs_auth' });
  reply = { week: { usedPercent: 101, resetsAt: null }, month: null };
  assert.equal(await service.accountWeek(key), null);
  await assert.rejects(service.accountWeek({ ...key, generation: 0 }));
});
