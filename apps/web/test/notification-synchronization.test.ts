import assert from 'node:assert/strict';
import { setImmediate as flush, setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createInboxRequest } from '../../../packages/inbox/client';
import type { InboxCommand, InboxNotice, InboxRequest, NotificationBadgeSnapshot } from '../../../packages/inbox/contracts';
import type { NotificationCache, NotificationIntent, NotificationStorage } from '../../../packages/inbox/notification-storage';
import { NotificationsController } from '../../../packages/inbox/notifications';

const key = 'team:team1:channel1';
const accounts = () => {
  const queue = new Map<string, NotificationIntent>();
  let cached: NotificationCache | undefined;
  let lease: string | undefined;
  const patches: NonNullable<Parameters<NotificationStorage['cache']>[1]>[] = [];
  return {
    patches,
    async read() { return { cache: cached, queue: [...queue.values()] }; },
    async cache(_, patch) {
      if (!patch) { cached = undefined; return; }
      patches.push(structuredClone(patch));
      const rows = new Map(cached?.rows.map(row => [row.item.id, row]));
      for (const id of patch.remove) rows.delete(id);
      for (const row of patch.upsert) rows.set(row.item.id, row);
      cached = structuredClone({ ...patch.metadata, rows: [...rows.values()] });
    },
    async seed(value: NotificationCache) { cached = structuredClone(value); },
    async admit(_, items) { for (const item of items) queue.set(item.id, item); },
    async claim(_, owner) {
      if (lease && lease !== owner) return { until: Date.now() + 45_000 };
      const items = [...queue.values()].slice(0, 50);
      if (items.length) lease = owner;
      return { items };
    },
    async finish(_, owner, items = []) {
      if (lease !== owner) return;
      for (const id of items) queue.delete(id);
      lease = undefined;
    },
  } satisfies NotificationStorage & {
    patches: typeof patches;
    seed(value: NotificationCache): Promise<void>;
  };
};

const rows = (size: number) => Array.from({ length: size }, (_, index): InboxNotice => ({
  id: (size - index).toString(16).padStart(64, '0'), key, generation: 1,
  kind: 'message', title: 'Channel', sourceLabel: 'Team', through: size - index,
  lastActivityAt: size - index, seenAt: null, messageId: 'msg' + index,
}));

async function settled(predicate: () => boolean) {
  for (let i = 0; i < 80; i++) {
    if (predicate()) return;
    await delay(15);
  }
  assert.fail('notification model did not settle');
}

test('confirmed shard updates publish the badge immediately and fetch only the changed historic item', async () => {
  const items = rows(500);
  const calls: InboxCommand[] = [];
  const request: InboxRequest = async <T>(command: InboxCommand) => {
    calls.push(command);
    switch (command.action) {
      case 'notices': {
        const after = command.after;
        const start = after ? items.findIndex(item => item.id === after.key) + 1 : 0;
        const end = start + 50, last = items[end - 1]!;
        return structuredClone({ items: items.slice(start, end),
          next: end < items.length ? { key: last.id, lastActivityAt: last.lastActivityAt } : null }) as T;
      }
      case 'notificationItems':
        return structuredClone({ items: items.filter(item => command.ids.includes(item.id)) }) as T;
      default: assert.fail(command.action);
    }
  };
  let receive: (snapshot?: NotificationBadgeSnapshot) => void = () => {};
  const storage = accounts();
  const model = new NotificationsController('uid', request, update => { receive = update; return () => {}; }, storage);
  try {
    await model.start();
    receive({ count: 500, shards: { '0': { revision: 21, changes: [] } } });
    assert.equal(model.getCount(), 500);
    model.setActive(true);
    await settled(() => model.getSnapshot().items.length === 50);
    for (let i = 0; i < 9; i++) await model.more();
    assert.equal(model.getSnapshot().items.length, 500);
    calls.length = 0;
    const changed = items[475]!;
    changed.seenAt = 123;
    receive({ count: 499, shards: { '0': { revision: 22, changes: [{ id: changed.id, state: 'seen' }] } } });
    assert.equal(model.getCount(), 499);
    await settled(() => model.getSnapshot().items[475]?.seenAt === 123);
    assert.deepEqual(calls, [{ action: 'notificationItems', ids: [changed.id] }]);
    assert.equal(model.getSnapshot().items.length, 500);

    const plainRead = items[476]!;
    calls.length = 0;
    storage.patches.length = 0;
    receive({ count: 498, shards: { '0': { revision: 23, changes: [{ id: plainRead.id, state: 'seen', seenAt: 124 }] } } });
    assert.equal(model.getCount(), 498);
    assert.equal(model.getSnapshot().items.find(item => item.id === plainRead.id)?.seenAt, 124);
    await delay(80);
    assert.deepEqual(calls, []);
    assert.deepEqual(storage.patches.map(patch => patch.upsert.map(row => row.item.id)), [[plainRead.id]]);
  } finally {
    model.close();
  }
});

