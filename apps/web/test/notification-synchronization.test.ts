import assert from 'node:assert/strict';
import { setImmediate as flush, setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createInboxRequest } from '../../../packages/inbox/client';
import type { InboxCommand, InboxNotice, InboxRequest, NotificationCount, NotificationBadgeSnapshot } from '../../../packages/inbox/contracts';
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

test('desktop badge and tally updates reuse loaded history while merging session counts', async t => {
  const storage = accounts(), time = Date.now(), other = 'assistant:source:other';
  const localSessions = { [key]: { unread: true, pending: ['input'] } };
  const cloudSessions = { [key]: { unread: true, pending: ['approval'] } };
  await storage.seed({ rows: rows(500).map(item => ({ item, verifiedAt: time })), countAt: time,
    localSessions, cloudSessions, localCount: 1, cloudCount: 1, paged: true, revisions: { '0': 1 } });
  const model = new NotificationsController('uid', async <T>(command: InboxCommand) => {
    assert.equal(command.action, 'notificationCount');
    return { count: 2, localCount: 1, localSessions, cloudSessions: {
      ...cloudSessions, [other]: { unread: true, pending: [] },
    } } as T;
  }, () => () => {}, storage, async () => ({ items: [] }));
  t.after(() => model.close());
  await model.start();
  const initial = model.getSnapshot().items;
  assert.equal(model.getCount(), 1);
  model.changed({ count: 3, localCount: 1, localSessions, shards: { '0': { revision: 2, changes: [] } } });
  await settled(() => model.getCount() === 2);
  assert.deepEqual(model.getSnapshot().sessions?.[key]?.pending, ['input', 'approval']);
  assert.equal(model.getSnapshot().items, initial);
});

