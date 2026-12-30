import test from 'node:test';
import assert from 'node:assert/strict';
import { TeamsService } from '../src/main/teams/service';
import type { MessageCommand, MessageSnapshot } from '../../../packages/teams/messages';
import { ATTACHMENT_PREVIEW_BYTES, previewAttachment } from '../../../packages/teams/attachments';
import type { TeamsMessageSession } from '../src/main/teams/messageWindow';

test('Teams mutation is bound to the panel account across a token refresh', async context => {
  let uid = 'alice', changed: (() => void) | undefined, release!: (value: string) => void, calls = 0;
  const token = new Promise<string>(resolve => { release = resolve; });
  const account = { snapshot: () => ({ user: { uid } }), getIdToken: () => token,
    onChanged(fn: () => void) { changed = fn; return () => { changed = undefined; }; } };
  context.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json({ ok: true }); });
  const service = new TeamsService(account, {});
  const operation = service.execute({ action: 'join', code: 'a'.repeat(32), requestId: 'request01' }, 'alice');
  uid = 'bob'; changed?.(); release('synthetic-token');
  await assert.rejects(operation, /INVALID_SESSION/u);
  assert.equal(calls, 0, 'must reject before sending a token from the replacement account');
  await assert.rejects(service.execute({ action: 'join', code: 'a'.repeat(32), requestId: 'request02' }, 'alice'), /INVALID_SESSION/u);
  assert.equal(calls, 0); service.close();
});
test('Teams response from a prior account is discarded', async context => {
  let uid = 'alice', changed: (() => void) | undefined, release!: (value: Response) => void, sent!: () => void;
  const sending = new Promise<void>(resolve => { sent = resolve; });
  const response = new Promise<Response>(resolve => { release = resolve; });
  const account = { snapshot: () => ({ user: { uid } }), getIdToken: async () => 'synthetic-token',
    onChanged(fn: () => void) { changed = fn; return () => {}; } };
  context.mock.method(globalThis, 'fetch', async () => { sent(); return response; });
  const service = new TeamsService(account, {});
  const operation = service.execute({ action: 'create', teamId: 'request01', name: 'Synthetic' }, 'alice');
  await sending; uid = 'bob'; changed?.(); release(Response.json({ teamId: 'request01' }));
  await assert.rejects(operation, /INVALID_SESSION/u); service.close();
});

test('Desktop restores an index listener on the cached SDK session and cancels retries on account reset', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  context.mock.method(globalThis, 'fetch', async () => Response.json({ teams: [] }));
  let epoch = 0, changed = () => {};
  const service = new TeamsService({ snapshot: () => ({ user: { uid: 'alice' } }), sessionEpoch: () => epoch,
    getIdToken: async () => 'synthetic-token', onChanged(callback) { changed = callback; return () => {}; } }, {});
  context.after(() => service.close());
  const watches: { snapshot(cached: boolean): void; fail(): void; stops: number }[] = [];
  Object.assign(service, {
    session: { db: {}, close: async () => {} },
    sdk: { collection: (_db: unknown, ...path: string[]) => path, onSnapshot(path: string[], _options: unknown,
      next: (snapshot: { metadata: { fromCache: boolean } }) => void, fail: () => void) {
      assert.deepEqual(path, ['users', 'alice', 'teams']);
      const watch = { snapshot: (fromCache: boolean) => {
        const value = { metadata: { fromCache }, docs: [], docChanges: () => [{}] };
        next(value);
      }, fail, stops: 0 };
      watches.push(watch);
      return () => { watch.stops++; };
    } },
  });
  const events: (boolean | undefined)[] = [];
  service.onChanged(change => events.push(change.invalidated));
  assert.deepEqual(await service.list('alice'), { teams: [] });
  watches[0]!.fail();
  assert.equal(watches[0]!.stops, 1);
  await service.list('alice');
  context.mock.timers.tick(999);
  assert.equal(watches.length, 1);
  context.mock.timers.tick(1);
  watches[0]!.snapshot(false); watches[1]!.snapshot(true);
  assert.deepEqual(events, [true]);
  watches[1]!.snapshot(false); watches[1]!.snapshot(false);
  assert.deepEqual(events, [true, false, false]);

  watches[1]!.fail();
  epoch++; changed();
  watches[1]!.snapshot(false);
  context.mock.timers.tick(60_000);
  assert.equal(watches.length, 2);
  assert.deepEqual(events, [true, false, false, true, true]);
});

test('a cold Teams list runs alongside SDK sign-in and shares one HTTP read per account', async context => {
  let uid = 'alice', changed = () => {};
  const service = new TeamsService({ snapshot: () => ({ user: { uid } }),
    getIdToken: async () => 'fixture', onChanged(callback) { changed = callback; return () => {}; } }, {});
  context.after(() => service.close());
  let reads = 0, sessions = 0;
  const pending: Array<(value: Response) => void> = [];
  context.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/session')) { sessions++; return new Promise(() => {}); }
    assert.ok(url.endsWith('/v1/teams'));
    reads++;
    return new Promise<Response>(resolve => pending.push(resolve));
  });
  Object.assign(service, { sdk: {} });
  const a = service.list(uid), b = service.list(uid);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sessions, 1); assert.equal(reads, 1);
  await assert.rejects(service.list('bob'), /INVALID_SESSION/);
  uid = 'bob'; changed();
  const c = service.list(uid);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 2);
  pending[0]!(Response.json({ teams: [] }));
  await Promise.all([assert.rejects(a, /INVALID_SESSION/), assert.rejects(b, /INVALID_SESSION/)]);
  pending[1]!(Response.json({ teams: [] }));
  assert.deepEqual(await c, { teams: [] });
});