test('an exact receipt for an unloaded item needs no detail request and updates an in-flight page', async () => {
  const items = rows(51), older = items[50]!, tail = items[49]!;
  let receive: (snapshot: NotificationBadgeSnapshot) => void = () => {};
  let finishPage: ((value: unknown) => void) | undefined;
  const calls: InboxCommand[] = [];
  const request: InboxRequest = async <T>(command: InboxCommand) => {
    calls.push(command);
    assert.equal(command.action, 'notices');
    if (!command.after) return { items: items.slice(0, 50), next: { key: tail.id, lastActivityAt: tail.lastActivityAt } } as T;
    return await new Promise<unknown>(resolve => { finishPage = resolve; }) as T;
  };
  const model = new NotificationsController('uid', request, update => { receive = update; return () => {}; }, accounts());
  try {
    await model.start();
    receive({ count: 51, shards: { '0': { revision: 1, changes: [] } } });
    model.setActive(true);
    await settled(() => model.getSnapshot().items.length === 50);
    const page = model.more();
    await settled(() => !!finishPage);
    receive({ count: 50, shards: { '0': { revision: 2, changes: [{ id: older.id, state: 'seen', seenAt: 21 }] } } });
    assert.equal(model.getCount(), 50);
    finishPage?.({ items: [older], next: null });
    await page;
    await delay(65);
    assert.equal(model.getSnapshot().items.at(-1)?.seenAt, 21);
    assert.deepEqual(calls.map(call => call.action), ['notices', 'notices']);
  } finally { model.close(); }
});

test('a resolved approval on an older page is reconciled after restarting with the same shard revision', async () => {
  const items = rows(150), approval = items[75]!;
  approval.kind = 'approval';
  approval.result = 'pending';
  const store = accounts();
  const cursor = (index: number) => ({ key: items[index]!.id, lastActivityAt: items[index]!.lastActivityAt });
  const now = Date.now();
  await store.seed({ rows: items.slice(0, 100).map(item => ({ item, verifiedAt: now })),
    next: cursor(99), paged: true, cloudCount: 150, localCount: 0, countAt: now, revisions: { '0': 1 } });
  const calls: InboxCommand[] = [];
  const request: InboxRequest = async <T>(command: InboxCommand) => {
    calls.push(command);
    if (command.action === 'notices') return structuredClone({ items: items.slice(0, 50), next: cursor(49) }) as T;
    if (command.action === 'notificationItems')
      return { items: structuredClone(items.filter(item => command.ids.includes(item.id))) } as T;
    assert.fail(command.action);
  };
  let receive: (snapshot?: NotificationBadgeSnapshot) => void = () => {};
  const controller = () => new NotificationsController('uid', request,
    update => { receive = update; return () => {}; }, store);
  const snapshot: NotificationBadgeSnapshot = {
    count: 149, shards: { '0': { revision: 2, changes: [{ id: approval.id, state: 'seen' }] } },
  };
  const before = controller();
  try {
    await before.start();
    receive({ count: 150, shards: { '0': { revision: 1, changes: [] } } });
    approval.result = 'approved';
    approval.seenAt = 123;
    receive(snapshot);
    assert.equal(before.getCount(), 149);
    assert.deepEqual(calls, []);
    assert.deepEqual((await store.read()).cache?.invalidated, [{ id: approval.id, local: false }]);
  } finally {
    before.close();
  }

  const after = controller();
  try {
    await after.start();
    receive(snapshot);
    after.setActive(true);
    await settled(() => after.getSnapshot().items.find(item => item.id === approval.id)?.result === 'approved');
    assert.equal(after.getCount(), 149);
    assert.deepEqual(calls, [{ action: 'notices' }, { action: 'notificationItems', ids: [approval.id] }]);
    assert.equal((await store.read()).cache?.invalidated, undefined);
  } finally {
    after.close();
  }
});