test('unrelated observations drain without publishing history, including a different generation of the same message', async t => {
  const storage = accounts(), time = Date.now(), items = rows(500);
  await storage.seed({ rows: items.map(item => ({ item, verifiedAt: time })), countAt: time,
    localCount: 0, cloudCount: items.length, paged: true, revisions: {} });
  const calls: InboxCommand[] = [];
  const model = new NotificationsController('uid', async <T>(command: InboxCommand) => {
    calls.push(command);
    assert.equal(command.action, 'notificationObserved');
    return { seen: [] } as T;
  }, update => { update({ count: items.length, shards: {} }); return () => {}; }, storage);
  t.after(() => model.close());
  await model.start();
  const initial = model.getSnapshot();
  let renders = 0;
  model.subscribe(() => { renders++; });
  model.observe(key, 2, [items[0]!.messageId!]);
  model.observe(key, 1, Array.from({ length: 99 }, (_, n) => 'unrelated' + n));
  await settled(() => calls.length === 3);
  assert.deepEqual((await storage.read()).queue, []);
  assert.equal(model.getSnapshot(), initial);
  assert.equal(renders, 0);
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
      return { seen: items.slice(0, 2).map(row => ({ id: row.id, seenAt: 123 })) } as T;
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
    if (command.action === 'notificationSeen') { await pending; return { seen: [{ id: item!.id, seenAt: 123 }] } as T; }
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
    return { seen: [] } as T;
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

test('a terminal listener error refreshes fallback counts and resubscribes without applying late callbacks', async context => {
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  let count = 1, reads = 0, stops = 0;
  const sessions: { receive(snapshot: NotificationBadgeSnapshot): void; fail(error: Error): void }[] = [];
  const request: InboxRequest = async <T>(command: InboxCommand) => {
    assert.equal(command.action, 'notificationCount');
    reads++;
    return { count } as T;
  };
  const model = new NotificationsController('uid', request, (receive, fail) => {
    sessions.push({ receive, fail });
    return () => { stops++; };
  }, accounts());
  const tick = async (value: number) => { context.mock.timers.tick(value); await flush(); };
  try {
    await model.start();
    sessions[0]!.receive({ count, shards: {} });
    sessions[0]!.fail(new Error('unavailable'));
    assert.equal(stops, 1);
    count = 0;
    await tick(55);
    assert.equal(model.getCount(), 0);
    await tick(5000);
    assert.equal(sessions.length, 2);
    sessions[0]!.receive({ count: 50, shards: {} });
    assert.equal(model.getCount(), 0);
    count = 2;
    await tick(5000);
    await tick(55);
    assert.equal(model.getCount(), 2);
    sessions[1]!.receive({ count: 3, shards: {} });
    assert.equal(model.getCount(), 3);
    await tick(10_000);
    assert.equal(reads, 2);
  } finally {
    model.close();
  }
});

test('a receipt survives a full document navigation and drains in an HTTP-only controller', async () => {
  const [item] = rows(1);
  const storage = accounts();
  await storage.seed({ rows: [{ item: item!, verifiedAt: Date.now() }], cloudCount: 1, localCount: 0,
    countAt: Date.now(), paged: false });
  const writes: InboxCommand[] = [];
  const request: InboxRequest = async <T>(command: InboxCommand) => {
    if (command.action === 'notificationSeen') { writes.push(command); return { seen: [{ id: item!.id, seenAt: 123 }] } as T; }
    if (command.action === 'notificationCount') return { count: writes.length ? 0 : 1 } as T;
    if (command.action === 'notificationItems') return { items: [{ ...item, seenAt: Date.now() }] } as T;
    assert.fail(command.action);
  };
  const workspace = new NotificationsController('uid', request, () => () => {}, storage);
  await workspace.start();
  const opened = await workspace.open(item!.id, true);
  assert.equal(opened.cached, true);
  assert.equal(workspace.getCount(), 0);
  assert.deepEqual(writes, []);
  workspace.close();
  const remote = new NotificationsController('uid', request, undefined, storage);
  try {
    await remote.start();
    await settled(() => writes.length > 0);
    assert.deepEqual(writes, [{ action: 'notificationSeen', ids: [item!.id] }]);
    await settled(() => storage.patches.some(patch => patch.upsert.some(cached => cached.item.seenAt !== null)));
    assert.deepEqual((await storage.read()).queue, []);
  } finally {
    remote.close();
  }
});

test('an authorized online notice uses an exact receipt when IndexedDB is unavailable', async () => {
  const [item, untouched] = rows(2);
  const writes: InboxCommand[] = [];
  const disabled = async () => { throw new Error('NOTIFICATION_STORAGE_FAILED'); };
  const storage = { read: disabled, cache: disabled, admit: disabled, claim: disabled, finish: disabled };
  let online = true;
  const model = new NotificationsController('uid', async <T>(command: InboxCommand) => {
    if (!online) throw new TypeError('Failed to fetch');
    if (command.action === 'notice') return { item: command.id === item!.id ? item : untouched } as T;
    if (command.action === 'notificationSeen') { writes.push(command); return { seen: [{ id: item!.id, seenAt: 123 }] } as T; }
    if (command.action === 'notificationCount') return { count: 2 } as T;
    assert.fail(command.action);
  }, receive => { receive({ count: 2, shards: {} }); return () => {}; }, storage);
  try {
    assert.equal((await model.open(item!.id, true)).cached, undefined);
    assert.equal(model.getCount(), 1);
    online = false;
    await assert.rejects(model.open(untouched!.id, true), /Failed to fetch/);
    assert.deepEqual(writes, [{ action: 'notificationSeen', ids: [item!.id] }]);
  } finally {
    model.close();
  }
});

test('superseded open and withdrawn details neither navigate nor queue a seen receipt', async () => {
  const [older, latest] = rows(2);
  let sendOld!: (value: { item: InboxNotice }) => void;
  let sendLatest!: (value: { item: InboxNotice }) => void;
  let receive!: (value: NotificationBadgeSnapshot) => void;
  const oldResult = new Promise(resolve => { sendOld = resolve; });
  const latestResult = new Promise(resolve => { sendLatest = resolve; });
  const storage = accounts();
  const model = new NotificationsController('uid', async <T>(command: InboxCommand) => {
    assert.equal(command.action, 'notice');
    return await (command.id === older!.id ? oldResult : latestResult) as T;
  }, change => { receive = change; return () => {}; }, storage);
  try {
    await model.start();
    receive({ count: 2, shards: { a: { revision: 1, changes: [] } } });
    let current = true;
    const previous = model.open(older!.id, true, () => current);
    await flush();
    current = false;
    const next = model.open(latest!.id, true);
    await flush();
    receive({ count: 1, shards: { a: { revision: 2, changes: [{ id: latest!.id, state: 'removed' }] } } });
    sendOld({ item: older! });
    sendLatest({ item: latest! });
    await assert.rejects(previous, /NOTICE_OPEN_CANCELLED/);
    await assert.rejects(next, /NOTICE_MISSING/);
    assert.deepEqual((await storage.read()).queue, []);
    assert.equal(model.getSnapshot().items.length, 0);
  } finally {
    model.close();
  }
});

test('partial receipts persist exact timestamps and reconcile omitted IDs without a second badge deduction', async () => {
  const [accepted, omitted, untouched] = rows(3);
  const storage = accounts();
  await storage.seed({ rows: [accepted!, omitted!, untouched!].map(item => ({ item, verifiedAt: Date.now() })),
    cloudCount: 3, localCount: 0, countAt: Date.now(), paged: false, revisions: { a: 1 } });
  const calls: InboxCommand[] = [];
  const request: InboxRequest = async <T>(command: InboxCommand) => {
    calls.push(command);
    if (command.action === 'notificationObserved') return {
      seen: [{ id: accepted!.id, seenAt: 123 }, { id: omitted!.id, seenAt: -1 }, { id: untouched!.id, seenAt: 124 }],
    } as T;
    if (command.action === 'notificationItems') return { items: [omitted] } as T;
    if (command.action === 'notificationCount') return { count: 2 } as T;
    assert.fail(command.action);
  };
  let receive!: (snapshot: NotificationBadgeSnapshot) => void;
  const model = new NotificationsController('uid', request, change => { receive = change; return () => {}; }, storage);
  const restarted = new NotificationsController('uid', request, () => () => {}, storage);
  try {
    await model.start();
    receive({ count: 3, shards: { a: { revision: 1, changes: [] } } });
    model.observe(key, 1, [accepted!.messageId!, omitted!.messageId!]);
    await settled(() => model.getCount() === 1);
    await settled(() => model.getCount() === 2);
    assert.deepEqual(model.getSnapshot().items.map(item => item.seenAt), [123, null, null]);
    await settled(() => calls.some(command => command.action === 'notificationItems'));
    assert.deepEqual(calls.find(command => command.action === 'notificationItems'), { action: 'notificationItems', ids: [omitted!.id] });
    assert.deepEqual((await storage.read()).queue, []);
    await restarted.start();
    assert.equal(restarted.getCount(), 2);
    assert.deepEqual(restarted.getSnapshot().items.map(item => item.seenAt), [123, null, null]);
    receive({ count: 2, shards: { a: { revision: 2, changes: [{ id: accepted!.id, state: 'seen', seenAt: 123 }] } } });
    assert.equal(model.getCount(), 2);
  } finally {
    model.close();
    restarted.close();
  }
});

test('an empty online receipt cannot mark an unavailable notice as seen', async () => {
  const [item] = rows(1);
  const disabled = async () => { throw new Error('NOTIFICATION_STORAGE_FAILED'); };
  const model = new NotificationsController('uid', async <T>(command: InboxCommand) => {
    if (command.action === 'notice') return { item } as T;
    if (command.action === 'notificationSeen') return { seen: [] } as T;
    if (command.action === 'notificationItems') return { items: [] } as T;
    if (command.action === 'notificationCount') return { count: 0 } as T;
    assert.fail(command.action);
  }, receive => { receive({ count: 1, shards: {} }); return () => {}; },
    { read: disabled, cache: disabled, admit: disabled, claim: disabled, finish: disabled });
  try {
    await assert.rejects(model.open(item!.id, true), /NOTICE_MISSING/);
    assert.equal(model.getSnapshot().items[0]?.seenAt, null);
    await settled(() => model.getSnapshot().items.length === 0);
  } finally {
    model.close();
  }
});

test('an offline session open resumes exact scoped receipts after restart, including past an empty page', async t => {
  const storage = accounts(), notices = rows(60), selected = notices[1]!;
  const cloudSessions = { [key]: { unread: true, pending: [] } };
  await storage.seed({ rows: [{ item: selected, verifiedAt: Date.now() }], paged: false, cloudCount: 1,
    localCount: 0, cloudSessions, localSessions: {}, countAt: Date.now() });
  const local = async () => ({ items: [], next: null, localIds: [] });
  const offline = new NotificationsController('owner', async () => { throw new Error('INBOX_OFFLINE'); },
    undefined, storage, local);
  try {
    await offline.start();
    await offline.open(selected.id);
    const saved = await storage.read();
    assert.ok(saved.queue.some(intent => intent.action === 'notificationReceiptPage' &&
      intent.through.key === selected.id && intent.through.lastActivityAt === selected.lastActivityAt));
  } finally { offline.close(); }
  const seen = new Set<string>([notices[2]!.id]); // Another device has already read this one.
  const cuts: string[] = [], batches: number[] = [];
  const expected = notices.slice(1).map(item => item.id);
  const request: InboxRequest = async <T>(command: InboxCommand) => {
    switch (command.action) {
      case 'notificationReceiptPage': {
        assert.equal(command.key, key);
        assert.equal(command.generation, 1);
        assert.deepEqual(command.through, { key: selected.id, lastActivityAt: selected.lastActivityAt });
        cuts.push(command.after ?? '');
        const marker = (n: number) => n.toString(16).padStart(64, '0');
        if (!command.after) return { ids: [], next: marker(1) } as T;
        const first = command.after === marker(1);
        return { ids: (first ? expected.slice(0, 50) : expected.slice(50)).filter(id => !seen.has(id)),
          next: first ? marker(51) : null } as T;
      }
      case 'notificationSeen':
        batches.push(command.ids.length);
        for (const id of command.ids) seen.add(id);
        return { seen: command.ids.map(id => ({ id, seenAt: 100 })) } as T;
      case 'notificationItems': return { items: [] } as T;
      case 'notificationCount': return { count: 1, localCount: 0, localSessions: {}, cloudSessions } as T;
      default: assert.fail(command.action);
    }
  };
  const restored = new NotificationsController('owner', request, undefined, storage, local);
  t.after(() => restored.close());
  await restored.start();
  await settled(() => seen.size === expected.length);
  assert.deepEqual([...seen].sort(), [...expected].sort());
  assert.equal(cuts.length, 3);
  assert.ok(batches.every(n => n <= 50));
});

const storedPage = (id: string) => ({ id, action: 'notificationReceiptPage' as const, key, generation: 1,
  through: { key: 'a'.repeat(64), lastActivityAt: 100 } });

test('permanent page failures retire only their intent and malformed cursors cannot block the next receipt', async t => {
  const storage = accounts(), codes = ['SOURCE_ACCESS_REQUIRED', 'STALE_MEMBERSHIP', 'permission-denied'];
  const inputs = [...codes.map(code => storedPage(code)), storedPage('invalid-response'),
    { ...storedPage('invalid-input'), after: 'bad' }, storedPage('valid')];
  await storage.admit('owner', inputs);
  const calls: string[] = [], errors: string[] = [];
  const model = new NotificationsController('owner', async <T>(command: InboxCommand) => {
    if (command.action === 'notificationCount') return { count: 0 } as T;
    if (command.action === 'notificationReceiptPage') {
      const index = calls.length;
      calls.push(command.action);
      if (index < codes.length) throw Error(codes[index]);
      if (index === codes.length) return { ids: [], next: 'broken' } as T;
      return { ids: ['c'.repeat(64)], next: null } as T;
    }
    if (command.action === 'notificationSeen') {
      calls.push(command.action);
      return { seen: command.ids.map(id => ({ id, seenAt: 42 })) } as T;
    }
    assert.fail(command.action);
  }, undefined, storage);
  t.after(() => model.close());
  model.subscribe(() => errors.push(model.getSnapshot().error));
  await model.start();
  await settled(() => calls.includes('notificationSeen'));
  assert.equal(calls.filter(action => action === 'notificationReceiptPage').length, 5);
  assert.ok(errors.includes('NOTIFICATION_ACK_INVALID'));
  assert.ok(errors.includes('NOTIFICATION_CURSOR_INVALID'));
  assert.equal((await storage.read()).queue.length, 0);
});

test('successful counts cannot retry rejected receipts within the same credential revision', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const storage = accounts();
  await storage.admit('owner', [storedPage('one')]);
  let accepted = false, attempts = 0, tallies = 0;
  const request: InboxRequest = async <T>(command: InboxCommand) => {
    if (command.action === 'notificationCount') { tallies++; return { count: 0 } as T; }
    assert.equal(command.action, 'notificationReceiptPage');
    attempts++;
    if (!accepted) throw Error('INVALID_SESSION');
    return { ids: [], next: null } as T;
  };
  const original = new NotificationsController('owner', request, undefined, storage);
  t.after(() => original.close());
  await original.start();
  t.mock.timers.tick(1);
  await flush();
  for (let n = 0; n < 5; n++) {
    original.changed();
    t.mock.timers.tick(1000);
    await flush();
  }
  assert.ok(tallies >= 5);
  assert.equal(attempts, 1);
  assert.equal((await storage.read()).queue.length, 1);

  // Desktop reinstalls the controller for the same uid only after a credential revision changes.
  original.close();
  accepted = true;
  const authenticated = new NotificationsController('owner', request, undefined, storage);
  t.after(() => authenticated.close());
  await authenticated.start();
  t.mock.timers.tick(1);
  await flush();
  assert.equal(attempts, 2);
  assert.deepEqual((await storage.read()).queue, []);
});

test('authentication failure cancels the already scheduled drain before it can claim a page', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const storage = accounts(), claim = t.mock.method(storage, 'claim');
  await storage.admit('owner', [storedPage('scheduled')]);
  let rejectWatch!: (error: Error) => void;
  const model = new NotificationsController('owner', async <T>(command: InboxCommand) => {
    assert.equal(command.action, 'notificationCount');
    return { count: 0 } as T;
  }, (_change, error) => { rejectWatch = error; return () => {}; }, storage);
  t.after(() => model.close());
  await model.start(); // A restored pending page has scheduled its zero-delay drain.
  rejectWatch(Error('INVALID_SESSION'));
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(claim.mock.callCount(), 0);
  assert.equal((await storage.read()).queue.length, 1);
});

