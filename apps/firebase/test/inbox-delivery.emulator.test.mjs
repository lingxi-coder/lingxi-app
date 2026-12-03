import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { InboxDelivery } from '../src/inbox-delivery.mjs';
import { InboxStore } from '../src/inbox-store.mjs';
import { digest } from '../src/inbox-model.mjs';
import { prepareNotifications, runNotificationTransaction } from '../src/notifications.mjs';
import { PushStore } from '../src/push.mjs';

const options = { skip: !process.env.FIRESTORE_EMULATOR_HOST, timeout: 30_000 };
const key = 'assistant:host:thread';
const secret = 'b'.repeat(64);
const fid = id => id.replaceAll('-', '').slice(0, 22);
let app, db, pushDb;

before(() => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) return;
  assert.match(process.env.FIRESTORE_EMULATOR_HOST, /^(127\.0\.0\.1|localhost):\d+$/u);
  app = initializeApp({ projectId: 'demo-lingxi-notification-delivery' }, randomUUID());
  db = getFirestore(app);
  pushDb = getFirestore(app, 'push-notifications');
});

after(async () => {
  await Promise.all([db?.terminate(), pushDb?.terminate()]);
  if (app) await deleteApp(app);
});

async function fixture(send) {
  const uid = randomUUID(), account = db.doc('users/' + uid);
  let now = Date.now();
  const clock = () => now;
  const pushStore = new PushStore(pushDb, clock);
  const store = new InboxStore(db, clock);
  const queued = [], sent = [];
  const delivery = new InboxDelivery({
    db, clock, pushStore,
    enqueue: async (payload, id, delay) => queued.push({ payload, id, delay }),
    messaging: { async send(message) { await send?.(message); sent.push(message); } }
  });
  const batch = db.batch();
  batch.create(account.collection('inboxSources').doc('host'), { enabled: true, generation: 1 });
  batch.create(account.collection('inbox').doc(key), {
    ref: { kind: 'assistant', sourceId: 'host', conversationId: 'thread', generation: 1 },
    notificationMode: 'all',
  });
  await batch.commit();
  return {
    uid, account, delivery, sent, queued, pushStore, store, clock, advance: ms => now += ms,
    async install(platform = 'android', extra = {}) {
      const id = randomUUID();
      const input = {
        installationSecret: secret, revision: 1, fcmInstallationId: fid(id),
        platform, appId: 'com.lingxi.code', notificationsEnabled: true,
        appVersion: 'test', osVersion: 'test', deviceModel: 'test', locale: 'en-US', ...extra
      };
      await pushStore.initialize(id, { installationSecret: secret });
      await pushStore.mutate(id, input, uid);
      return { id, input };
    },
    async notice(kind = 'reply', validFor = 60_000) {
      const id = digest(randomUUID());
      const event = {
        id, key, kind, generation: 1, through: 1, lastActivityAt: now,
        retainUntil: new Date(now + 86_400_000), deliverUntil: new Date(now + validFor)
      };
      await runNotificationTransaction(db, async tx => {
        const admit = await prepareNotifications(tx, account, [event], now, 0);
        admit();
      });
      await delivery.onNotice(uid, id);
      return id;
    },
    task(id, deviceId) {
      const task = queued.find(({ payload }) =>
        payload.type === 'notificationDeliver' && payload.id === id && payload.deviceId === deviceId);
      assert.ok(task, 'notification is queued for this installation');
      return task;
    }
  };
}

test('queued delivery uses the refreshed binding and rejects a switch away and back or re-enable', options, async () => {
  const f = await fixture();
  const renewed = await f.install(), switched = await f.install(), disabled = await f.install(), reenabled = await f.install();
  const id = await f.notice();
  const latestFID = fid(randomUUID());
  await f.pushStore.mutate(renewed.id, { ...renewed.input, revision: 2, fcmInstallationId: latestFID }, f.uid);
  await f.pushStore.mutate(switched.id, { ...switched.input, revision: 2 }, 'other-account');
  await f.pushStore.mutate(switched.id, { ...switched.input, revision: 3 }, f.uid);
  await f.pushStore.mutate(disabled.id, { ...disabled.input, revision: 2, notificationsEnabled: false }, f.uid);
  await f.pushStore.mutate(reenabled.id, { ...reenabled.input, revision: 2, notificationsEnabled: false }, f.uid);
  await f.pushStore.mutate(reenabled.id, { ...reenabled.input, revision: 3 }, f.uid);
  f.advance(16_000);
  const { payload } = f.task(id, renewed.id);
  await Promise.all([f.delivery.deliver(payload), f.delivery.deliver(payload)]);
  for (const device of [switched, disabled, reenabled]) await f.delivery.deliver(f.task(id, device.id).payload);
  assert.deepEqual(f.sent.map(m => [m.fid, m.data.recipientUid, m.data.notificationId]), [[latestFID, f.uid, id]]);
  assert.equal((await f.store.execute(f.uid, { action: 'notificationCount' })).count, 1);
});

test('a registration that changes owners after the dispatch claim cannot reach the provider', options, async () => {
  const f = await fixture();
  const device = await f.install(), id = await f.notice();
  const registration = f.pushStore.device(device.id);
  let reads = 0;
  f.delivery.pushStore = { device: () => ({
    async get() {
      if (++reads === 2) await f.pushStore.mutate(device.id, { ...device.input, revision: 2 }, 'other-account');
      return registration.get();
    }
  }) };
  f.advance(16_000);
  await f.delivery.deliver(f.task(id, device.id).payload);
  assert.equal(reads, 2);
  assert.equal(f.sent.length, 0);
});