test('an overflow discards older cached cloud pages whose changes would otherwise be lost', async () => {
  const items = rows(250), now = Date.now();
  const store = accounts();
  await store.seed({ rows: items.slice(0, 100).map(item => ({ item, verifiedAt: now })),
    next: { key: items[99]!.id, lastActivityAt: items[99]!.lastActivityAt }, paged: true, cloudCount: 250,
    localCount: 0, countAt: now, revisions: { '0': 1 } });
  let receive: (snapshot?: NotificationBadgeSnapshot) => void = () => {};
  const model = new NotificationsController('uid', async command => assert.fail(command.action),
    update => { receive = update; return () => {}; }, store);
  try {
    await model.start();
    for (let i = 0; i < 5; i++) {
      const changes = items.slice(i * 50, i * 50 + 50).map(item => ({ id: item.id, state: 'seen' as const }));
      receive({ count: 200 - i * 50, shards: { '0': { revision: 2 + i, changes } } });
    }
    assert.equal(model.getCount(), 0);
    assert.deepEqual(model.getSnapshot().items, []);
    const { cache } = await store.read();
    assert.equal(cache?.revisions?.['0'], 6);
    assert.equal(cache?.next, undefined);
    assert.equal(cache?.invalidated, undefined);
  } finally {
    model.close();
  }
});

test('offline exact reads batch by conversation and a remote ack for the same ID never double-decrements the badge', async () => {
  const items = rows(9);
  const calls: InboxCommand[] = [];
  let acknowledge!: () => void;
  const sending = new Promise<void>(resolve => { acknowledge = resolve; });
  const request: InboxRequest = async <T>(command: InboxCommand) => {
    calls.push(command);
    if (command.action === 'notificationObserved') {
      await sending;
      return { ok: true } as T;
    }
    if (command.action === 'notices') return { items: structuredClone(items) } as T;
    if (command.action === 'notificationItems') return { items: items.filter(item => command.ids.includes(item.id)) } as T;
    assert.fail(command.action);
  };
  let receive: (snapshot?: NotificationBadgeSnapshot) => void = () => {};
  const model = new NotificationsController('uid', request, update => { receive = update; return () => {}; }, accounts());
  const counts: number[] = [];
  const stop = model.subscribe(() => counts.push(model.getCount()));
  try {
    await model.start();
    receive({ count: 9, shards: { '0': { revision: 8, changes: [] } } });
    model.setActive(true);
    await settled(() => model.getSnapshot().items.length === 9);
    model.setActive(false);
    const [local, alsoRemote] = items;
    model.observe(key, 1, [local!.messageId!]);
    model.observe(key, 1, [alsoRemote!.messageId!]);
    await settled(() => model.getCount() === 7);
    await settled(() => calls.some(call => call.action === 'notificationObserved'));
    const writes = () => calls.filter(call => call.action === 'notificationObserved');
    assert.equal(writes().length, 1);
    assert.deepEqual(writes()[0], { action: 'notificationObserved', key, generation: 1,
      messageIds: [local!.messageId, alsoRemote!.messageId] });
    receive({ count: 8, shards: { '0': { revision: 9, changes: [{ id: alsoRemote!.id, state: 'seen' }] } } });
    assert.equal(model.getCount(), 7);
    receive({ count: 7, shards: { '0': { revision: 10, changes: [{ id: local!.id, state: 'seen' }] } } });
    acknowledge();
    assert.equal(model.getCount(), 7);
    assert.ok(counts.every(count => count >= 7));
  } finally {
    acknowledge();
    stop();
    model.close();
  }
});

test('ending the account cancels a request waiting for authentication and never sends the token', async () => {
  let release!: (token: string) => void;
  const token = new Promise<string>(resolve => { release = resolve; });
  let sends = 0;
  const request = createInboxRequest('/v1/inbox', () => token, async () => {
    sends++;
    return Response.json({});
  });
  const lifetime = new AbortController();
  const requestPromise = request({ action: 'notificationCount' }, { signal: lifetime.signal });
  const error = new Error('INVALID_SESSION');
  lifetime.abort(error);
  await assert.rejects(requestPromise, error);
  release('token');
  await delay(0);
  assert.equal(sends, 0);
});

test('an active history request retries a transient failure with an unchanged live badge', async context => {
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 });
  const [item] = rows(1);
  const calls: InboxCommand[] = [];
  const request: InboxRequest = async <T>(command: InboxCommand) => {
    calls.push(command);
    assert.equal(command.action, 'notices');
    if (calls.length === 1) throw new Error('INBOX_REQUEST_FAILED');
    return { items: [item] } as T;
  };
  const model = new NotificationsController('uid', request, receive => {
    receive({ count: 1, shards: {} });
    return () => {};
  }, accounts());
  try {
    await model.start();
    model.setActive(true);
    context.mock.timers.tick(55);
    await flush();
    assert.equal(model.getSnapshot().error, 'INBOX_REQUEST_FAILED');
    context.mock.timers.tick(5000);
    await flush();
    assert.equal(model.getSnapshot().items[0]?.id, item!.id);
    assert.deepEqual(calls.map(call => call.action), ['notices', 'notices']);
  } finally {
    model.close();
  }
});