test('closing the original account during a page leaves it replayable and admits no late receipt', async () => {
  const old = accounts(), other = accounts(), exactId = 'c'.repeat(64);
  await old.admit('alice', [storedPage('original')]);
  let release: (() => void) | undefined;
  const first = new NotificationsController('alice', async <T>(command: InboxCommand) => {
    if (command.action === 'notificationCount') return { count: 0 } as T;
    await new Promise<void>(resolve => { release = resolve; });
    return { ids: [exactId], next: null } as T;
  }, undefined, old);
  await first.start();
  await settled(() => !!release);
  first.close();
  const second = new NotificationsController('bob', async <T>(cmd: InboxCommand) => {
    assert.equal(cmd.action, 'notificationCount');
    return { count: 0 } as T;
  }, undefined, other);
  try {
    await second.start();
    release!();
    await flush();
    assert.deepEqual((await old.read()).queue.map(x => x.id), ['original']);
    assert.deepEqual((await other.read()).queue, []);
  } finally { second.close(); }

  // Model a crash after atomic admission of the exact receipt but before finishing its parent.
  await old.admit('alice', [{ id: 'seen/' + exactId, action: 'notificationSeen', noticeId: exactId }]);
  let writes = 0;
  const restored = new NotificationsController('alice', async <T>(cmd: InboxCommand) => {
    if (cmd.action === 'notificationReceiptPage') return { ids: [exactId], next: null } as T;
    if (cmd.action === 'notificationSeen') {
      assert.deepEqual(cmd.ids, [exactId]);
      writes++;
      return { seen: [{ id: exactId, seenAt: 42 }] } as T;
    }
    return { count: 0 } as T;
  }, undefined, old);
  try {
    await restored.start();
    await settled(() => writes > 0);
    assert.equal(writes, 1);
    assert.deepEqual((await old.read()).queue, []);
  } finally { restored.close(); }
});