test('a matching first index snapshot does not restart a slow list, while a membership change refreshes it', async context => {
  const service = new TeamsService({ snapshot: () => ({ user: { uid: 'alice' } }),
    getIdToken: async () => 'fixture', onChanged: () => () => {} }, {});
  context.after(() => service.close());
  let send!: (value: unknown) => void, finish!: (response: Response) => void;
  Object.assign(service, { session: { db: {}, close: async () => {} }, sdk: { collection: () => ({}),
    onSnapshot(_path: unknown, _options: unknown, next: typeof send) { send = next; return () => {}; } } });
  context.mock.method(globalThis, 'fetch', () => new Promise<Response>(resolve => { finish = resolve; }));
  const events: Array<boolean | undefined> = [];
  service.onChanged(event => events.push(event.invalidated));
  const request = service.list('alice');
  await new Promise(resolve => setImmediate(resolve));
  const team = { id: 'team-aaaa', name: 'Alpha', generation: 1, memberCount: 2, role: 'owner', duties: ['editProfile'] };
  const server = { metadata: { fromCache: false }, docs: [{ id: team.id, data: () => ({ role: 'owner', generation: 1 }) }], docChanges: () => [] };
  send({ metadata: { fromCache: true } }); send(server);
  finish(Response.json({ teams: [team] }));
  await request;
  send({ metadata: { fromCache: true } }); send(server);
  assert.deepEqual(events, []);
  send({ ...server, docChanges: () => [{}] });
  assert.deepEqual(events, [false], 'profile-only changes refresh in place');
  send({ ...server, docs: [], docChanges: () => [{}] });
  assert.deepEqual(events, [false, true]);
});

const scope = { teamId: 'team_001', generation: 1 };
const missing: MessageSnapshot = { ...scope, uid: 'alice', kind: 'error', fromCache: false, error: 'STALE_MEMBERSHIP', initialMemberMissing: true };
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

function recoveryHarness(read: () => Promise<{ generation: number; cached?: boolean } | undefined>) {
  let uid = 'alice', changed = () => {};
  const service = new TeamsService({ snapshot: () => ({ user: { uid } }), getIdToken: async () => 'synthetic',
    onChanged(callback) { changed = callback; return () => {}; } }, {});
  const calls: string[] = [], received: MessageSnapshot[] = [];
  const listeners: Array<(snapshot: MessageSnapshot) => void> = [];
  const session = (name: string): Pick<TeamsMessageSession, 'watch' | 'close'> => ({
    watch(id, _scope, _conversation, next) {
      listeners.push(next); calls.push(name + ':' + id);
      return () => calls.push('stop:' + id);
    },
    close: async (...args) => { calls.push('close:' + name + ':' + args.length); },
  });
  const state = service as unknown as { dataSession?: ReturnType<typeof session>; dataOperation: Promise<void>; memoryOnlyMessages: boolean };
  state.dataSession = session('disk');
  Object.assign(service, {
    firestore: async () => ({ db: {}, sdk: {
      doc: (_: unknown, ...path: string[]) => path,
      getDoc: async (path: string[]) => {
        assert.deepEqual(path, ['teams', scope.teamId, 'members', 'alice']);
        const row = await read();
        return { data: () => row, metadata: { fromCache: !!row?.cached } };
      },
    } }),
    connectMessages: async () => {
      await state.dataOperation;
      return state.dataSession ??= session(state.memoryOnlyMessages ? 'memory' : 'disk');
    },
  });
  service.onMessageSnapshot(({ snapshot }) => received.push(snapshot));
  return { service, received, listeners, calls, change: () => { uid = 'bob'; changed(); },
    watch: (id: string) => service.watchMessages(id, uid, scope, '') };
}

test('a false missing membership reopens once in memory and reattaches live watches without clearing storage', async t => {
  const h = recoveryHarness(async () => ({ generation: 1 }));
  t.after(() => h.service.close());
  await h.watch('first'); await h.watch('second');
  h.listeners[0]!(missing); h.listeners[1]!(missing);
  await flush();
  assert.deepEqual(h.calls, ['disk:ui:first', 'disk:ui:second', 'stop:ui:first', 'stop:ui:second',
    'close:disk:0', 'memory:ui:first', 'memory:ui:second']);
  h.listeners[0]!(missing);
  assert.equal(h.received.length, 0);
  h.listeners[2]!({ ...scope, uid: 'alice', kind: 'directory', fromCache: false, conversations: [] });
  assert.equal(h.received[0]?.kind, 'directory');
  h.listeners[3]!(missing);
  await flush();
  assert.equal(h.listeners.length, 4);
  const failure = h.received.at(-1);
  assert.ok(failure?.kind === 'error' && failure.error === 'MESSAGE_LISTENER_FAILED' && !failure.retryable);
});

