import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DesktopProviderUsage } from '../src/main/provider-usage.ts';
import type { ProviderAccountSnapshot } from '../src/shared/providerAccounts.ts';
import type { ProviderHistory, ReportQuery } from '../../../packages/usage/model.ts';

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

test('a chat requests only its selected OAuth generation and discards a replacement during the read', async () => {
  const oauth = { ...directory.accounts[0]!, authKind: 'oauth' as const, executionBindingId: 'openai-chatgpt' };
  let current = { ...directory, accounts: [oauth, { ...oauth, accountId: 'two' }] };
  const queried: string[] = [];
  let rotate = false;
  const service = new DesktopProviderUsage({
    directory: async () => current,
    limits: async account => {
      queried.push(account.accountId);
      if (rotate) current = { ...current, accounts: [{ ...oauth, identityGeneration: 2 }] };
      return { week: { usedPercent: 0, resetsAt: null }, month: null };
    },
  });
  const key = { id: oauth.accountId, generation: 1, scope: directory.storeScope };
  assert.equal((await service.accountWeek(key))?.usedPercent, 0);
  await assert.rejects(service.accountWeek({ ...key, scope: 'elsewhere' }));
  rotate = true;
  await assert.rejects(service.accountWeek(key));
  assert.deepEqual(queried, ['one', 'one']);
});