test('offline page retries after backoff and listener churn cannot bypass it', async t => {
  const storage = accounts(), attempts: number[] = [];
  await storage.admit('owner', [storedPage('retry')]);
  const model = new NotificationsController('owner', async <T>(cmd: InboxCommand) => {
    if (cmd.action === 'notificationCount') return { count: 0 } as T;
    assert.equal(cmd.action, 'notificationReceiptPage');
    attempts.push(Date.now());
    if (attempts.length === 1) throw Error('INBOX_OFFLINE');
    return { ids: [], next: null } as T;
  }, undefined, storage);
  t.after(() => model.close());
  await model.start();
  await settled(() => attempts.length === 1);
  model.changed();
  await delay(150);
  assert.equal(attempts.length, 1);
  assert.equal((await storage.read()).queue.length, 1);
  await delay(4900);
  await settled(() => attempts.length === 2);
  assert.ok(attempts[1]! - attempts[0]! >= 4900);
  assert.deepEqual((await storage.read()).queue, []);
});

test('history renders before a slow tally, retries only the failed tally and preserves unread rows', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 });
  const calls: string[] = [];
  let rejectTally!: (error: Error) => void;
  const tally = new Promise<NotificationCount>((_, reject) => { rejectTally = reject; });
  const items = rows(2);
  const model = new NotificationsController('uid', async <T>(command: InboxCommand) => {
    calls.push(command.action);
    if (command.action === 'notices') return { items } as T;
    return (calls.length === 1 ? await tally : { count: 2 }) as T;
  }, undefined, accounts());
  t.after(() => model.close());
  await model.start();
  t.mock.timers.tick(55);
  await flush();
  assert.deepEqual(calls, ['notificationCount']);
  model.setActive(true);
  t.mock.timers.tick(55);
  await flush();
  assert.deepEqual(model.getSnapshot().items, items);
  assert.equal(model.getSnapshot().error, '');
  rejectTally(new Error('COUNT_FAILED'));
  await flush();
  assert.equal(model.getSnapshot().loadError, '');
  assert.equal(model.getSnapshot().error, 'COUNT_FAILED');
  t.mock.timers.tick(5000);
  await flush();
  assert.deepEqual(calls, ['notificationCount', 'notices', 'notificationCount']);
  assert.equal(model.getCount(), 2);
  assert.equal(model.getSnapshot().error, '');
  assert.deepEqual(model.getSnapshot().items, items);
});

