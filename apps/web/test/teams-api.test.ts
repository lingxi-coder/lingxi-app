import { botMarketLink } from '../src/teams/market-link';
import productConfig from '../../../config/product-config.json';
import assert from 'node:assert/strict';
import test from 'node:test';
import { deleteApp, initializeApp } from 'firebase/app';
import type { User } from 'firebase/auth';
import { getFirestore, type Firestore, type onSnapshot } from 'firebase/firestore';
import { webTeamsApi } from '../src/teams/api';

test('Teams closes an account before a delayed token can start a request', async context => {
  let resume: ((value: string) => void) | undefined, requests = 0;
  const user = { uid: 'synthetic-user', getIdToken: () => new Promise<string>(resolve => { resume = resolve; }) } as unknown as User;
  const api = webTeamsApi(user, {} as Firestore, () => 'synthetic-user');
  context.mock.method(globalThis, 'fetch', async () => { requests++; throw new Error('Unexpected network access'); });
  const request = api.execute({ action: 'create', teamId: 'synthetic-team', name: 'Fixture' });
  api.close(); resume!('synthetic-token'); await assert.rejects(request, /INVALID_SESSION/); assert.equal(requests, 0);
});

test('Bot discovery reuses configured unified market and Desktop handoff', () => { const link = new URL(botMarketLink()); assert.equal(link.origin, new URL(productConfig.localAppMarketApiRoot).origin); assert.equal(link.pathname, '/'); assert.equal(link.searchParams.get('resourceKind'), 'bot'); assert.equal(link.searchParams.get('platform'), 'macos'); });

test('Teams rejects a different current UID after an in-flight account-scoped response', async context => {
  let current = 'synthetic-user', release: (() => void) | undefined;
  const user = { uid: current, getIdToken: async () => 'synthetic-token' } as unknown as User;
  context.mock.method(globalThis, 'fetch', async () => new Promise<Response>(resolve => { release = () => resolve(new Response(JSON.stringify({ team: { id: 'synthetic-team', generation: 1 }, members: [{ uid: 'synthetic-user', generation: 1 }] }))); }));
  const api = webTeamsApi(user, {} as Firestore, () => current);
  const request = api.detail('synthetic-team');
  while (!release) await new Promise(resolve => setTimeout(resolve, 0));
  current = 'another-user'; release();
  await assert.rejects(request, /INVALID_SESSION/); api.close();
});

test('the Team index backs off after terminal errors and resumes on a server snapshot', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  context.mock.method(globalThis, 'fetch', async () => Response.json({ teams: [] }));
  const app = initializeApp({ projectId: 'demo-team-index' }, 'web-team-index-recovery');
  const user = { uid: 'synthetic-user', getIdToken: async () => 'synthetic-token' } as unknown as User;
  const watches: { snapshot(cached: boolean): void; fail(): void; stops: number }[] = [];
  const listen = ((_query: unknown, _options: unknown, next: (snapshot: { metadata: { fromCache: boolean } }) => void, fail: () => void) => {
    const watch = { snapshot: (fromCache: boolean) => next({ metadata: { fromCache } }), fail, stops: 0 };
    watches.push(watch);
    return () => { watch.stops++; };
  }) as typeof onSnapshot;
  const api = webTeamsApi(user, getFirestore(app), () => user.uid, listen);
  context.after(async () => { api.close(); await deleteApp(app); });
  const events: (boolean | undefined)[] = [];
  api.onChanged(change => events.push(change.invalidated));

  await api.list();
  const first = watches[0]!;
  first.fail(); first.fail();
  assert.equal(first.stops, 1);
  assert.deepEqual(events, [true]);
  assert.deepEqual(await api.list(), { teams: [] });
  context.mock.timers.tick(999);
  assert.equal(watches.length, 1);
  context.mock.timers.tick(1);
  watches[1]!.snapshot(true); watches[1]!.fail(); first.snapshot(false);
  assert.deepEqual(events, [true], 'cache and detached callbacks do not confirm recovery');
  context.mock.timers.tick(1_999);
  assert.equal(watches.length, 2);
  context.mock.timers.tick(1);
  watches[2]!.snapshot(false); watches[2]!.snapshot(false);
  assert.deepEqual(events, [true, false, false], 'server snapshots and later index changes resume');
  watches[2]!.fail();
  context.mock.timers.tick(1_000);
  assert.equal(watches.length, 4, 'a successful watch resets the retry delay');

  watches[3]!.fail(); api.close();
  context.mock.timers.tick(60_000);
  assert.equal(watches.length, 4);
});

test('the heartbeat transport preserves the verified server rate limit window', async () => {
  const { teamsTransport } = await import('../../../packages/teams/index');
  const api = teamsTransport('', async () => 'fixture', async () =>
    Response.json({ error: { code: 'RATE_LIMITED', retryAfterMs: 22750 } }, { status: 429 }));
  await assert.rejects(api('/presence', {}), { code: 'RATE_LIMITED', status: 429, retryAfterMs: 22750 });
});
