import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createElement } from 'react';
import { groupNotices, NotificationsController, type NotificationStorage } from '../../../packages/inbox/notifications';
import type { InboxCommand, InboxNotice, InboxRequest } from '../../../packages/inbox/contracts';
import { loadTeamsModule } from './support/loadTeamsModule';
import { reactTestRenderer, textOf } from './support/workspacePage';

const key = 'team:team01:channel01';
const scenario = JSON.parse(readFileSync(new URL('../../../packages/inbox/fixtures/notification-vectors.json', import.meta.url), 'utf8'));
const row = (index: number, kind = 'message', source = key): InboxNotice => ({
  id: index.toString(16).padStart(64, '0'), key: source, generation: 1, kind,
  messageId: 'message' + index, title: 'Channel', sourceLabel: 'Team', through: index,
  seenAt: null, lastActivityAt: index, deliverAfter: index, deliverable: true,
});

async function until(predicate: () => boolean, describe = () => 'notification state did not settle') {
  for (let attempts = 0; attempts < 100; attempts++) {
    if (predicate()) return;
    await delay(20);
  }
  assert.fail(describe());
}

test('collapsed notification groups skip child rows and keep expansion when a new head arrives', async (context) => {
  const { NotificationCenter } = loadTeamsModule<typeof import('../../../packages/inbox/NotificationCenter')>('../inbox/NotificationCenter');
  const { useNotificationCount } = loadTeamsModule<typeof import('../../../packages/inbox/notification-context')>('../inbox/notification-context');
  const { act, create } = reactTestRenderer();
  let titleReads = 0;
  const oldest = { ...row(1), get title() { titleReads++; return 'Oldest'; } };
  let state = { items: [row(2), oldest], count: 2, busy: false, hasMore: false, offline: false, error: '' };
  const listeners = new Set<() => void>();
  const controller = {
    getSnapshot: () => state,
    getCount: () => state.count,
    setActive() {},
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as NotificationsController;
  const renderedCounts: number[] = [];
  function Badge() {
    renderedCounts.push(useNotificationCount(controller));
    return null;
  }
  const update = (next: Partial<typeof state>) => act(() => {
    state = { ...state, ...next };
    for (const listener of listeners) listener();
  });
  const screen = create(createElement('main', null,
    createElement(NotificationCenter, { controller, locale: 'en', onOpen() {} }),
    createElement(Badge),
  ));
  context.after(() => screen.unmount());
  await act(() => {});
  const details = () => screen.root.findByType('details');
  const rows = () => screen.root.findAllByProps({ className: 'lx-notification-row' });
  assert.equal(details().props.open, false);
  assert.equal(rows().length, 0);
  await act(() => details().props.onToggle({ currentTarget: { open: true } }));
  assert.equal(rows().length, 2);
  const readsAfterExpansion = titleReads;
  assert.ok(readsAfterExpansion > 0);
  await update({ items: [{ ...row(3), title: 'New head' }, ...state.items], busy: true });
  assert.equal(details().props.open, true);
  assert.equal(rows().length, 3);
  assert.deepEqual(renderedCounts, [2]);
  await update({ count: 3 });
  assert.deepEqual(renderedCounts, [2, 3]);
  assert.equal(titleReads, readsAfterExpansion, 'new head and badge updates reuse the unchanged row');
  await act(() => details().props.onToggle({ currentTarget: { open: false } }));
  assert.equal(rows().length, 0);
});

test('a group reports unseen messages beneath a seen head without opening notices on expansion', async context => {
  const { NotificationCenter } = loadTeamsModule<typeof import('../../../packages/inbox/NotificationCenter')>('../inbox/NotificationCenter');
  const { act, create } = reactTestRenderer();
  const head = { ...row(2), seenAt: 3 }, older = row(1);
  let state = { items: [head, older], loaded: true };
  const listeners = new Set<() => void>();
  const opened: string[] = [];
  const controller = {
    getSnapshot: () => state, setActive() {},
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async open(id: string) { opened.push(id); return older; },
  } as unknown as NotificationsController;
  const screen = create(createElement(NotificationCenter, { controller, locale: 'en', onOpen() {} }));
  context.after(() => screen.unmount());
  await act(() => {});
  const summary = () => screen.root.findByType('summary');
  const dots = () => summary().findAllByProps({ className: 'lx-notification-dot' });
  const rows = () => screen.root.findAllByProps({ className: 'lx-notification-row' });
  const toggle = (open: boolean) => act(() => screen.root.findByType('details').props.onToggle({ currentTarget: { open } }));
  assert.equal(rows().length, 0);
  assert.equal(dots().length, 1);
  assert.match(textOf(summary()), /Team/);
  assert.match(textOf(summary()), /2 messages/);
  assert.equal(summary().findByType('time').props.dateTime, new Date(head.lastActivityAt).toISOString());
  await toggle(true);
  assert.equal(rows().length, 2);
  assert.equal(rows()[0].findAllByProps({ className: 'lx-notification-dot' }).length, 0);
  assert.equal(rows()[1].findAllByProps({ className: 'lx-notification-dot' }).length, 1);
  await toggle(false);
  assert.deepEqual(opened, []);
  assert.equal(dots().length, 1);
  await act(() => {
    state = { ...state, items: [head, { ...older, seenAt: 4 }] };
    for (const listener of listeners) listener();
  });
  assert.equal(dots().length, 0);
});

test('resolved actions only show waiting text when another action in the session is pending', async context => {
  const { NotificationCenter } = loadTeamsModule<typeof import('../../../packages/inbox/NotificationCenter')>('../inbox/NotificationCenter');
  const { act, create } = reactTestRenderer();
  const approval = { ...row(2, 'approval', 'assistant:host:one'), result: 'approved', seenAt: 3 };
  const input = { ...row(1, 'input', 'assistant:host:two'), result: 'processed', seenAt: 3 };
  const snapshot = (pending: boolean) => ({
    loaded: true, items: [approval, input],
    sessions: {
      [approval.key]: { unread: false, pending: pending ? ['approval'] : [] },
      [input.key]: { unread: false, pending: pending ? ['input'] : [] },
    },
  });
  let state = snapshot(false);
  const listeners = new Set<() => void>();
  const controller = {
    getSnapshot: () => state, setActive() {},
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as NotificationsController;
  const screen = create(createElement(NotificationCenter, { controller, locale: 'en', onOpen() {} }));
  context.after(() => screen.unmount());
  await act(() => {});
  const rows = () => screen.root.findAllByProps({ className: 'lx-notification-row' }).map(textOf);
  assert.match(rows()[0], /Approved/);
  assert.match(rows()[1], /Resolved/);
  assert.doesNotMatch(textOf(screen.root), /Waiting for/);
  await act(() => {
    state = snapshot(true);
    for (const listener of listeners) listener();
  });
  assert.match(rows()[0], /Waiting for approval/);
  assert.match(rows()[1], /Waiting for a reply/);
});

test('local sessions show the latest notice and retain a pending action after reading', async context => {
  const { NotificationCenter } = loadTeamsModule<typeof import('../../../packages/inbox/NotificationCenter')>('../inbox/NotificationCenter');
  const { act, create } = reactTestRenderer();
  const first = 'assistant:host:one', second = 'assistant:host:two';
  const latest = row(4, 'reply', first);
  const older = row(1, 'input', first);
  const sameTitle = row(3, 'failure', second);
  const items = [latest, sameTitle, row(2, 'failure', first), older];
  let unread = true;
  let pending = ['input'];
  let state = { items, sessions: {
    [first]: { unread, pending }, [second]: { unread: false, pending: [] },
  } };
  const listeners = new Set<() => void>();
  const controller = {
    getSnapshot: () => state, setActive() {},
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async open(id: string) {
      assert.equal(id, latest.id);
      unread = false;
      publish();
      return latest;
    },
  } as unknown as NotificationsController;
  const publish = () => {
    state = { ...state, sessions: { ...state.sessions, [first]: { unread, pending } } };
    for (const listener of listeners) listener();
  };
  const opened: InboxNotice[] = [];
  const screen = create(createElement(NotificationCenter, { controller, locale: 'en', onOpen: notice => { opened.push(notice); } }));
  context.after(() => screen.unmount());
  await act(() => {});
  const rows = () => screen.root.findAllByProps({ className: 'lx-notification-row' });
  const unreadDots = () => screen.root.findAllByProps({ className: 'lx-notification-dot' });
  const firstSummary = () => rows()[0]!.findByProps({ className: 'lx-notification-text' }).findAllByType('span').at(-1)!.children.join('');
  assert.equal(rows().length, 2);
  assert.equal(firstSummary(), 'Team · Replied to you · Waiting for a reply');
  assert.equal(unreadDots().length, 1);
  await act(async () => { rows()[0]!.props.onClick(); });
  assert.deepEqual(opened, [latest]);
  assert.equal(unreadDots().length, 0);
  assert.equal(firstSummary(), 'Team · Replied to you · Waiting for a reply');
  await act(() => { pending = []; publish(); });
  assert.equal(firstSummary(), 'Team · Replied to you');
});

test('the Desktop badge unions local and cloud unread keys and opens a merged row through its timestamp', async context => {
  const key = 'assistant:host:shared', other = 'assistant:other:separate';
  const local = row(2, 'reply', key), displayed = row(4, 'reply', key);
  const older = row(1, 'approval', key), newer = row(5, 'reply', key), otherNotice = row(3, 'reply', other);
  const position = (item: InboxNotice) => ({ key: item.id, lastActivityAt: item.lastActivityAt });
  const rows = [local, displayed, older, newer, otherNotice];
  const queue: Awaited<ReturnType<NotificationStorage['read']>>['queue'] = [];
  const receipts: string[] = [];
  const storage: NotificationStorage = {
    async read() { return { queue: [] }; },
    async cache() {},
    async admit(_uid, intents) { queue.push(...intents); },
    async claim() { return { items: [...queue] }; },
    async finish(_uid, _owner, consumed = []) {
      for (let i = queue.length - 1; i >= 0; i--) if (consumed.includes(queue[i]!.id)) queue.splice(i, 1);
    },
  };
  const localPage = async () => ({ items: [{ ...local }], localIds: [local.id], next: null });
  const request: InboxRequest = async <T>(command: InboxCommand) => {
    let result: object;
    switch (command.action) {
      case 'notice':
        result = { item: displayed };
        break;
      case 'notices':
        result = { items: [displayed, otherNotice, local, older], localIds: [local.id], next: null };
        break;
      case 'notificationCount':
        result = { count: 2, localCount: Number(local.seenAt === null), localSessions: {
          [key]: { unread: local.seenAt === null, latestUnread: local.seenAt === null ? position(local) : undefined, pending: [] },
        }, cloudSessions: {
          [key]: { unread: [newer, displayed, older].some(item => item.seenAt === null), pending: ['approval'] },
          [other]: { unread: true, pending: [] },
        } };
        break;
      case 'notificationReceiptPage':
        assert.deepEqual(command, { action: 'notificationReceiptPage', key, generation: 1, through: position(displayed) });
        result = { ids: [older.id], next: null };
        break;
      case 'notificationSeen':
        receipts.push(...command.ids);
        result = { seen: rows.filter(item => command.ids.includes(item.id)).map(item => ({ id: item.id, seenAt: (item.seenAt ??= 100) })) };
        break;
      default: throw new Error('unexpected request');
    }
    return structuredClone(result) as T;
  };
  const controller = new NotificationsController('desktop', request, undefined, storage, localPage);
  context.after(() => controller.close());
  await controller.start();
  controller.changed({ count: 5, localCount: 1, localSessions: {
    [key]: { unread: true, latestUnread: position(local), pending: [] },
  }, shards: { local: { revision: 1 }, '0': { revision: 1 } } });
  assert.equal(controller.getCount(), 1);
  controller.setActive(true);
  await until(() => controller.getCount() === 2 && controller.getSnapshot().items.length === 4);
  assert.deepEqual(controller.getSnapshot().sessions?.[key], { unread: true, pending: ['approval'] });
  await controller.open(displayed.id);
  await until(() => receipts.length === 3 && queue.length === 0);
  assert.deepEqual(new Set(receipts), new Set([displayed.id, older.id, local.id]));
  assert.equal(newer.seenAt, null);
  assert.equal(otherNotice.seenAt, null);
  assert.equal(controller.getCount(), 2);
});

test('consecutive ordinary notifications fold across pages and only exact entries update seen state', async () => {
  const notifications: InboxNotice[] = scenario.kindsNewestFirst.map((kind: string, i: number) => row(scenario.initialCount - i, kind));
  const byId = new Map(notifications.map(n => [n.id, n]));
  let online = true;
  const request: InboxRequest = async <T>(command: InboxCommand) => {
    if (!online) throw new Error('INBOX_OFFLINE');
    let answer: object;
    switch (command.action) {
      case 'notificationCount': answer = { count: notifications.filter(n => n.seenAt === null).length }; break;
      case 'notices': answer = command.after ? { items: notifications.slice(5), next: null } :
        { items: notifications.slice(0, 5), next: { key: notifications[4]!.id, lastActivityAt: 5 } }; break;
      case 'notificationItems':
        answer = { items: command.ids.flatMap(id => byId.get(id) ?? []) };
        break;
      case 'notice': answer = { item: byId.get(command.id) }; break;
      case 'notificationSeen':
        answer = { seen: command.ids.flatMap(id => {
          const row = byId.get(id);
          return row ? [{ id, seenAt: (row.seenAt ??= 100) }] : [];
        }) };
        break;
      case 'notificationObserved':
        answer = { seen: notifications.filter(row => row.key === command.key && row.generation === command.generation &&
          command.messageIds.includes(row.messageId!)).map(row => ({ id: row.id, seenAt: (row.seenAt ??= 100) })) };
        break;
      default: throw new Error('unexpected request');
    }
    return structuredClone(answer) as T;
  };
  type AccountRecord = Awaited<ReturnType<NotificationStorage['read']>> & { owner?: string };
  const records = new Map<string, AccountRecord>();
  const accountRecord = (account: string) => {
    let state = records.get(account);
    if (!state) records.set(account, state = { queue: [] });
    return state;
  };
  const storage: NotificationStorage = {
    async read(account) { return structuredClone(accountRecord(account)); },
    async cache(account, patch) {
      const record = accountRecord(account);
      if (!patch) { delete record.cache; return; }
      const rows = new Map(record.cache?.rows.map(row => [row.item.id, row]));
      for (const id of patch.remove) rows.delete(id);
      for (const row of patch.upsert) rows.set(row.item.id, row);
      record.cache = structuredClone({ ...patch.metadata, rows: [...rows.values()] });
    },
    async admit(account, intents) {
      const state = accountRecord(account);
      const queue = new Map([...state.queue, ...structuredClone(intents)].map(intent => [intent.id, intent]));
      state.queue = [...queue.values()];
    },
    async claim(account, owner) {
      const state = accountRecord(account);
      if (state.owner && state.owner !== owner) return { until: Date.now() + 20 };
      if (state.queue.length) state.owner = owner;
      return { items: structuredClone(state.queue.slice(0, 50)) };
    },
    async finish(account, owner, consumed = []) {
      const state = accountRecord(account);
      if (state.owner !== owner) return;
      state.queue = state.queue.filter(intent => !consumed.includes(intent.id));
      state.owner = undefined;
    },
  };
  const phone = new NotificationsController('account', request, undefined, storage);
  let desktopCounts = 0;
  const desktopRequest: InboxRequest = async <T>(command: InboxCommand) => {
    const result = await request<T>(command);
    if (command.action === 'notificationCount') desktopCounts++;
    return result;
  };
  const desktop = new NotificationsController('account', desktopRequest, undefined, storage);
  const restarted = new NotificationsController('account', request, undefined, storage);
  const other = new NotificationsController('different', async () => { throw new Error('INBOX_OFFLINE'); }, undefined, storage);
  try {
    await phone.start();
    phone.setActive(true);
    await until(() => phone.getSnapshot().count === scenario.initialCount && phone.getSnapshot().items.length === 5);
    await phone.more();
    assert.deepEqual(groupNotices(phone.getSnapshot().items).map(group => group.length), scenario.groups);
    assert.deepEqual(groupNotices([row(6), row(5, 'reply'), row(4), row(3, 'message', 'team:team01:other')])
      .map(group => group.length), [1, 1, 1, 1]);
    assert.equal(phone.getSnapshot().count, 9);
    await desktop.start();
    desktop.setActive(true);
    await until(() => desktop.getSnapshot().count === 9);
    const countsBeforeOpen = desktopCounts;
    await desktop.open(notifications[0]!.id);
    await until(() => desktopCounts > countsBeforeOpen && desktop.getSnapshot().count === 8);
    phone.changed();
    await until(() => phone.getSnapshot().count === 8);

    online = false;
    phone.changed();
    await until(() => phone.getSnapshot().offline);
    const exact = notifications.at(-1)!;
    await phone.open(exact.id);
    assert.equal(phone.getSnapshot().count, 7);
    phone.close();

    await other.start();
    assert.equal(other.getSnapshot().count, 0);
    assert.deepEqual(records.get('different')?.queue, []);
    await restarted.start();
    assert.equal(restarted.getSnapshot().count, 7);
    online = true;
    restarted.setActive(true);
    restarted.changed();
    await until(() => byId.get(exact.id)?.seenAt !== null && records.get('account')?.queue.length === 0);
    desktop.changed();
    await until(() => desktop.getCount() === 7 && restarted.getCount() === 7,
      () => `notification counts after replay: desktop ${desktop.getCount()}, restarted ${restarted.getCount()}`);
    assert.equal(notifications.filter(n => n.seenAt !== null).length, 2);
  } finally {
    for (const controller of [phone, desktop, restarted, other]) controller.close();
  }
});

test('the center separates loading, failure and empty, and opens an offline first tap as a saved preview', async (context) => {
  const { NotificationCenter } = loadTeamsModule<typeof import('../../../packages/inbox/NotificationCenter')>('../inbox/NotificationCenter');
  const { act, create } = reactTestRenderer();
  const notice = { ...row(1), title: 'Cached first open' };
  let state = { items: [] as InboxNotice[], count: 0, busy: false, loaded: false, hasMore: false, offline: false, error: '', loadError: '' };
  const listeners = new Set<() => void>();
  const controller = {
    getSnapshot: () => state, getCount: () => state.count, setActive() {},
    subscribe(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener); },
    open: async () => ({ ...notice, cached: true }),
  } as unknown as NotificationsController;
  const screen = create(createElement(NotificationCenter, { controller, locale: 'ja', showCachedPreview: true,
    onOpen() { assert.fail('navigation requires live source authorization'); } }));
  context.after(() => screen.unmount());
  const body = () => JSON.stringify(screen.toJSON());
  const update = (diff: Partial<typeof state>) => act(() => {
    state = { ...state, ...diff };
    for (const listener of listeners) listener();
  });
  await act(() => {});
  assert.match(body(), /読み込み中/);
  assert.doesNotMatch(body(), /通知はありません/);
  await update({ loadError: 'INBOX_REQUEST_FAILED' });
  assert.match(body(), /通知を読み込めませんでした/);
  assert.doesNotMatch(body(), /通知はありません/);
  await update({ loadError: '', loaded: true, error: 'CACHE_FAILED' });
  assert.doesNotMatch(body(), /通知を読み込めませんでした/);
  assert.match(body(), /通知はありません/);
  await update({ hasMore: true });
  assert.doesNotMatch(body(), /通知はありません/, 'more history is available even though the visible page is empty');
  assert.equal(screen.root.findAllByProps({ className: 'lx-notification-more' }).length, 1);
  await update({ items: [{ ...notice, lastActivityAt: 0 }], count: 1, hasMore: false, offline: true });
  assert.equal(screen.root.findAllByType('time').length, 0, 'a missing timestamp must not render as a date in 1970');
  await act(() => screen.root.findByProps({ className: 'lx-notification-row' }).props.onClick());
  assert.equal(screen.root.findByType('article').findByType('h2').children.join(''), 'Cached first open');
  assert.match(body(), /保存済みの通知です/);
  await update({ items: [], count: 0 });
  assert.equal(screen.root.findAllByType('article').length, 0, 'revocation removes the saved summary');
});

test('the real center keeps cached unread history through a failed refresh and clears the alert on recovery', async t => {
  const { NotificationCenter } = loadTeamsModule<typeof import('../../../packages/inbox/NotificationCenter')>('../inbox/NotificationCenter');
  const { act, create } = reactTestRenderer();
  const cached = { ...row(1), title: 'Saved history' };
  const fresh = { ...row(2), title: 'Recovered history' };
  const storage: NotificationStorage = {
    async read() {
      return { queue: [], cache: { rows: [{ item: cached, verifiedAt: Date.now() }], paged: false,
        cloudCount: 1, localCount: 0, countAt: Date.now(), revisions: {} } };
    },
    async cache() { throw new Error('QUOTA'); },
    async admit() { assert.fail('loading must not admit a receipt'); },
    async claim() { return { items: [] }; },
    async finish() {},
  };
  let recover = false;
  const calls: string[] = [];
  const controller = new NotificationsController('fixture', async <T>(command: InboxCommand) => {
    calls.push(command.action);
    if (command.action === 'notificationCount') return { count: 1 } as T;
    if (!recover) throw new Error('INBOX_REQUEST_FAILED');
    return { items: [fresh] } as T;
  }, receive => {
    receive({ count: 1, shards: {} });
    return () => {};
  }, storage);
  t.after(() => controller.close());
  await controller.start();
  const screen = create(createElement(NotificationCenter, { controller, locale: 'en', onOpen() {} }));
  t.after(() => screen.unmount());
  const body = () => JSON.stringify(screen.toJSON());
  await act(async () => { await until(() => !!controller.getSnapshot().loadError); });
  assert.match(body(), /Could not load notifications/);
  assert.match(body(), /Saved history/);
  assert.equal(controller.getCount(), 1);
  recover = true;
  await act(async () => {
    controller.changed();
    await until(() => controller.getSnapshot().items[0]?.id === fresh.id);
  });
  assert.match(body(), /Recovered history/);
  assert.doesNotMatch(body(), /Could not load notifications|Saved history/);
  assert.equal(controller.getSnapshot().error, 'QUOTA');
  assert.equal(controller.getCount(), 1);
  assert.equal(screen.root.findAllByProps({ className: 'lx-notification-dot' }).length, 1);
  assert.deepEqual(calls, ['notices', 'notificationCount', 'notices']);
});

test('Desktop shows the row unread until the first cloud session summary confirms it is read', async t => {
  const { NotificationCenter } = loadTeamsModule<typeof import('../../../packages/inbox/NotificationCenter')>('../inbox/NotificationCenter');
  const { act, create } = reactTestRenderer();
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  const controller = new NotificationsController('desktop', async <T>(command: InboxCommand) => {
    if (command.action === 'notices') return { items: [row(1)] } as T;
    if (command.action !== 'notificationCount') assert.fail(command.action);
    await slow;
    return { count: 0, localSessions: {}, cloudSessions: {} } as T;
  }, receive => {
    receive({ count: 1, localSessions: {}, shards: {} });
    return () => {};
  }, {
    async read() { return { queue: [] }; }, async cache() {},
    async admit() { assert.fail('unexpected receipt'); }, async claim() { return {}; }, async finish() {},
  }, async () => ({ items: [], partialOffline: true }));
  t.after(() => controller.close());
  await controller.start();
  const screen = create(createElement(NotificationCenter, { controller, locale: 'en', onOpen() {} }));
  t.after(() => screen.unmount());
  const dots = () => screen.root.findAllByProps({ className: 'lx-notification-dot' }).length;
  await act(async () => { await until(() => controller.getSnapshot().loaded); });
  assert.equal(dots(), 1);
  await act(async () => { release(); await slow; });
  assert.equal(dots(), 0);
  assert.equal(controller.getCount(), 0);
});

test('Desktop labels unread activity elsewhere in the session of an already seen resolved approval', async t => {
  const { NotificationCenter } = loadTeamsModule<typeof import('../../../packages/inbox/NotificationCenter')>('../inbox/NotificationCenter');
  const { act, create } = reactTestRenderer();
  const items = [{ ...row(2, 'approval'), result: 'processed', seenAt: 100 }, row(1, 'reply')];
  const state = { items, sessions: { [key]: { unread: true, pending: [] } } };
  const controller = {
    getSnapshot: () => state, setActive() {}, subscribe: () => () => {},
  } as unknown as NotificationsController;
  const screen = create(createElement(NotificationCenter, { controller, locale: 'en', onOpen() {} }));
  t.after(() => screen.unmount());
  await act(() => {});
  const dot = screen.root.findByProps({ className: 'lx-notification-dot' });
  assert.equal(dot.props['aria-label'], 'Other unread notifications in this conversation');
  assert.equal(dot.props.title, dot.props['aria-label']);
  assert.equal(screen.root.findAllByProps({ className: 'lx-notification-row' }).length, 1);
});