test('a live badge cannot clear failed history and a partial desktop retry cannot end recovery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 });
  const items = rows(1);
  const local = { items: [] as InboxNotice[], partialOffline: true };
  let attempts = 0;
  const model = new NotificationsController('uid', async <T>(command: InboxCommand) => {
    if (command.action === 'notificationCount') return { count: 1, localSessions: {}, cloudSessions: { [key]: { unread: true, pending: [] } } } as T;
    if (++attempts === 1) throw new Error('HISTORY_FAILED');
    return (attempts === 2 ? local : { items }) as T;
  }, receive => {
    receive({ count: 1, localSessions: {}, shards: {} });
    return () => {};
  }, accounts(), async () => local);
  t.after(() => model.close());
  await model.start();
  model.setActive(true);
  t.mock.timers.tick(55);
  await flush();
  model.changed({ count: 1, localSessions: {}, shards: {} });
  assert.equal(model.getSnapshot().error, 'HISTORY_FAILED');
  assert.equal(model.getCount(), 1);
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(model.getSnapshot().offline, true);
  model.changed({ count: 1, localSessions: {}, shards: {} });
  assert.equal(model.getSnapshot().offline, true);
  assert.equal(model.getSnapshot().error, 'HISTORY_FAILED');
  t.mock.timers.tick(5000);
  await flush();
  assert.deepEqual(model.getSnapshot().items, items);
  assert.equal(model.getSnapshot().error, '');
  assert.equal(model.getCount(), 1);
});

