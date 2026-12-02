import test from 'node:test';
import assert from 'node:assert/strict';
import { TeamsService } from '../src/main/teams/service';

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
      const watch = { snapshot: (fromCache: boolean) => next({ metadata: { fromCache } }), fail, stops: 0 };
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
