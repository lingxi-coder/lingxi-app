import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { groupNotices, NotificationsController, type NotificationStorage } from '../../../packages/inbox/notifications';
import type { InboxCommand, InboxNotice, InboxRequest } from '../../../packages/inbox/contracts';

const key = 'team:team01:channel01';
const scenario = JSON.parse(readFileSync(new URL('../../../packages/inbox/fixtures/notification-vectors.json', import.meta.url), 'utf8'));
const row = (index: number, kind = 'message', source = key): InboxNotice => ({
  id: index.toString(16).padStart(64, '0'), key: source, generation: 1, kind,
  messageId: 'message' + index, title: 'Channel', sourceLabel: 'Team', through: index,
  seenAt: null, lastActivityAt: index, deliverAfter: index, deliverable: true,
});

async function until(predicate: () => boolean) {
  for (let attempts = 0; attempts < 100; attempts++) {
    if (predicate()) return;
    await delay(20);
  }
  assert.fail('notification state did not settle');
}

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
      case 'notice': answer = { item: byId.get(command.id) }; break;
      case 'notificationSeen':
        for (const id of command.ids) { const row = byId.get(id); if (row) row.seenAt ??= 100; }
        answer = { ok: true };
        break;
      case 'notificationObserved':
        for (const row of notifications) {
          if (row.key === command.key && row.generation === command.generation && command.messageIds.includes(row.messageId!))
            row.seenAt ??= 100;
        }
        answer = { ok: true };
        break;
      default: throw new Error('unexpected request');
    }
    return structuredClone(answer) as T;
  };
  type AccountRecord = Parameters<Parameters<NotificationStorage['update']>[1]>[0];
  const records = new Map<string, AccountRecord>();
  const storage: NotificationStorage = {
    async update(account, change) {
      const state = structuredClone(records.get(account) ?? { queue: [] });
      const result = change(state);
      records.set(account, state);
      return result;
    }
  };
  const phone = new NotificationsController('account', request, undefined, storage);
  const desktop = new NotificationsController('account', request, undefined, storage);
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
    await desktop.open(notifications[0]!.id);
    await until(() => desktop.getSnapshot().count === 8);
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
    await until(() => desktop.getSnapshot().count === 7 && restarted.getSnapshot().count === 7);
    assert.equal(notifications.filter(n => n.seenAt !== null).length, 2);
  } finally {
    for (const controller of [phone, desktop, restarted, other]) controller.close();
  }
});