test('late cache failure is separate from history and dirty rows persist on recovery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 });
  const store = accounts(), save = store.cache, items = rows(1);
  let failed = false;
  store.cache = async (uid, patch) => {
    if (patch?.upsert.length && !failed) {
      failed = true;
      throw new Error('CACHE_FAILED');
    }
    await save(uid, patch);
  };
  const model = new NotificationsController('uid', async <T>() => ({ items }) as T, receive => {
    receive({ count: 1, shards: {} });
    return () => {};
  }, store);
  t.after(() => model.close());
  await model.start();
  model.setActive(true);
  t.mock.timers.tick(55);
  await flush();
  assert.equal(model.getSnapshot().loaded, true);
  assert.equal(model.getSnapshot().loadError, '');
  assert.equal(model.getSnapshot().error, 'CACHE_FAILED');
  assert.equal(model.getCount(), 1);
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(model.getSnapshot().error, '');
  assert.deepEqual((await store.read()).cache?.rows.map(row => row.item), items);
});

test('a count-only cache is not empty history and a late local preview cannot undo a full page', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 });
  const store = accounts(), items = rows(2);
  await store.seed({ rows: [], paged: false, cloudCount: 1, localCount: 0, countAt: Date.now(), revisions: {} });
  let preview!: () => void, release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  const local = new Promise<void>(resolve => { preview = resolve; });
  const model = new NotificationsController('uid', async <T>(command: InboxCommand) => {
    if (command.action === 'notificationCount') return { count: 1, localSessions: {},
      cloudSessions: { [key]: { unread: true, pending: [] } } } as T;
    await slow;
    return { items } as T;
  }, undefined, store, async () => {
    await local;
    return { items: [rows(3)[0]!], partialOffline: true };
  });
  t.after(() => model.close());
  await model.start();
  model.setActive(true);
  t.mock.timers.tick(55);
  await flush();
  assert.equal(model.getSnapshot().loaded, false);
  assert.equal(model.getSnapshot().error, '');
  assert.equal(model.getCount(), 1);
  release();
  await flush();
  preview();
  await flush();
  assert.deepEqual(model.getSnapshot().items, items);
  assert.equal(model.getSnapshot().loaded, true);
});

test('pagination failure retains the cursor and a successful retry clears its own error', async t => {
  const items = rows(2);
  let pages = 0;
  const model = new NotificationsController('uid', async <T>(command: InboxCommand) => {
    if (command.action !== 'notices') assert.fail(command.action);
    if (!command.after) return { items: [items[0]], next: { key: items[0]!.id, lastActivityAt: 2 } } as T;
    if (++pages === 1) throw new Error('NEXT_PAGE_FAILED');
    return { items: [items[1]] } as T;
  }, receive => {
    receive({ count: 2, shards: {} });
    return () => {};
  }, accounts());
  t.after(() => model.close());
  await model.start();
  model.setActive(true);
  await settled(() => model.getSnapshot().loaded);
  await model.more();
  assert.equal(model.getSnapshot().hasMore, true);
  assert.equal(model.getSnapshot().loadError, 'NEXT_PAGE_FAILED');
  await model.more();
  assert.equal(model.getSnapshot().loadError, '');
  assert.deepEqual(model.getSnapshot().items, items);
  assert.equal(model.getCount(), 2);
});

test('an HTTP tally arriving before a pending read row does not deduct the same receipt twice', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 });
  const [item] = rows(1), store = accounts();
  await store.admit('uid', [{ id: 'seen/' + item!.id, action: 'notificationSeen', noticeId: item!.id }]);
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const model = new NotificationsController('uid', async <T>(command: InboxCommand) => {
    if (command.action === 'notificationCount') return { count: 8 } as T;
    if (command.action === 'notices') return { items: [item] } as T;
    if (command.action === 'notificationSeen') {
      await pending;
      return { seen: [{ id: item!.id, seenAt: 123 }] } as T;
    }
    assert.fail(command.action);
  }, undefined, store);
  t.after(() => { model.close(); release(); });
  await model.start();
  t.mock.timers.tick(55);
  await flush();
  assert.equal(model.getCount(), 8);
  model.setActive(true);
  t.mock.timers.tick(55);
  await flush();
  assert.equal(model.getSnapshot().items[0]?.seenAt, 0);
  assert.equal(model.getCount(), 8);
  release();
  await flush();
  assert.equal(model.getSnapshot().items[0]?.seenAt, 123);
  assert.equal(model.getCount(), 8);
});

test('late partial tally and badge cannot replace a successful cloud cursor', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 });
  const items = rows(2);
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  const model = new NotificationsController('uid', async <T>(command: InboxCommand) => {
    if (command.action === 'notificationCount') {
      await slow;
      return { count: 0, localSessions: {}, partialOffline: true } as T;
    }
    if (command.action !== 'notices') assert.fail(command.action);
    return (command.after ? { items: [items[1]] } :
      { items: [items[0]], next: { key: items[0]!.id, lastActivityAt: 2 } }) as T;
  }, undefined, accounts(), async () => ({ items: [], partialOffline: true }));
  t.after(() => model.close());
  await model.start();
  model.setActive(true);
  t.mock.timers.tick(55);
  await flush();
  release();
  await flush();
  assert.equal(model.getSnapshot().offline, false);
  model.changed({ count: 0, localSessions: {}, shards: {}, partialOffline: true });
  assert.equal(model.getSnapshot().hasMore, true);
  await model.more();
  assert.deepEqual(model.getSnapshot().items, items);
});