test('a delayed history page cannot revert an item read confirmed by a newer detail request', async () => {
  const [unseen] = rows(1);
  let load!: (page: { items: InboxNotice[] }) => void;
  const history = new Promise<{ items: InboxNotice[] }>(resolve => { load = resolve; });
  let started = false;
  const request: InboxRequest = async <T>(command: InboxCommand) => {
    if (command.action === 'notices') { started = true; return await history as T; }
    if (command.action === 'notice') return { item: { ...unseen, seenAt: 123 } } as T;
    assert.fail(command.action);
  };
  const model = new NotificationsController('uid', request, receive => {
    receive({ count: 1, shards: {} });
    return () => {};
  }, accounts());
  try {
    await model.start();
    model.setActive(true);
    await settled(() => started);
    assert.equal((await model.open(unseen!.id)).seenAt, 123);
    load({ items: [unseen!] });
    await settled(() => model.getSnapshot().items.length === 1);
    assert.equal(model.getSnapshot().items[0]?.seenAt, 123);
  } finally {
    model.close();
  }
});

test('a fallback count never reapplies the same cached decrement', async () => {
  const [item] = rows(1);
  const store = accounts();
  await store.seed({ rows: [{ item: item!, verifiedAt: Date.now() }], paged: false,
    cloudCount: 9, localCount: 0, countAt: Date.now() });
  await store.admit('uid', [{ id: 'seen/' + item!.id, action: 'notificationSeen', noticeId: item!.id }]);
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const request: InboxRequest = async <T>(command: InboxCommand) => {
    if (command.action === 'notificationCount') return { count: 8 } as T;
    if (command.action === 'notificationSeen') { await pending; return { ok: true } as T; }
    assert.fail(command.action);
  };
  const model = new NotificationsController('uid', request, undefined, store);
  try {
    await model.start();
    assert.equal(model.getCount(), 8);
    await settled(() => !model.getSnapshot().offline);
    assert.equal(model.getCount(), 8);
    assert.equal(model.getSnapshot().items[0]?.seenAt, 0);
  } finally {
    model.close();
    release();
  }
});

test('an observed exact ID is retried after a transient durable admission failure', async context => {
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 });
  const store = accounts();
  const admit = store.admit;
  let attempts = 0;
  store.admit = async (uid, items) => {
    if (++attempts === 1) throw new Error('NOTIFICATION_STORAGE_FAILED');
    await admit(uid, items);
  };
  const writes: InboxCommand[] = [];
  const request: InboxRequest = async <T>(command: InboxCommand) => {
    writes.push(command);
    return { ok: true } as T;
  };
  const model = new NotificationsController('uid', request, receive => {
    receive({ count: 0, shards: {} });
    return () => {};
  }, store);
  try {
    await model.start();
    model.observe(key, 1, ['visible']);
    await flush();
    assert.equal(model.getSnapshot().error, 'NOTIFICATION_STORAGE_FAILED');
    assert.deepEqual(writes, []);
    context.mock.timers.tick(5000);
    await flush();
    context.mock.timers.tick(55);
    await flush();
    assert.equal(attempts, 2);
    assert.deepEqual(writes, [{ action: 'notificationObserved', key, generation: 1, messageIds: ['visible'] }]);
  } finally {
    model.close();
  }
});

test('an available HTTP tally cannot extend a cloud row lease after the live source is lost', async context => {
  const now = 500_000;
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now });
  const [item] = rows(1);
  const store = accounts();
  await store.seed({ rows: [{ item: item!, verifiedAt: now - 299_650 }], paged: false,
    cloudCount: 1, localCount: 0, countAt: now, revisions: {} });
  let watchError: (error: Error) => void = () => {};
  const request: InboxRequest = async <T>(command: InboxCommand) => {
    assert.equal(command.action, 'notificationCount');
    return { count: 1 } as T;
  };
  const model = new NotificationsController('uid', request, (receive, error) => {
    watchError = error;
    receive({ count: 1, shards: {} });
    return () => {};
  }, store);
  try {
    await model.start();
    watchError(new Error('INBOX_OFFLINE'));
    context.mock.timers.tick(55);
    await flush();
    assert.equal(model.getSnapshot().offline, false);
    assert.equal(model.getSnapshot().items.length, 1);
    context.mock.timers.tick(295);
    await flush();
    assert.equal(model.getSnapshot().items.length, 0);
    assert.equal(model.getCount(), 1);
  } finally {
    model.close();
  }
});