test('an interrupted final registration read leaves a reclaimable lease and sends once', options, async () => {
  const f = await fixture();
  const device = await f.install(), id = await f.notice('reply', 5 * 60_000);
  const registration = f.pushStore.device(device.id);
  const attempt = f.account.collection('inboxDeliveryKeys').doc(digest(id, device.id));
  let reads = 0, enter, release;
  const entered = new Promise(resolve => { enter = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  f.delivery.pushStore = { device: () => ({
    async get() {
      if (++reads === 2) {
        enter();
        await blocked;
      }
      return registration.get();
    }
  }) };
  const { payload } = f.task(id, device.id);
  const finished = assert.rejects(f.delivery.deliver(payload), /DELIVERY_LEASE_EXPIRED/u);
  try {
    await entered;
    assert.equal((await attempt.get()).data().state, 'claimed');
    f.advance(61_000);
    await f.delivery.deliver(payload);
    assert.equal((await attempt.get()).data().state, 'sent');
  } finally {
    release();
    await finished;
  }
  assert.equal(f.sent.length, 1);
});

test('an expired send fence reports an uncertain outcome without resending', options, async () => {
  const f = await fixture();
  const device = await f.install(), id = await f.notice();
  const attempt = f.account.collection('inboxDeliveryKeys').doc(digest(id, device.id));
  const observed = [];
  f.delivery.observeUnknown = data => observed.push(data);
  f.delivery.pushStore = { device() { assert.fail('An uncertain send must never look up the device again'); } };
  await attempt.create({ state: 'sending', claimId: 'prior', leaseUntil: f.clock() - 1 });
  const { payload } = f.task(id, device.id);
  await f.delivery.deliver(payload);
  await f.delivery.deliver(payload);
  assert.equal((await attempt.get()).data().state, 'unknown');
  assert.deepEqual(observed, [{ attempt: attempt.id }]);
  assert.equal(f.sent.length, 0);
});

test('a definitive invalid result can retry on a FID rotated while the provider call was running', options, async () => {
  let f, device;
  const latestFID = fid(randomUUID());
  f = await fixture(async message => {
    if (message.fid === device.input.fcmInstallationId) {
      await f.pushStore.mutate(device.id, { ...device.input, revision: 2, fcmInstallationId: latestFID }, f.uid);
      throw Object.assign(new Error('definite old FID rejection'), { code: 'messaging/registration-token-not-registered' });
    }
  });
  device = await f.install();
  const id = await f.notice(), { payload } = f.task(id, device.id);
  f.advance(16_000);
  await assert.rejects(f.delivery.deliver(payload), /definite old FID rejection/);
  await f.delivery.deliver(payload);
  await f.delivery.deliver(payload);
  assert.deepEqual(f.sent.map(m => m.fid), [latestFID]);
});

test('foreground presence delays the fallback but only the exact seen receipt prevents delivery', options, async () => {
  const f = await fixture();
  const device = await f.install();
  const presence = f.account.collection('inboxPresence').doc(device.id);
  await presence.set({ key, generation: 1, foreground: true, expiresAt: new Date(f.clock() + 45_000) });
  const seen = await f.notice(), unseen = await f.notice();
  for (const id of [seen, unseen]) {
    const task = f.task(id, device.id);
    assert.equal(task.delay, 0);
    await f.delivery.deliver(task.payload);
    assert.ok(f.queued.some(job => job.payload.id === id && job.delay === 15));
  }
  assert.equal(f.sent.length, 0);
  await f.store.execute(f.uid, { action: 'notificationSeen', ids: [seen] });
  f.advance(15_000);
  assert.equal((await presence.get()).data().foreground, true);
  for (const id of [seen, unseen, unseen]) await f.delivery.deliver(f.task(id, device.id).payload);
  assert.deepEqual(f.sent.map(m => m.data.notificationId), [unseen]);
});

test('optional per-device notification kinds are validated and refreshed before Android or APNs delivery', options, async () => {
  const f = await fixture();
  const android = await f.install(), ios = await f.install('ios'), enabled = await f.install('ios');
  assert.deepEqual((await f.pushStore.device(enabled.id).get()).data().disabledNotificationKinds, []);
  await assert.rejects(f.pushStore.mutate(android.id, {
    ...android.input, revision: 2, disabledNotificationKinds: ['unknown'],
  }, f.uid), { name: 'ZodError' });
  const id = await f.notice('completion');
  for (const device of [android, ios]) {
    const input = { ...device.input, revision: 2, disabledNotificationKinds: ['failure', 'completion'] };
    const first = await f.pushStore.mutate(device.id, input, f.uid);
    assert.deepEqual(await f.pushStore.mutate(device.id, {
      ...input, disabledNotificationKinds: ['completion', 'failure'],
    }, f.uid), first);
    const current = (await f.pushStore.device(device.id).get()).data();
    assert.deepEqual(current.disabledNotificationKinds, ['completion', 'failure']);
  }
  f.advance(16_000);
  for (const device of [android, ios, enabled]) await f.delivery.deliver(f.task(id, device.id).payload);
  assert.deepEqual(f.sent.map(m => [m.fid, m.data.eventKind, m.apns.payload.aps.badge]),
    [[enabled.input.fcmInstallationId, 'completion', 1]]);
  assert.equal((await f.store.execute(f.uid, { action: 'notificationCount' })).count, 1);
});