test('a replacement first page retires the failed cursor without discarding the new cursor', async t => {
  const items = rows(3);
  let index = 1;
  const model = new NotificationsController('uid', async <T>(command: InboxCommand) => {
    if (command.action !== 'notices') assert.fail(command.action);
    if (command.after) throw new Error('PAGE_FAILED');
    const item = items[index]!;
    return { items: [item], next: { key: item.id, lastActivityAt: item.lastActivityAt } } as T;
  }, receive => {
    receive({ count: 3, shards: {} });
    return () => {};
  }, accounts());
  t.after(() => model.close());
  await model.start();
  model.setActive(true);
  await settled(() => model.getSnapshot().loaded);
  await model.more();
  assert.equal(model.getSnapshot().loadError, 'PAGE_FAILED');
  model.setActive(false);
  index = 0;
  model.setActive(true);
  await settled(() => model.getSnapshot().items[0]?.id === items[0]!.id);
  assert.equal(model.getSnapshot().loadError, '');
  assert.equal(model.getSnapshot().hasMore, true);
});

for (const local of [false, true]) test(`Desktop opening a resolved ${local ? 'local' : 'cloud'} row before the first summary acknowledges older replies only in its session`, async t => {
  const key = local ? 'assistant:host:session' : 'team:team1:channel1';
  const [resolved, reply] = rows(2) as [InboxNotice, InboxNotice];
  resolved.key = reply.key = key;
  Object.assign(resolved, { kind: 'approval', result: 'processed', seenAt: 30 });
  reply.kind = 'reply';
  const storage = accounts();
  const pages: InboxCommand[] = [];
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  const model = new NotificationsController('desktop', async <T>(command: InboxCommand) => {
    if (command.action === 'notificationCount') {
      await slow;
      return { count: Number(reply.seenAt === null), localSessions: {}, cloudSessions:
        reply.seenAt === null ? { [key]: { unread: true, pending: [] } } : {} } as T;
    }
    if (command.action === 'notices') return { items: [resolved], localIds: local ? [resolved.id] : [] } as T;
    if (command.action === 'notice') return { item: resolved, local } as T;
    if (command.action === 'notificationReceiptPage') {
      pages.push(command);
      return { ids: [reply.id], next: null } as T;
    }
    if (command.action === 'notificationSeen') {
      assert.deepEqual(command.ids, [reply.id]);
      reply.seenAt = 101;
      return { seen: [{ id: reply.id, seenAt: 101 }] } as T;
    }
    assert.fail(command.action);
  }, receive => { receive({ count: 1, localSessions: {}, shards: {} }); return () => {}; },
  storage, async () => ({ items: [] }));
  t.after(() => { model.close(); release(); });
  await model.start();
  model.setActive(true);
  await settled(() => model.getSnapshot().loaded);
  assert.equal(model.getSnapshot().sessionSummaryPending, true);
  await model.open(resolved.id);
  release();
  await settled(() => reply.seenAt === 101 && !model.getSnapshot().sessionSummaryPending && model.getCount() === 0);
  assert.deepEqual(pages, [{ action: 'notificationReceiptPage', key, generation: 1,
    through: { key: resolved.id, lastActivityAt: resolved.lastActivityAt } }]);
  assert.equal(model.getCount(), 0);
});

test('Desktop exact source receipt refreshes an unloaded session without waiting for a badge broadcast', async t => {
  const item = rows(1)[0]!;
  let observed = false;
  const others = Object.fromEntries(Array.from({ length: 17 }, (_, i) =>
    ['team:other:room' + i, { unread: true, pending: [] }]));
  const model = new NotificationsController('desktop', async <T>(command: InboxCommand) => {
    if (command.action === 'notificationCount') return { count: observed ? 17 : 18, localSessions: {},
      cloudSessions: observed ? others : { ...others, [key]: { unread: true, pending: [] } } } as T;
    if (command.action === 'notificationObserved') {
      assert.deepEqual(command, { action: 'notificationObserved', key, generation: 1, messageIds: [item.messageId] });
      observed = true;
      return { seen: [{ id: item.id, seenAt: 55 }] } as T;
    }
    assert.fail(command.action);
  }, receive => { receive({ count: 18, localSessions: {}, shards: {} }); return () => {}; },
  accounts(), async () => ({ items: [] }));
  t.after(() => model.close());
  await model.start();
  await settled(() => model.getCount() === 18);
  model.observe(key, 1, [item.messageId!]);
  await settled(() => observed && model.getCount() === 17);
  assert.equal(model.getSnapshot().items.length, 0);
  assert.equal(model.getSnapshot().sessions?.[key], undefined);
});

