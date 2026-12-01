import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createElement } from 'react';
import { groupNotices, NotificationsController, type NotificationStorage } from '../../../packages/inbox/notifications';
import type { InboxCommand, InboxNotice, InboxRequest } from '../../../packages/inbox/contracts';
import { loadTeamsModule } from './support/loadTeamsModule';
import { reactTestRenderer } from './support/workspacePage';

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
  const { NotificationCenter, useNotificationCount } = loadTeamsModule<typeof import('../../../packages/inbox/NotificationCenter')>('../inbox/NotificationCenter');
  const { act, create } = reactTestRenderer();
  let state = { items: [row(2), row(1)], count: 2, busy: false, hasMore: false, offline: false, error: '' };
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
  await update({ items: [{ ...row(3), title: 'New head' }, ...state.items], busy: true });
  assert.equal(details().props.open, true);
  assert.equal(rows().length, 3);
  assert.deepEqual(renderedCounts, [2]);
  await update({ count: 3 });
  assert.deepEqual(renderedCounts, [2, 3]);
  await act(() => details().props.onToggle({ currentTarget: { open: false } }));
  assert.equal(rows().length, 0);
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
  let state = { items: [] as InboxNotice[], count: 0, busy: false, loaded: false, hasMore: false, offline: false, error: '' };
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
  await update({ error: 'INBOX_REQUEST_FAILED' });
  assert.match(body(), /通知を読み込めませんでした/);
  assert.doesNotMatch(body(), /通知はありません/);
  await update({ error: '', loaded: true });
  assert.match(body(), /通知はありません/);
  await update({ items: [notice], count: 1, offline: true });
  await act(() => screen.root.findByProps({ className: 'lx-notification-row' }).props.onClick());
  assert.equal(screen.root.findByType('article').findByType('h2').children.join(''), 'Cached first open');
  assert.match(body(), /保存済みの通知です/);
  await update({ items: [], count: 0 });
  assert.equal(screen.root.findAllByType('article').length, 0, 'revocation removes the saved summary');
});