test('only matching live membership can trigger recovery and a network failure does not revoke membership', async t => {
  for (const [row, expected] of [
    [undefined, 'STALE_MEMBERSHIP'], [{ generation: 2 }, 'STALE_MEMBERSHIP'],
    [{ generation: 1, cached: true }, 'MESSAGE_LISTENER_FAILED'], ['unavailable', 'MESSAGE_LISTENER_FAILED'],
    ['permission-denied', 'MEMBERSHIP_REQUIRED'],
  ] as const) {
    const h = recoveryHarness(async () => { if (typeof row === 'string') throw { code: row }; return row; });
    t.after(() => h.service.close());
    await h.watch('one'); h.listeners[0]!(missing); await flush();
    assert.deepEqual(h.calls, ['disk:ui:one']);
    const verdict = h.received.at(-1);
    assert.ok(verdict?.kind === 'error' && verdict.error === expected);
    assert.equal(verdict.retryable, expected === 'MESSAGE_LISTENER_FAILED');
  }
});

test('a released listener or account change invalidates an in-flight membership check', async t => {
  for (const changeAccount of [true, false]) {
    let confirm!: (value: { generation: number }) => void;
    const h = recoveryHarness(() => new Promise(resolve => { confirm = resolve; }));
    t.after(() => h.service.close());
    await h.watch('one'); h.listeners[0]!(missing); await flush();
    if (changeAccount) h.change(); else h.service.releaseMessageWatches('one');
    confirm({ generation: 1 }); await flush();
    assert.equal(h.listeners.length, 1);
    assert.deepEqual(h.received.map(row => row.kind === 'error' ? row.error : row.kind), changeAccount ? ['INVALID_SESSION'] : []);
  }
});

test('a notice preview goes directly through the authorized message API in both scopes without marking read', async context => {
  const account = { snapshot: () => ({ user: { uid: 'alice' } }), getIdToken: async () => 'fixture',
    onChanged() { return () => {}; } };
  const service = new TeamsService(account, {});
  context.after(() => service.close());
  Object.assign(service, { connect: async () => {} });
  const calls: unknown[] = [];
  context.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
    calls.push(JSON.parse(String(options.body)));
    return Response.json({ messages: [] });
  });
  const command = { action: 'noticeMessage' as const, conversationId: 'thread_0123', generation: 1, seq: 4, messageId: 'target_01' };
  const team = { ...command, teamId: 'team_0123' }, hosted = { ...command, serviceId: 's_service_0123' };
  await service.messages(team, 'alice');
  await service.serviceMessages(hosted, 'alice');
  await assert.rejects(service.messages(team, 'bob'), /INVALID_SESSION/);
  assert.deepEqual(calls, [team, hosted]);
});

test('Desktop sends one bounded text preview request and never fetches file parts on missing proof', async context => {
  const service = new TeamsService({ snapshot: () => ({ user: { uid: 'alice' } }), getIdToken: async () => 'fixture',
    onChanged() { return () => {}; } }, {});
  context.after(() => service.close());
  Object.assign(service, { connect: async () => {} });
  const file = { attachmentId: 'file_12345', name: 'orders.txt', mime: 'text/plain' as const,
    byteLength: ATTACHMENT_PREVIEW_BYTES + 12, sha256: 'a'.repeat(64) };
  const requests: unknown[] = [];
  context.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
    requests.push(JSON.parse(String(options.body)).payload);
    return Response.json({ ...file, preview: null });
  });
  const api = { messages: <T>(command: MessageCommand, signal?: AbortSignal) => service.messages<T>(command, 'alice', signal) };
  await assert.rejects(previewAttachment(api, { teamId: 'team_0123', generation: 1 }, file), /ATTACHMENT_DAMAGED/u);
  assert.deepEqual(requests, [{ attachmentId: file.attachmentId, index: 0, previewOnly: true }]);
});

test('Desktop sends page verification directly to the authorized dataset page endpoint', async context => {
  const service = new TeamsService({ snapshot: () => ({ user: { uid: 'alice' } }), getIdToken: async () => 'fixture',
    onChanged() { return () => {}; } }, {});
  context.after(() => service.close());
  const request = { action: 'verify', page: 'orders_page', version: 'a'.repeat(64) };
  const requests: unknown[] = [];
  context.mock.method(globalThis, 'fetch', async (url: unknown, options: RequestInit) => {
    requests.push([new URL(String(url)).pathname.split('/').at(-1), JSON.parse(String(options.body))]);
    return Response.json({ verified: true });
  });
  assert.deepEqual(await service.datasets('alice', { action: 'page', request }), { verified: true });
  await assert.rejects(service.datasets('bob', { action: 'page', request }), /INVALID_SESSION/u);
  assert.deepEqual(requests, [['dataset-pages', request]]);
});