for (const fallback of [false, true]) test(`an empty session receipt after another device read refreshes stale Desktop dots via ${fallback ? 'online fallback' : 'outbox'}`, async t => {
  const storage = accounts();
  if (fallback) storage.admit = async () => { throw new Error('QUOTA'); };
  const resolved = { ...rows(1)[0]!, kind: 'approval', result: 'processed', seenAt: 21 };
  let stale = true;
  const actions: string[] = [];
  const model = new NotificationsController('desktop', async <T>(command: InboxCommand) => {
    actions.push(command.action);
    if (command.action === 'notificationCount') return { count: Number(stale), localSessions: {},
      cloudSessions: stale ? { [key]: { unread: true, pending: [] } } : {} } as T;
    if (command.action === 'notice') return { item: resolved } as T;
    if (command.action === 'notificationReceiptPage') {
      stale = false;
      return { ids: [], next: null } as T;
    }
    assert.fail(command.action);
  }, receive => { receive({ count: 1, localSessions: {}, shards: {} }); return () => {}; },
  storage, async () => ({ items: [] }));
  t.after(() => model.close());
  await model.start();
  await settled(() => model.getCount() === 1);
  await model.open(resolved.id);
  await settled(() => model.getCount() === 0);
  assert.deepEqual(actions, ['notificationCount', 'notice', 'notificationReceiptPage', 'notificationCount']);
});

test('Desktop restart reconciles a cached session saved after its badge receipt but before the new tally', async t => {
  const storage = accounts(), time = Date.now();
  const approval: InboxNotice = { ...rows(1)[0]!, kind: 'approval', result: 'processed', seenAt: time };
  await storage.seed({ rows: [{ item: approval, verifiedAt: time }], paged: false, countAt: time,
    cloudSessions: { [key]: { unread: true, pending: [] } }, cloudCount: 1, localCount: 0,
    localSessions: {}, revisions: { cloud: 9 } });
  const requests: string[] = [];
  const model = new NotificationsController('desktop', async <T>(command: InboxCommand) => {
    requests.push(command.action);
    return { count: 0, localSessions: {}, cloudSessions: {} } as T;
  }, receive => { receive({ count: 0, localSessions: {}, shards: { cloud: { revision: 9 } } }); return () => {}; },
  storage, async () => ({ items: [] }));
  t.after(() => model.close());
  await model.start();
  await settled(() => model.getCount() === 0);
  assert.deepEqual(requests, ['notificationCount']);
  assert.equal(model.getSnapshot().items[0]?.seenAt, time);
});

for (const related of [false, true]) test(`an unloaded ${related ? 'matching' : 'unrelated'} observation during a slow Desktop count only refreshes affected sessions`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = accounts();
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  let counts = 0, observations = 0;
  const model = new NotificationsController('desktop', async <T>(command: InboxCommand) => {
    if (command.action === 'notificationCount') {
      if (++counts === 1) {
        await slow;
        return { count: 1, localSessions: {}, cloudSessions: { [key]: { unread: true, pending: [] } } } as T;
      }
      return { count: 0, localSessions: {}, cloudSessions: {} } as T;
    }
    if (command.action === 'notificationObserved') {
      observations++;
      return { seen: [{ id: 'a'.repeat(64), seenAt: 200 }] } as T;
    }
    assert.fail(command.action);
  }, receive => { receive({ count: 1, localSessions: {}, shards: {} }); return () => {}; },
  store, async () => ({ items: [] }));
  t.after(() => { model.close(); release(); });
  await model.start();
  t.mock.timers.tick(55);
  await flush();
  assert.equal(counts, 1);
  model.observe(related ? key : 'team:other:room', 1, ['visible']);
  await flush();
  t.mock.timers.tick(55);
  await flush();
  assert.equal(observations, 1);
  release();
  await flush();
  t.mock.timers.tick(100);
  await flush();
  assert.equal(counts, related ? 2 : 1);
  assert.equal(model.getCount(), related ? 0 : 1);
});

for (const mode of ['guest', 'web', 'invitation']) test(`${mode} opens only acknowledge the selected notification`, async t => {
  const item = rows(1)[0]!;
  if (mode === 'guest') item.key = 'assistant:host:local';
  if (mode === 'invitation') Object.assign(item, { kind: 'invite', offerId: 'offer', generation: 0 });
  const writes: InboxCommand[] = [];
  const store = accounts();
  const model = new NotificationsController(mode, async <T>(command: InboxCommand) => {
    if (command.action === 'notice') return { item, local: mode === 'guest' } as T;
    if (command.action === 'notificationCount') return { count: 0, localSessions: {}, cloudSessions: {} } as T;
    writes.push(command);
    return { seen: [{ id: item.id, seenAt: 300 }] } as T;
  }, receive => { receive({ count: 1, shards: {} }); return () => {}; }, store,
  mode === 'web' ? undefined : async () => ({ items: [] }), mode === 'invitation');
  t.after(() => model.close());
  await model.start();
  await model.open(item.id);
  const queue = (await store.read()).queue;
  assert.deepEqual(queue.map(intent => intent.action), ['notificationSeen']);
  await settled(() => model.getSnapshot().items[0]?.seenAt === 300);
  assert.deepEqual(writes, [{ action: 'notificationSeen', ids: [item.id] }]);
});
