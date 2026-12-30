import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { InboxItem, InboxPage, InboxNotice, NotificationCount, NotificationPage } from '../../../packages/inbox/contracts.js';
import { InboxController } from '../../../packages/inbox/controller.js';
import { memoryInbox } from '../../web/test/support/inboxMemory';
import { InboxService, type DesktopInboxSession, type InboxOptions } from '../src/main/inbox/service.js';
import { bindInboxIpc } from '../src/main/inbox/bindIpc.js';
import { DELIVERY_RETENTION_MS, NotificationDeliveryLedger } from '../src/main/inbox/deliveryLedger.js';
import { LocalNotifications, localNotificationID } from '../src/main/inbox/localNotifications.js';
import { NoticeDelivery } from '../src/main/inbox/notificationDelivery.js';
import { LocalInboxStore, loadPendingAssistantActions, localEntry } from '../src/main/inbox/local.js';
import { SummaryPublisher } from '../src/main/inbox/publisher.js';
import type { AccountSessionStore } from '../src/main/account.js';
import { desktopTeamEnvironment } from '../src/main/teams/environment.js';
import { FriendsService } from '../src/main/teams/friends.js';
import { TeamsService } from '../src/main/teams/service.js';

// Windows keeps SQLite files locked until the service closes.
function closeAndRemove(dir: string, service: { close(): void }): void {
  service.close();
  rmSync(dir, { recursive: true, force: true });
}

const key = 'assistant:source:session';
function row(id = 'session', time = 100): DesktopInboxSession {
  return {
    ref: { sessionId: id, projectPath: '/private/path', mode: 'code', projectId: 'project' },
    row: {
      uuid: id,
      title: 'private auto-generated prompt',
      mode: 'code',
      path: '/private/path/' + id + '.jsonl',
      modified_rfc3339: 'unused',
      message_count: 99999,
      activity_json: JSON.stringify({
        sourceId: 'source',
        cursor: 12,
        baselineCursor: 10,
        lastMeaningfulAt: time,
        previewKind: 'reply',
        pendingActionCount: 1,
        failed: false,
        sourceRevision: 2,
      }),
    },
  };
}
test('settled inbox rows use batched SQL and pending reads recheck consent before advancing', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-settled-'));
  const store = new LocalInboxStore(dir);
  const uid = 'owner';
  store.setEnabled(uid, true);
  store.bind(uid, 'source', 1, true);
  store.confirm(uid, 'source', store.consentRevision(uid));
  const db = (store as any).db as import('node:sqlite').DatabaseSync;
  const entries = new Map<string, NonNullable<ReturnType<typeof localEntry>>>();
  const calls: string[] = [];
  let revoke = false;
  let retry = true;
  const publisher = new SummaryPublisher(store, {
    persistent: true, async read() { return 'a'.repeat(43); }, async write() {}, async remove() {},
  }, () => ({ uid, epoch: 1 }), async () => entries, async <T>(_uid: string, _epoch: number, command: object) => {
    const { action, key } = command as { action: string; key: string };
    calls.push(action);
    if (action === 'get') {
      if (revoke) store.setChatConsent(uid, key, false);
      return { item: { readThrough: 10, manualUnreadRevision: 0 } } as T;
    }
    assert.equal(action, 'markRead');
    if (retry) { retry = false; throw new Error('temporary'); }
    return { item: { readThrough: 12 } } as T;
  }, () => {}, () => {}, () => ({}));
  t.after(() => { publisher.close(); closeAndRemove(dir, store); });
  db.exec('BEGIN');
  const confirm = db.prepare('INSERT INTO chat_confirm VALUES(?,?,1,1)');
  for (let i = 0; i < 1_000; i++) {
    const entry = localEntry(row('item' + i))!;
    const { key } = entry.item;
    entries.set(key, entry);
    store.published(uid, key, 1, 2, createHash('sha256').update(JSON.stringify(entry.summary)).digest('hex'));
    confirm.run(uid, key);
  }
  db.exec('COMMIT');
  const prepare = t.mock.method(db, 'prepare');
  await publisher.request();
  const selects = prepare.mock.calls.filter(call => /^\s*SELECT\b/i.test(call.arguments[0]));
  assert.ok(selects.length < 40, `unexpected SELECT count ${selects.length}`);
  assert.deepEqual(calls, []);
  prepare.mock.restore();
  const target = 'assistant:source:item500';
  assert.equal(store.settledPublications('other', 1, [target]).size, 0);
  assert.equal(store.settledPublications(uid, 2, [target]).size, 0);
  const promote = db.prepare('INSERT INTO promoted_read VALUES(?,?,12)');
  promote.run(uid, target);
  await assert.rejects(publisher.request(), /temporary/);
  assert.equal(store.promotedRead(uid, target), 12);
  await publisher.request();
  assert.equal(store.promotedRead(uid, target), 0);
  assert.deepEqual(calls, ['get', 'markRead', 'get', 'markRead']);
  promote.run(uid, target);
  revoke = true;
  await assert.rejects(publisher.request(), /STALE_CONSENT/);
  assert.equal(store.promotedRead(uid, target), 12);
  assert.deepEqual(calls.slice(4), ['get']);
});

test('all-read pages batch private states and resample the publishing account and chat consent per page', t => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-all-read-'));
  const store = new LocalInboxStore(dir);
  t.after(() => closeAndRemove(dir, store));
  const entries = new Map<string, NonNullable<ReturnType<typeof localEntry>>>();
  store.setEnabled('owner', true);
  for (let i = 0; i < 51; i++) {
    const entry = localEntry(row('batch' + String(i).padStart(2, '0')))!;
    entries.set(entry.item.key, entry);
    if (i !== 1) store.attempt('owner', entry.item.key, 1);
    if (i === 2) store.setChatConsent('owner', entry.item.key, false);
  }
  store.freezeBatch('local', 'id', 'snapshot', [...entries.values()].map(entry => entry.item));
  const db = (store as any).db as import('node:sqlite').DatabaseSync;
  const prepare = t.mock.method(db, 'prepare');
  assert.equal(store.applyBatchPage('local', 'id', entries, 'owner').processed, 50);
  assert.equal(prepare.mock.calls.filter(call => /^\s*SELECT\b/i.test(call.arguments[0])).length, 2);
  prepare.mock.restore();
  store.setEnabled('owner', false);
  assert.equal(store.applyBatchPage('local', 'id', entries, 'owner').processed, 51);
  const through = (id: string) => store.promotedRead('owner', 'assistant:source:batch' + id);
  assert.deepEqual(['00', '01', '02', '49', '50'].map(through), [12, 0, 0, 12, 0]);
});

function fixture(
  initial: string | null,
  rows: DesktopInboxSession[],
  dir: string,
  override: Partial<InboxOptions> = {},
) {
  let uid = initial,
    epoch = 0,
    secret: string | null = null;
  const listeners = new Set<() => void>(),
    calls: Record<string, unknown>[] = [];
  const vault: AccountSessionStore = {
    persistent: true,
    async read() {
      return secret;
    },
    async write(v) {
      secret = v;
    },
    async remove() {
      secret = null;
    },
  };
  const options: InboxOptions = {
    userData: dir,
    localSessions: async () => rows,
    sourceCredentials: vault,
    teams: { firestore: async () => ({ db: {}, sdk: {} }) as never },
    account: {
      snapshot: () => ({ user: uid ? { uid } : null }),
      sessionEpoch: () => epoch,
      getIdToken: async () => 'token-' + uid,
      onChanged(fn) {
        listeners.add(fn);
        return () => {
          listeners.delete(fn);
        };
      },
    },
    fetcher: async (_, init) => {
      assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer token-' + uid);
      const c = JSON.parse(String(init?.body));
      calls.push(c);
      if (c.action === 'assistantSource') return Response.json({ enabled: c.enabled, generation: c.enabled ? 1 : 2 });
      if (c.action === 'assistantPublish')
        return Response.json({ sourceRevision: c.sourceRevision, sourceCursor: c.sourceCursor });
      if (c.action === 'list' || c.action === 'notices') return Response.json({ items: [], next: null });
      if (c.action === 'notificationItems') return Response.json({ items: [] });
      if (c.action === 'notificationCount') return Response.json({ count: 0 });
      return Response.json({ ok: true });
    },
    ...override,
  };
  const service = new InboxService(options);
  return {
    service,
    calls,
    setUid(next: string | null) {
      epoch++;
      uid = next;
      for (const fn of listeners) fn();
    },
  };
}

test('desktop Team, Friends and Inbox requests use the active account service origin', async t => {
  const projectId = 'lxi-data-https-stg-261119-e3d7', staging = `https://${projectId}.web.app`;
  const config = JSON.stringify({ projectId, authDomain: projectId + '.firebaseapp.com', appId: '1:1:web:abc', apiKey: 'fixture' });
  for (const origin of ['https://lingxios.net', 'https://lingxi-5e4b2.web.app', 'https://lingxi-5e4b2.firebaseapp.com', 'http://insecure.test', staging + '/wrong']) {
    assert.throws(() => desktopTeamEnvironment(config, origin));
  }
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer token-alice');
    requests.push(String(input));
    return Response.json({ items: [], next: null });
  });
  const account = { snapshot: () => ({ user: { uid: 'alice' } }), getIdToken: async () => 'token-alice', onChanged: () => () => {} };
  for (const environment of [desktopTeamEnvironment(), desktopTeamEnvironment(config, staging)]) {
    const dir = mkdtempSync(join(tmpdir(), 'inbox-team-environment-'));
    const origin = environment.apiOrigin;
    const teams = new TeamsService(account, environment.accountConfig, origin);
    const friends = new FriendsService(account, teams, origin);
    const { service: inbox } = fixture('alice', [], dir, { endpoint: origin + '/v1/inbox', fetcher: undefined });
    try {
      await teams.detail('team1234', 'alice');
      await friends.profile('alice');
      await inbox.request('alice', { action: 'list' });
      assert.deepEqual(requests.splice(0), [origin + '/v1/teams/team1234', origin + '/v1/friends/profile', origin + '/v1/inbox']);
    } finally {
      inbox.close(); friends.close(); teams.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('Desktop Messages receives the exact count while its list is blocked and clears it at account changes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lingxi-message-badge-'));
  let publishBadge: ((count: number | undefined) => void) | undefined;
  let releaseList!: () => void;
  let listCalls = 0;
  const requests: string[] = [];
  const blockedList = new Promise<void>(resolve => { releaseList = resolve; });
  const { service, setUid } = fixture('owner', [row()], dir, {
    watch: (_sdk, _db, _uid, _dirty, badge, _error, messageBadge) => {
      badge(10);
      publishBadge = messageBadge;
      return () => {};
    },
    fetcher: async (_url, init) => {
      const { action } = JSON.parse(String(init?.body));
      requests.push(action);
      if (action === 'list') {
        listCalls++;
        await blockedList;
      }
      return Response.json({ items: [], next: null });
    },
  });
  const inbox = new InboxController({ uid: 'owner', scope: 'messages', request: command => service.request('owner', command),
    storage: memoryInbox().storage,
    watch: (dirty, badge, error, messageBadge) => service.onSignal(signal => {
      if (signal.uid !== 'owner') return;
      if (signal.type === 'messageBadge') messageBadge?.(signal.count);
      if (signal.type === 'badge') badge(signal.count ?? 0);
      if (signal.type === 'dirty') dirty();
      if (signal.type === 'error') error(new Error(signal.error));
    }),
  });
  t.after(() => { releaseList(); inbox.close(); service.close(); rmSync(dir, { recursive: true, force: true }); });
  service.start();
  const started = inbox.start();
  for (let i = 0; !publishBadge || !listCalls; i++) {
    assert.ok(i < 100);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(service.messageBadge('owner'), undefined);
  publishBadge(32);
  assert.equal(inbox.getSnapshot().messageBadge, 32);
  assert.equal(inbox.getSnapshot().busy, true);
  publishBadge(0);
  assert.equal(inbox.getSnapshot().messageBadge, 0);
  assert.equal(listCalls, 1);
  assert.deepEqual(requests, ['list']);
  releaseList();
  await started;
  publishBadge(7);
  await inbox.setFilter('unread', 'friend', false, 'missing');
  assert.equal(inbox.getSnapshot().messageBadge, 7);
  const oldPublishBadge = publishBadge;
  setUid('other');
  oldPublishBadge(32);
  assert.equal(service.messageBadge('other'), undefined);
  assert.equal(inbox.getSnapshot().messageBadge, 0);
});

test('signed-out local reads survive restart, keep manual revision, count only semantic ordinals, preserve pending actions and exact open ref', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-local-'));
  const rows = [row(), { ...row('legacy'), row: { ...row('legacy').row, activity_json: undefined } }];
  const f = fixture(null, rows, dir);
  const first = await f.service.request<InboxPage>(null, { action: 'list' });
  assert.equal(first.items.length, 1);
  assert.equal(first.items[0].unreadCount, 2);
  assert.equal(await f.service.badge(null), 1);
  assert.deepEqual(await f.service.localRef(key), rows[0].ref);
  await f.service.request(null, { action: 'markUnread', key, generation: 1, operationId: 'manual-1' });
  await f.service.request(null, { action: 'markUnread', key, generation: 1, operationId: 'manual-1' });
  const read = { action: 'markRead' as const, key, generation: 1, manualUnreadRevision: 0, through: 12 };
  await f.service.request(null, read);
  await assert.rejects(f.service.request(null, { ...read, through: 13 }), /INVALID_READ_CURSOR/);
  f.service.close();
  const g = fixture(null, rows, dir);
  t.after(() => closeAndRemove(dir, g.service));
  const { item } = await g.service.request<{ item: InboxItem }>(null, { action: 'get', key });
  assert.deepEqual(
    [item.readThrough, item.unreadCount, item.manualUnread, item.manualUnreadRevision, item.pendingActionCount],
    [12, 0, true, 1, 1],
  );
  await g.service.request(null, { action: 'markRead', key, generation: 1, through: 11, manualUnreadRevision: 1 });
  assert.equal((await g.service.request<InboxPage>(null, { action: 'list', filter: 'unread' })).items.length, 0);
  assert.equal((await g.service.request<InboxPage>(null, { action: 'list', filter: 'attention' })).items.length, 1);
  assert.deepEqual([...f.calls, ...g.calls], []);
});

test('local pages preserve equal-time ordering and frozen batch scope after a new event', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-page-'));
  const rows = Array.from({ length: 101 }, (_, i) => row('s' + String(i).padStart(3, '0'), 100));
  const f = fixture(null, rows, dir);
  t.after(() => closeAndRemove(dir, f.service));
  const first = await f.service.request<InboxPage>(null, { action: 'list' });
  const next = await f.service.request<InboxPage>(null, { action: 'list', after: first.next! });
  assert.equal(first.items.length, 50);
  assert.equal(next.items[0].ref.conversationId, 's050');
  const entries = first.items.map((item) => ({
    key: item.key,
    through: item.sourceCursor,
    generation: 1,
    manualUnreadRevision: 0,
  }));
  const activity = JSON.parse(rows[0].row.activity_json!);
  activity.cursor++;
  activity.sourceRevision++;
  rows[0].row.activity_json = JSON.stringify(activity);
  f.service.invalidateLocal();
  await f.service.request(null, { action: 'markAllRead', entries });
  const unread = await f.service.request<InboxPage>(null, { action: 'list', filter: 'unread' });
  assert.equal(unread.items[0].unreadCount, 1);
  assert.equal(await f.service.badge(null), 101);
});

test('account switch fences a previous HTTP response and local cursor scopes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-account-'));
  let finish!: (value: Response) => void, issued!: () => void;
  const started = new Promise<void>((r) => (issued = r));
  const f = fixture('a', [row()], dir, {
    fetcher: async () => {
      issued();
      return new Promise<Response>((r) => (finish = r));
    },
  });
  t.after(() => closeAndRemove(dir, f.service));
  await f.service.request('a', { action: 'markRead', key, generation: 1, through: 12, manualUnreadRevision: 0 });
  const request = f.service.request('a', { action: 'accountPreferences' });
  await started;
  f.setUid('b');
  finish(Response.json({ dmReceipts: true }));
  await assert.rejects(request, /INVALID_SESSION/);
  await assert.rejects(f.service.request('a', { action: 'get', key }), /INVALID_SESSION/);
  assert.equal((await f.service.request<{ item: InboxItem }>('b', { action: 'get', key })).item.readThrough, 10);
});

test('mixed lookups overlap the cloud and catalog, then use the latest local revision', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-overlap-'));
  let finish!: (response: Response) => void;
  const waiting = new Promise<Response>(resolve => { finish = resolve; });
  let started = false, loads = 0;
  const { service } = fixture('owner', [], dir, {
    localSessions: async () => [row('session', ++loads)],
    fetcher: async () => { started = true; return waiting; },
  });
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); });
  const pending = service.request<InboxPage>('owner', { action: 'inboxItems', keys: ['team:a:b', key] });
  await flush();
  assert.equal(started, true);
  assert.equal(loads, 1);
  service.invalidateLocal();
  finish(Response.json({ items: [] }));
  assert.equal((await pending).items[0]?.lastActivityAt, 2);
  assert.equal(loads, 2);
  service.invalidateLocal();
  await service.request('owner', { action: 'inboxItems', keys: ['team:a:b'] });
  assert.equal(loads, 2);
});

test('publication groups interleaved sources in encounter order and removes only the disabled chat', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-multiple-sources-'));
  const rows = ['one', 'two', 'three', 'four'].map((name, i) => {
    const input = row(name);
    input.row.activity_json = JSON.stringify({ ...JSON.parse(input.row.activity_json!), sourceId: i % 2 ? 'b' : 'a' });
    return input;
  });
  const { service, calls } = fixture('owner', rows, dir);
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); });
  await service.setSummarySync('owner', true);
  assert.deepEqual(calls.filter(c => c.action === 'assistantPublish').map(c => [c.sourceId, c.conversationId]),
    [['a', 'one'], ['a', 'three'], ['b', 'two'], ['b', 'four']]);
  await service.setConversationSummarySync('owner', 'assistant:b:two', false);
  assert.deepEqual(calls.filter(c => c.action === 'assistantRemove').map(c => [c.sourceId, c.conversationId]),
    [['b', 'two']]);
  assert.equal(calls.filter(c => c.action === 'assistantPublish').length, 4);
});

test('a catalog batch keeps valid action proofs isolated from other sources, stale revisions and symlinks', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-sidecars-')), root = join(dir, 'inbox-activity');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(root);
  writeFileSync(join(root, 'source-id'), 'source');
  const entries = Array.from({ length: 12 }, (_, i) => {
    const uuid = 'aaaaaaaa-aaaa-4aaa-8aaa-' + String(i).padStart(12, '0');
    const input = row(uuid);
    input.row.activity_json = JSON.stringify({ ...JSON.parse(input.row.activity_json!),
      sourceId: i === 3 ? 'other' : 'source', pendingActionRevision: 7 });
    const session = join(root, uuid), file = join(session, 'actions.json');
    mkdirSync(session);
    const data = JSON.stringify({ revision: i === 5 ? 6 : 7, leases: [{ key: uuid, kind: 'approval' }] });
    if (i === 7) {
      writeFileSync(join(dir, 'outside'), data);
      symlinkSync(join(dir, 'outside'), file);
    } else writeFileSync(file, data);
    return localEntry(input)!;
  });
  await loadPendingAssistantActions(dir, entries);
  for (const [i, entry] of entries.entries()) {
    const id = createHash('sha256').update(entry.ref.sessionId).digest('hex');
    assert.deepEqual(entry.summary.pendingActions, [3, 5, 7].includes(i) ? undefined : [{ id, kind: 'approval' }]);
  }
});

test('explicit source opt-in publishes sanitized metadata and securely derived stable credentials, disable revokes it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-publish-'));
  const r = row();
  r.cloudTitle = 'Owner chosen';
  r.sourceLabel = '/private/host';
  r.remoteHostId = 'a'.repeat(22);
  const f = fixture('owner', [r], dir);
  t.after(() => closeAndRemove(dir, f.service));
  await f.service.request('owner', { action: 'list' });
  assert.deepEqual(
    f.calls.map((c) => c.action),
    ['list'],
  );
  await assert.rejects(f.service.request('owner', { action: 'assistantPublish' } as never), /INVALID_INPUT/);
  await f.service.setSummarySync('owner', true);
  const bind = f.calls.find((c) => c.action === 'assistantSource')!,
    publish = f.calls.find((c) => c.action === 'assistantPublish')!;
  assert.match(String(bind.sourceSecret), /^[\w-]{43}$/u);
  assert.equal(bind.sourceSecret, publish.sourceSecret);
  assert.equal(publish.title, 'Owner chosen');
  assert.equal(publish.sourceLabel, undefined);
  assert.equal(publish.remoteHostId, r.remoteHostId);
  assert.doesNotMatch(JSON.stringify(publish), /private|prompt|jsonl|message_count/);
  await f.service.setSummarySync('owner', false);
  assert.equal(f.calls.at(-1)?.enabled, false);
  assert.equal(f.service.summarySync('owner'), false);
  await assert.rejects(f.service.request('other', { action: 'list' }), /INVALID_SESSION/);
});

test('inbox archive and unarchive persist across restarts and catalog updates', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-archive-'));
  const r = row();
  const f = fixture(null, [r], dir);
  await f.service.request(null, {
    action: 'preferences',
    expectedPreferencesRevision: 0,
    key,
    generation: 1,
    patch: { archived: true, pinOrder: 2 },
  });
  f.service.close();
  const { service } = fixture(null, [r], dir);
  t.after(() => closeAndRemove(dir, service));
  assert.equal((await service.request<InboxPage>(null, { action: 'list' })).items.length, 0);
  const saved = (await service.request<InboxPage>(null, { action: 'list', archived: true })).items[0]!;
  assert.deepEqual([saved.key, saved.archived, saved.preferencesRevision, saved.pinOrder], [key, true, 1, 2]);
  await service.request(null, {
    action: 'preferences', expectedPreferencesRevision: 1, key, generation: 1, patch: { archived: false },
  });
  r.row = row('session', 200).row;
  service.invalidateLocal();
  const updated = (await service.request<InboxPage>(null, { action: 'list' })).items[0]!;
  assert.deepEqual([updated.archived, updated.preferencesRevision, updated.pinOrder, updated.lastActivityAt], [false, 2, 2, 200]);
});

test('first publication syncs personal preferences once and preserves a newer cloud archive on conflict', async t => {
  for (const conflict of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), 'inbox-archive-sync-'));
    const store = new LocalInboxStore(dir);
    const uid = 'owner', scope = JSON.stringify(uid);
    const entry = localEntry(row())!;
    const patch = { archived: !conflict, pinOrder: 3, notificationMode: 'none' as const };
    store.mutate(scope, entry, { action: 'preferences', key, generation: 1, expectedPreferencesRevision: 0, patch });
    store.setEnabled(uid, true);
    const calls: string[] = [];
    const cloud: InboxItem = { ...entry.item, ...patch, archived: true, preferencesRevision: conflict ? 5 : 1,
      stateRevision: conflict ? 7 : 1, pinOrder: conflict ? 8 : 3 };
    const publisher = new SummaryPublisher(store, {
      persistent: true, async read() { return 'a'.repeat(43); }, async write() {}, async remove() {},
    }, () => ({ uid, epoch: 1 }), async () => new Map([[key, entry]]), async <T>(_uid: string, _epoch: number, input: object) => {
      const cmd = input as { action: string; patch?: object; expectedPreferencesRevision?: number };
      calls.push(cmd.action);
      if (cmd.action === 'assistantSource') return { generation: 1, enabled: true } as T;
      if (cmd.action === 'assistantPublish') return {} as T;
      if (cmd.action === 'preferences') {
        assert.equal(cmd.expectedPreferencesRevision, 0);
        assert.deepEqual(cmd.patch, patch);
        if (conflict) throw new Error('PREFERENCE_REVISION_CONFLICT');
      } else assert.equal(cmd.action, 'get');
      return { item: cloud } as T;
    }, () => {}, () => {}, () => ({}));
    t.after(() => { publisher.close(); closeAndRemove(dir, store); });
    await publisher.request();
    await publisher.request();
    assert.deepEqual(calls, ['assistantSource', 'assistantPublish', 'preferences', ...(conflict ? ['get'] : [])]);
    const mirrored = store.row(scope, entry, undefined, 1);
    assert.deepEqual([mirrored.archived, mirrored.preferencesRevision, mirrored.pinOrder, mirrored.notificationMode],
      [true, cloud.preferencesRevision, cloud.pinOrder, 'none']);
  }
});

test('IPC denies a subframe and foreign WebContents before dispatch', async () => {
  let handler: ((event: unknown, command: unknown) => Promise<unknown>) | undefined,
    started = false;
  const mainFrame = { url: 'file:///app/index.html' },
    webContents = { id: 11, mainFrame },
    target = { webContents, isDestroyed: () => false };
  const ipc = { handle: (_: string, fn: typeof handler) => (handler = fn), removeHandler: () => {} };
  const service = {
    start: () => {
      started = true;
    },
    close() {},
    onSignal: () => () => {},
    onNotification: () => () => {},
    badge: () => 3,
  };
  const stop = bindInboxIpc(ipc as never, service as never, () => [target as never], 'file:///app/index.html');
  assert.ok(started);
  for (const e of [
    { sender: webContents, senderFrame: {} },
    { sender: {}, senderFrame: mainFrame },
  ])
    await assert.rejects(handler!(e, { type: 'badge', uid: null }), /INVALID_SENDER/);
  assert.deepEqual(await handler!({ sender: webContents, senderFrame: mainFrame }, { type: 'badge', uid: null }), {
    value: 3,
  });
  stop();
});

test('persistent delivery ledger is account and device scoped and expires after seven days', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-ledger-'));
  let uid: string | null = 'a';
  const clock = 100000;
  const a = new NotificationDeliveryLedger(dir, () => uid);
  a.remember(['event'], clock);
  a.close();
  const b = new NotificationDeliveryLedger(dir, () => uid);
  t.after(() => closeAndRemove(dir, b));
  assert.ok(b.has('event', clock + 1));
  uid = 'b';
  assert.equal(b.has('event', clock + 1), false);
  uid = 'a';
  assert.equal(b.has('event', clock + DELIVERY_RETENTION_MS), false);
});

test('a system notification click waits for a renderer acknowledgement and stays with its account session', t => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-activation-'));
  const { service, setUid } = fixture('owner', [], dir);
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); });
  const click = service.notificationActivation({ id: 'a'.repeat(64), title: 'LingXi', body: 'Conversation update' });
  click();
  click();
  const pending = service.pendingNotificationActivations('owner');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].recipient, 'owner');
  assert.equal(pending[0].activate, true);
  assert.equal(service.pendingNotificationActivations('owner')[0].activationId, pending[0].activationId);
  service.acknowledgeNotificationActivation('owner', pending[0].activationId!);
  assert.deepEqual(service.pendingNotificationActivations('owner'), []);
  click();
  setUid('other');
  click();
  assert.deepEqual(service.pendingNotificationActivations('other'), []);
  setUid('owner');
  click();
  assert.deepEqual(service.pendingNotificationActivations('owner'), []);
});

test('a foreground alert survives renderer reload and records delivery only for its claimed presentation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-presentation-'));
  const session = row('session', Date.now() - 6000);
  const { service, setUid } = fixture(null, [session], dir, {
    isFocused: () => true, notify: () => assert.fail('foreground should use the presentation queue'),
  });
  const ledger = new NotificationDeliveryLedger(dir, () => null);
  t.after(() => { service.close(); ledger.close(); rmSync(dir, { recursive: true, force: true }); });
  const queued = new Promise<void>(resolve => service.onSignal(signal => {
    if (signal.type === 'presentation') resolve();
  }));
  service.start();
  await service.notificationSnapshot(null);
  const activity = JSON.parse(session.row.activity_json!);
  session.row.activity_json = JSON.stringify({
    ...activity, cursor: 13, sourceRevision: 13, lastMeaningfulAt: Date.now(),
  });
  service.invalidateLocal();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([queued, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error('foreground alert did not queue')), 8000);
    })]);
  } finally {
    clearTimeout(timeout);
  }
  const id = localNotificationID(JSON.stringify(null), key, 'result:13');
  assert.equal(ledger.has(id, Date.now()), false);
  assert.equal(await service.pendingNotificationPresentation(null, 1, () => false), null);
  const first = await service.pendingNotificationPresentation(null, 1, () => true);
  assert.equal(first?.id, id);
  assert.ok(first?.presentationId);
  assert.equal(service.acknowledgeNotificationPresentation(null, 2, first.presentationId), false);
  service.release(1);
  const reloaded = await service.pendingNotificationPresentation(null, 1, () => true);
  assert.equal(reloaded?.id, id);
  assert.ok(reloaded?.presentationId && reloaded.presentationId !== first.presentationId);
  assert.equal(service.acknowledgeNotificationPresentation(null, 1, first.presentationId), false);
  assert.equal(ledger.has(id, Date.now()), false);
  assert.equal(service.acknowledgeNotificationPresentation(null, 1, reloaded.presentationId), true);
  assert.equal(ledger.has(id, Date.now()), true);
  assert.equal(await service.pendingNotificationPresentation(null, 1, () => true), null);

  service.notifyInApp({ title: 'Session change', body: 'Account-scoped alert' }, {
    key: 'same-account-new-session', expiresAt: Date.now() + 5000, eligible: () => true,
    acknowledge: () => assert.fail('an old account session cannot record delivery'),
  });
  const stale = await service.pendingNotificationPresentation(null, 1, () => true);
  assert.ok(stale?.presentationId);
  setUid(null);
  assert.equal(service.acknowledgeNotificationPresentation(null, 1, stale.presentationId), false);
});

test('pending cloud notices re-check server eligibility before delivery and respect per-event dedupe', async (t) => {
  const now = Date.now(),
    wait = (ms: number) => new Promise((r) => setTimeout(r, ms)),
    seen = new Set<string>(),
    alerts: string[] = [];
  let canceled = false,
    visible = false;
  const actions: string[] = [];
  const post = async (_uid: string, _epoch: number, command: { action: string; deviceId: string; ids?: string[] }) => {
    actions.push(command.action);
    assert.equal(command.deviceId, 'device-1');
    const items = [
        {
          id: 'pending',
          key,
          generation: 1,
          kind: 'input',
          lastActivityAt: now,
          deliverAfter: now + 380,
          deliverable: !canceled,
        },
        {
          id: 'direct',
          key: 'team:t:c',
          generation: 1,
          kind: 'dm',
          lastActivityAt: now,
          deliverAfter: now,
          deliverable: true,
        },
      ];
    if (command.action === 'notificationItems') return { items: items.filter(row => command.ids?.includes(row.id)) };
    assert.equal(command.action, 'notificationCandidates');
    return { items };
  };
  const notices = new NoticeDelivery(
    post as never,
    {
      has: (k) => seen.has(k),
      remember: (keys) => {
        for (const k of keys) seen.add(k);
      },
    },
    () => true,
    () => visible,
    () => true,
    (n) => { alerts.push(n.key); return true; },
    'device-1',
  );
  t.after(() => notices.reset());
  visible = true;
  notices.changed('a', 1, { count: 2, shards: { '0': { revision: 1 } } });
  await wait(170);
  assert.deepEqual(alerts, []);
  canceled = true;
  visible = false;
  notices.changed('a', 1, { count: 2, shards: { '0': { revision: 2, changes: [{ id: 'direct', state: 'changed' }] } } });
  await wait(350);
  notices.changed('a', 1, { count: 2, shards: { '0': { revision: 2, changes: [{ id: 'direct', state: 'changed' }] } } });
  await wait(150);
  assert.deepEqual(alerts, ['team:t:c']);
  assert.deepEqual(actions, ['notificationCandidates', 'notificationItems', 'notificationItems']);
});

test('an overdue alert and badge churn cannot bypass a failed scan retry deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const calls: string[] = [];
  const delivery = new NoticeDelivery(async (_uid, _epoch, command) => {
    calls.push(command.action);
    if (calls.length <= 2) throw new Error('INBOX_OFFLINE');
    return { items: [] } as never;
  }, { has: () => false, remember: () => {} }, () => true, () => false, () => true, () => true, 'device');
  t.after(() => delivery.reset());
  const change = (revision: number) => delivery.changed('owner', 1, { count: 1,
    shards: { '0': { revision, changes: [{ id: 'pending', state: 'changed' }] } } });
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await flush(); };
  change(1);
  change(2);
  await tick(125);
  change(3);
  await tick(29_999);
  assert.deepEqual(calls, ['notificationCandidates']);
  await tick(1);
  assert.deepEqual(calls, ['notificationCandidates', 'notificationCandidates']);
  delivery.reset();
  change(1);
  await tick(125);
  assert.equal(calls.length, 3);
});

test('a rejected notification batch never delivers unchecked alerts and retries only until expiry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10_000 });
  const checked: string[][] = [], sent: string[] = [];
  const delivery = new NoticeDelivery(async (_uid, _epoch, command) => {
    if (command.action === 'notificationCandidates') return { items: [] } as never;
    checked.push(command.ids);
    assert.equal(command.action, 'notificationItems');
    assert.equal(command.deviceId, 'desktop');
    if (checked.length === 1) throw new Error('INVALID_INPUT');
    if (checked.length === 2) return { items: [{ id: 'unrelated' }] } as never;
    throw new Error('INBOX_OFFLINE');
  }, { has: () => false, remember: () => {} }, () => true, () => false, () => true,
    notice => { sent.push(notice.id!); return true; }, 'desktop');
  t.after(() => delivery.reset());
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await flush(); };
  delivery.changed('owner', 1, { count: 0, shards: {} });
  await tick(125);
  delivery.changed('owner', 1, { count: 2, shards: { a: { revision: 1, changes: [
    { id: 'offline', state: 'changed' }, { id: 'ready', state: 'changed' },
  ] } } });
  await tick(125);
  await tick(29_999);
  const batch = ['offline', 'ready'];
  assert.deepEqual(checked, [batch]);
  await tick(1);
  await tick(30_000);
  await tick(3600_000);
  assert.deepEqual(checked, [batch, batch, batch]);
  assert.deepEqual(sent, []);
});

test('a burst checks at most 50 IDs per request and ignores alerts withdrawn in flight', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10_000 });
  const ids = Array.from({ length: 75 }, (_, i) => i.toString(16).padStart(64, '0'));
  const batches: string[][] = [], sent: string[] = [];
  let resume!: () => void;
  const pending = new Promise<void>(resolve => { resume = resolve; });
  const delivery = new NoticeDelivery(async (_uid, _epoch, command) => {
    if (command.action === 'notificationCandidates') return { items: [] } as never;
    assert.equal(command.action, 'notificationItems');
    assert.equal(command.deviceId, 'desktop');
    batches.push(command.ids);
    if (batches.length === 1) await pending;
    return { items: command.ids.slice().reverse().map((id: string) => ({
      id, key, kind: 'reply', generation: 1, lastActivityAt: 10_000, deliverAfter: 10_000, deliverable: id !== ids[1],
    })) } as never;
  }, { has: () => false, remember: () => {} }, () => true, () => false, () => true,
    notice => { sent.push(notice.id!); return true; }, 'desktop');
  t.after(() => delivery.reset());
  delivery.changed('owner', 1, { count: 0, shards: {} });
  t.mock.timers.tick(125);
  await flush();
  const shard = (part: string[]) => ({ revision: 1, changes: part.map(id => ({ id, state: 'changed' as const })) });
  delivery.changed('owner', 1, { count: ids.length, shards: { a: shard(ids.slice(0, 50)), b: shard(ids.slice(50)) } });
  t.mock.timers.tick(125);
  await flush();
  delivery.changed('owner', 1, { count: ids.length - 1, shards: {
    a: { revision: 2, changes: [{ id: ids[0]!, state: 'seen' }] }, b: shard(ids.slice(50)),
  } });
  resume();
  await flush();
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(batches, [ids.slice(0, 50), ids.slice(50)]);
  assert.deepEqual(sent, ids.slice(2));
});

test('an active but unobserved conversation still delivers after the exact-read grace period', async t => {
  const at = Date.now();
  // Both candidates must enter the same grace window to exercise the batch read.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: at });
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await flush(); };
  const notices = ['shown', 'below-fold'].map(id => ({
    id, key, kind: 'reply', generation: 1, lastActivityAt: at, deliverAfter: at, deliverable: true,
  }));
  const checked: string[] = [], sent: string[] = [];
  const ledger = new Set<string>();
  const delivery = new NoticeDelivery(async (_uid, _epoch, command) => {
    if (command.action === 'notificationCandidates') return { items: notices } as never;
    assert.equal(command.action, 'notificationItems');
    checked.push(...command.ids);
    return { items: notices.map(item => ({ ...item, deliverable: item.id === 'below-fold' })) } as never;
  }, {
    has: id => ledger.has(id),
    remember: ids => { for (const id of ids) ledger.add(id); },
  }, () => true, () => true, () => true, notice => { sent.push(notice.id!); return true; }, 'device-1');
  t.after(() => delivery.reset());
  delivery.changed('owner', 1, { count: 2, shards: { '0': { revision: 1 } } });
  await tick(125);
  await tick(499);
  assert.deepEqual(checked, []);
  assert.deepEqual(sent, []);
  await tick(1);
  assert.deepEqual(checked, ['shown', 'below-fold']);
  assert.deepEqual(sent, ['below-fold']);
});

test('one shared remote subscription is closed on account switch and late signals cannot update the new badge', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-watch-'));
  const callbacks = new Map<string, (count: number) => void>();
  const closed: string[] = [];
  const f = fixture('a', [], dir, {
    watch: (_sdk, _db, uid, _dirty, badge) => {
      callbacks.set(uid, badge);
      return () => {
        closed.push(uid);
      };
    },
  });
  t.after(() => closeAndRemove(dir, f.service));
  const waitFor = async (fn: () => boolean) => {
    for (let i = 0; i < 150; i++) {
      if (fn()) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('watch did not start');
  };
  f.service.start();
  await waitFor(() => callbacks.has('a'));
  callbacks.get('a')!(5);
  assert.equal(await f.service.badge('a'), 5);
  f.setUid('b');
  await waitFor(() => callbacks.has('b'));
  callbacks.get('a')!(999);
  callbacks.get('b')!(3);
  assert.deepEqual(closed, ['a']);
  assert.equal(await f.service.badge('b'), 3);
});

test('activity page resolves only a current host catalog ref and passes the authoritative project and mode', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-activity-'));
  const r = row(),
    page = {
      items: [{ cursor: 11, resultUuids: ['r1'], kind: 'reply', at: 2 }],
      cursor: 12,
      baselineCursor: 10,
      hasMore: false,
    };
  const f = fixture(null, [r], dir, {
    activityPage: async (ref, after) => {
      assert.deepEqual(ref, r.ref);
      assert.equal(after, 10);
      return page;
    },
  });
  t.after(() => closeAndRemove(dir, f.service));
  assert.deepEqual(await f.service.activityPage(key, 10), page);
  await assert.rejects(f.service.activityPage('assistant:other:session', 10), /SOURCE_ACCESS_REQUIRED/);
  await assert.rejects(f.service.activityPage(key, -1), /INVALID_INPUT/);
});

test('pin order and archived views paginate the same composite ordering as cloud', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-order-'));
  const rows = Array.from({ length: 52 }, (_, i) => row('s' + i, i));
  const f = fixture(null, rows, dir);
  t.after(() => closeAndRemove(dir, f.service));
  for (let i = 0; i < 51; i++)
    await f.service.request(null, {
      action: 'preferences',
      expectedPreferencesRevision: 0,
      key: 'assistant:source:s' + i,
      generation: 1,
      patch: { pinOrder: i },
    });
  const page = await f.service.request<InboxPage>(null, { action: 'list' });
  assert.equal(page.items[0].ref.conversationId, 's0');
  const next = await f.service.request<InboxPage>(null, { action: 'list', after: page.next! });
  assert.deepEqual(
    next.items.map((i) => i.ref.conversationId),
    ['s50', 's51'],
  );
  await f.service.request(null, {
    action: 'preferences',
    expectedPreferencesRevision: 1,
    key: 'assistant:source:s0',
    generation: 1,
    patch: { archived: true },
  });
  const archived = await f.service.request<InboxPage>(null, { action: 'list', archived: true });
  assert.deepEqual(
    archived.items.map((i) => i.ref.conversationId),
    ['s0'],
  );
});

test('a signed-in account can open its private Assistant catalog offline, while denial never becomes an offline page', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-partial-'));
  let denied = false;
  const f = fixture('owner', [row()], dir, {
    fetcher: async () => {
      if (denied) return Response.json({ error: 'SOURCE_ACCESS_REQUIRED' }, { status: 403 });
      throw new TypeError('fetch failed');
    },
  });
  t.after(() => closeAndRemove(dir, f.service));
  const page = await f.service.request<InboxPage & { partialOffline: boolean }>('owner', { action: 'list' });
  assert.ok(page.partialOffline);
  assert.equal(page.items[0].key, key);
  denied = true;
  await assert.rejects(f.service.request('owner', { action: 'list' }), /SOURCE_ACCESS_REQUIRED/);
});

test('signed-in local notifications are independently visible while cloud is blocked, offline or denied', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-private-notifications-'));
  const now = Date.now(), store = new LocalNotifications(dir, now);
  const local: InboxNotice = { id: 'a'.repeat(64), key, kind: 'completion', generation: 1,
    lastActivityAt: now, seenAt: null, title: 'Private result', sourceLabel: '' };
  store.record(JSON.stringify('owner'), local, now);
  store.close();
  let denied = false, release!: () => void, started!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const fetched = new Promise<void>(resolve => { started = resolve; });
  const { service } = fixture('owner', [row()], dir, {
    fetcher: async () => {
      started(); await blocked;
      if (denied) return Response.json({ error: 'INVALID_SESSION' }, { status: 403 });
      throw new TypeError('fetch failed');
    },
  });
  t.after(() => closeAndRemove(dir, service));
  const request = service.request<NotificationPage>('owner', { action: 'notices' });
  await fetched;
  assert.deepEqual((await service.localNotificationPage('owner')).items, [local]);
  assert.equal((await service.notificationSnapshot('owner')).localCount, 1);
  assert.deepEqual((await service.request<NotificationPage>('owner', { action: 'notificationItems', ids: [local.id] })).items, [local]);
  release();
  assert.deepEqual(await request, { items: [local], next: null, localIds: [local.id], partialOffline: true });
  assert.deepEqual(await service.request('owner', { action: 'notificationCount' }), { count: 1, localCount: 1, localSessions: { [local.key]: { unread: true, latestUnread: { key: local.id, lastActivityAt: local.lastActivityAt, generation: local.generation }, pending: ['input'] } }, cloudSessions: undefined, partialOffline: true });
  denied = true;
  await assert.rejects(service.request('owner', { action: 'notices' }), /INVALID_SESSION/);
  await assert.rejects(service.request('owner', { action: 'notificationCount' }), /INVALID_SESSION/);
  await assert.rejects(service.request('owner', { action: 'notificationItems', ids: [local.id, 'b'.repeat(64)] }), /INVALID_SESSION/);
  await service.request('owner', { action: 'notificationSeen', ids: [local.id] });
  assert.equal((await service.notificationSnapshot('owner')).count, 0);
  await assert.rejects(service.localNotificationPage('another-user'), /INVALID_SESSION/);
});

test('local badge summaries survive repeated tallies but not receipts, catalog changes, expiry or account switches', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-local-summary-'));
  const now = Date.now(), lifetime = 30 * 86400_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const history = new LocalNotifications(dir, now - lifetime);
  const entries: InboxNotice[] = ['a', 'b'].map((id, index) => ({
    id: id.repeat(64), key, generation: 1, kind: 'reply',
    lastActivityAt: now - lifetime + 100 + index, seenAt: null, title: 'Session', sourceLabel: '',
  }));
  for (const entry of entries) history.record(JSON.stringify('owner'), entry, now);
  history.close();
  const { service, setUid, calls } = fixture('owner', [row()], dir);
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); });
  const first = await service.notificationSnapshot('owner');
  assert.equal(first.localCount, 1);
  const tally = await service.request<NotificationCount>('owner', { action: 'notificationCount' });
  assert.equal(tally.localSessions, first.localSessions);
  const remote = 'c'.repeat(64), [older, newer] = entries;
  const batch = await service.request<NotificationPage>('owner', {
    action: 'notificationItems', ids: [newer!.id, remote, older!.id, newer!.id],
  });
  assert.deepEqual(batch.items, [newer, older]);
  assert.deepEqual(calls.at(-1), { action: 'notificationItems', ids: [remote] });
  await service.request('owner', { action: 'notificationSeen', ids: [newer!.id, older!.id] });
  const seen = await service.notificationSnapshot('owner');
  assert.equal(seen.localCount, 0);
  assert.equal(seen.localSessions[key]?.unread, false);
  service.invalidateLocal();
  assert.notEqual((await service.notificationSnapshot('owner')).localSessions, seen.localSessions);
  setUid('second');
  assert.deepEqual((await service.notificationSnapshot('second')).localSessions, {});
  setUid('owner');
  assert.ok((await service.notificationSnapshot('owner')).localSessions[key]);
  t.mock.timers.tick(101);
  assert.deepEqual((await service.notificationSnapshot('owner')).localSessions, {});
});

test('desktop notification count de-duplicates a local session also present in the cloud tally', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-notification-union-'));
  const now = Date.now(), uid = 'owner';
  const history = new LocalNotifications(dir, now);
  const local: InboxNotice = { id: 'a'.repeat(64), key, generation: 1, kind: 'reply',
    through: 12, lastActivityAt: now, seenAt: null, title: 'Session', sourceLabel: '' };
  history.record(JSON.stringify(uid), local, now);
  history.close();
  const other = 'assistant:other:separate';
  const cloudSessions = {
    [key]: { unread: true, pending: ['approval'] },
    [other]: { unread: true, pending: [] },
  };
  const { service } = fixture(uid, [row('session')], dir, {
    fetcher: async (_, init) => {
      assert.deepEqual(JSON.parse(String(init?.body)), { action: 'notificationCount', includeSessions: 'summaryWithReceipts' });
      return Response.json({ count: 2, sessionSummaries: cloudSessions });
    },
  });
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); });
  const tally = await service.request<import('../../../packages/inbox/contracts.js').NotificationCount>(
    uid, { action: 'notificationCount' });
  assert.equal(tally.count, 2);
  assert.equal(tally.localCount, 1);
  assert.deepEqual(tally.cloudSessions, cloudSessions);
  assert.equal(tally.localSessions?.[key]?.latestUnread?.key, local.id);
});

test('a current Desktop badge requests only summaries and merges an overlapping unread session', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-summary-'));
  const now = Date.now(), uid = 'owner', history = new LocalNotifications(dir, now);
  history.record(JSON.stringify(uid), { id: 'a'.repeat(64), key, generation: 1, kind: 'reply',
    through: 1, lastActivityAt: now, seenAt: null, title: 'Session', sourceLabel: '' }, now);
  history.close();
  const calls: object[] = [];
  const { service } = fixture(uid, [row('session')], dir, { fetcher: async (_, init) => {
    calls.push(JSON.parse(String(init?.body)));
    return Response.json({ count: 1, sessionSummaries: { [key]: { unread: true, pending: ['input'] } } });
  } });
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); });
  const tally = await service.request<import('../../../packages/inbox/contracts.js').NotificationCount>(uid,
    { action: 'notificationCount' });
  assert.deepEqual(calls, [{ action: 'notificationCount', includeSessions: 'summaryWithReceipts' }]);
  assert.equal(tally.count, 1);
  assert.deepEqual(tally.cloudSessions?.[key], { unread: true, pending: ['input'] });
});

test('a rejected summary or receipt request is reported once without scanning other sessions', async t => {
  const page = { action: 'notificationReceiptPage' as const, key, generation: 1,
    through: { lastActivityAt: 20, key: 'b'.repeat(64) }, after: 'd'.repeat(64) };
  for (const [status, code] of [[400, 'INVALID_INPUT'], [400, 'OTHER_ERROR'], [403, 'PERMISSION_DENIED']] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'inbox-count-schema-'));
    const requests: object[] = [];
    const { service } = fixture('owner', [], dir, { fetcher: async (_, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return Response.json({ error: { code } }, { status });
    } });
    t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); });
    await assert.rejects(service.request('owner', { action: 'notificationCount' }), { message: code });
    await assert.rejects(service.request('owner', page), { message: code });
    assert.deepEqual(requests, [{ action: 'notificationCount', includeSessions: 'summaryWithReceipts' }, page]);
  }
});

test('cloud Inbox writes reject unreadable or mismatched confirmations', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-cloud-ack-'));
  const read = { action: 'markRead' as const, key: 'team:source:chat', generation: 1, through: 12, manualUnreadRevision: 0 };
  const responses = [new Response('{'), Response.json({ item: { key: read.key, ref: { generation: 2 } } }),
    Response.json({ results: [] })];
  const { service } = fixture('owner', [], dir, { fetcher: async () => responses.shift()! });
  t.after(() => closeAndRemove(dir, service));
  await assert.rejects(service.request('owner', read), /INBOX_REQUEST_FAILED/);
  await assert.rejects(service.request('owner', read), /INBOX_REQUEST_FAILED/);
  const { action, ...entry } = read;
  await assert.rejects(service.request('owner', { action: 'markAllRead', entries: [entry] }), /INBOX_REQUEST_FAILED/);
});

test('an interrupted successful receipt response is retryable and a malformed response stays invalid', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-body-timeout-'));
  let interrupted = true;
  const { service } = fixture('owner', [], dir, { fetcher: async () => {
    const response = new Response('{');
    if (interrupted) response.json = async () => { throw new TypeError('terminated'); };
    return response;
  } });
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); });
  const page = { action: 'notificationReceiptPage' as const, key, generation: 1,
    through: { lastActivityAt: 20, key: 'b'.repeat(64) } };
  await assert.rejects(service.request('owner', page), /INBOX_OFFLINE/);
  interrupted = false;
  assert.deepEqual(await service.request('owner', page), {});
});

test('SQLite receipt cutoff marks only the selected generation of the same session', t => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-generation-')), now = Date.now(), scope = 'owner';
  const history = new LocalNotifications(dir, now - 100);
  t.after(() => { history.close(); rmSync(dir, { recursive: true, force: true }); });
  const notice = (n: number, generation: number): InboxNotice => ({ id: n.toString(16).padStart(64, '0'),
    key, generation, kind: 'reply', through: n, lastActivityAt: now - 10 + n, seenAt: null, title: 'Session', sourceLabel: '' });
  const old = notice(1, 1), earlier = notice(2, 2), selected = notice(3, 2), newer = notice(4, 2);
  for (const row of [old, earlier, selected, newer]) history.record(scope, row, now);
  assert.deepEqual(history.seen(scope, [selected], now).sort(), [earlier.id, selected.id]);
  assert.deepEqual(history.seen(scope, [selected], now), []);
  assert.equal(history.item(scope, old.id)?.seenAt, null);
  assert.equal(history.item(scope, newer.id)?.seenAt, null);
});

test('SQLite retention rejects an evicted event across restart including same-time ordering', t => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-retention-'));
  const now = Date.now(), scope = JSON.stringify('owner');
  const event = (i: number): InboxNotice => ({ id: i.toString(16).padStart(64, '0'), key, kind: 'reply',
    generation: 1, lastActivityAt: now, seenAt: null, sourceLabel: '', title: '' });
  const first = new LocalNotifications(dir, now);
  for (let i = 0; i <= 1000; i++) assert.equal(first.record(scope, event(i), now), true);
  assert.deepEqual(first.trim(scope), [event(1000).id]);
  first.close();
  const second = new LocalNotifications(dir, now);
  t.after(() => closeAndRemove(dir, second));
  assert.equal(second.record(scope, event(1000), now), false);
  assert.equal(second.record(scope, event(1002), now), false);
  assert.equal(second.page(scope, undefined, 1001, now).length, 1000);
  assert.deepEqual(second.sessions(scope, now), new Map([[key, { key: event(0).id, lastActivityAt: now, generation: 1 }]]));
  assert.deepEqual(second.trim(scope), []);
  assert.equal(second.record(JSON.stringify('another-user'), event(1000), now), true);
});

test('enabling Assistant summary sync retains local notice history and its exact routing', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-private-notice-promotion-'));
  const now = Date.now(), uid = 'owner', scope = JSON.stringify(uid);
  const history = new LocalNotifications(dir, now);
  const prior = [11, 12].map(through => ({
    id: localNotificationID(scope, key, 'result:' + through),
    key, generation: 1, kind: 'reply', through, title: 'Assistant', sourceLabel: '',
    lastActivityAt: now + through - 10, seenAt: through === 11 ? now : null,
  }));
  try {
    for (const notice of prior) assert.ok(history.record(scope, notice, now));
  } finally { history.close(); }
  const { service, calls } = fixture(uid, [row('session', now + 2)], dir);
  t.after(() => closeAndRemove(dir, service));

  assert.equal((await service.notificationSnapshot(uid)).localCount, 1);
  await service.setSummarySync(uid, true);
  assert.deepEqual(calls.find(command => command.action === 'assistantPublish')?.privateNoticeVersions, { through: 12 });
  assert.equal((await service.notificationSnapshot(uid)).localCount, 1);
  const page = await service.localNotificationPage(uid);
  assert.deepEqual(page.items.map(item => [item.id, item.seenAt]), prior.toReversed().map(item => [item.id, item.seenAt]));
  const opened = await service.request<{ item: InboxNotice; local: boolean }>(uid, { action: 'notice', id: prior[1].id });
  assert.equal(opened.local, true);
  assert.deepEqual(opened.item.route?.ref, { kind: 'assistant', sourceId: 'source', conversationId: 'session', generation: 1 });
});

test('Assistant keeps separate pending notices and sends only the retained private action IDs', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-pending-actions-'));
  const uid = 'owner', sessionId = '11111111-1111-4111-8111-111111111111';
  const a = { key: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kind: 'approval' };
  const b = { key: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', kind: 'input' };
  const source = row(sessionId, 0);
  const root = join(dir, 'inbox-activity'), session = join(root, sessionId);
  mkdirSync(session, { recursive: true });
  writeFileSync(join(root, 'source-id'), 'source');
  const { service, calls } = fixture(uid, [source], dir, { configHome: dir });
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); });
  const at = Date.now();
  const publish = (revision: number, actions: typeof a[]) => {
    writeFileSync(join(session, 'actions.json'), JSON.stringify({ revision, at: at + revision, leases: actions }));
    source.row.activity_json = JSON.stringify({
      sourceId: 'source', cursor: 12, baselineCursor: 12, lastMeaningfulAt: 0, previewKind: null,
      pendingActionCount: actions.length, pendingActionAt: at + revision, pendingActionRevision: revision,
      pendingActionKind: actions.some(action => action.kind === 'approval') ? 'approval' : 'input',
      failed: false, sourceRevision: revision,
    });
    service.invalidateLocal();
  };
  const until = async (condition: (rows: InboxNotice[]) => boolean) => {
    for (let i = 0; i < 80; i++) {
      const { items } = await service.localNotificationPage(uid);
      if (condition(items)) return items;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error('Expected pending-action notifications were not projected');
  };
  service.start();
  publish(1, [a]);
  const [first] = await until(rows => rows.length === 1);
  publish(2, [a, b]);
  const both = await until(rows => rows.length === 2);
  const second = both.find(item => item.kind === 'input')!;
  assert.equal(both.find(item => item.id === first.id)?.seenAt, null);
  assert.ok(second.id !== first.id);
  const snapshot = await service.notificationSnapshot(uid);
  assert.equal(snapshot.localCount, 1);
  assert.deepEqual(snapshot.localSessions[second.key], { unread: true, latestUnread: { key: second.id, lastActivityAt: second.lastActivityAt, generation: second.generation }, pending: ['approval', 'input'] });
  await service.request(uid, { action: 'notificationSeen', ids: [first.id] });
  assert.deepEqual((await service.notificationSnapshot(uid)).localSessions[second.key],
    { unread: true, latestUnread: { key: second.id, lastActivityAt: second.lastActivityAt, generation: second.generation }, pending: ['approval', 'input'] });
  publish(3, [b]);
  const remaining = await until(rows => rows.find(item => item.id === first.id)?.result === 'processed');
  assert.equal(remaining.find(item => item.id === second.id)?.seenAt, null);
  assert.equal((await service.notificationSnapshot(uid)).localCount, 1);
  await service.request(uid, { action: 'notificationSeen', ids: [second.id] });
  assert.deepEqual((await service.notificationSnapshot(uid)).localSessions[second.key],
    { unread: false, pending: ['input'] });
  await service.setSummarySync(uid, true);
  const upload = calls.find(command => command.action === 'assistantPublish');
  const bID = createHash('sha256').update(b.key).digest('hex');
  assert.deepEqual(upload?.pendingActions, [{ id: bID, kind: 'input' }]);
  assert.deepEqual(upload?.privateNoticeVersions, { pendingActionIds: [bID] });
  publish(4, []);
  await until(rows => rows.every(item => item.result === 'processed') && rows.length === 2);
  const resolved = await service.notificationSnapshot(uid);
  assert.equal(resolved.localCount, 0);
  assert.deepEqual(resolved.localSessions[second.key], { unread: false, pending: [] });
});

test('local result notifications fence cutover history, preserve muted records and cancel popups after reading', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await flush(); };
  const dir = mkdtempSync(join(tmpdir(), 'inbox-result-'));
  const r = row('session', Date.now() - 5100),
    received: string[] = [];
  const f = fixture(null, [r], dir, { notify: (n) => { received.push(n.key); } });
  t.after(() => closeAndRemove(dir, f.service));
  f.service.start();
  await tick(220);
  assert.deepEqual(received, []);
  const update = (cursor: number, at: number) => {
    const a = JSON.parse(r.row.activity_json!);
    r.row.activity_json = JSON.stringify({ ...a, cursor, lastMeaningfulAt: at, sourceRevision: cursor });
    f.service.invalidateLocal();
  };
  update(13, Date.now());
  await tick(200);
  await tick(190);
  await f.service.request(null, { action: 'markRead', key, generation: 1, through: 13, manualUnreadRevision: 0 });
  await tick(360);
  assert.deepEqual(received, []);
  await f.service.request(null, {
    action: 'preferences',
    expectedPreferencesRevision: 0,
    key,
    generation: 1,
    patch: { notificationMode: 'none' },
  });
  update(14, Date.now());
  await tick(200);
  await tick(150);
  await tick(4950);
  assert.deepEqual(received, []);
  const { items } = await f.service.request<import('../../../packages/inbox/contracts.js').NotificationPage>(null, { action: 'notices' });
  assert.deepEqual(items.map(item => item.through), [14, 13]);
  assert.equal((await f.service.notificationSnapshot(null)).count, 1);
  await f.service.request(null, { action: 'notificationSeen', ids: [items[0]!.id] });
  assert.equal((await f.service.request<{ count: number }>(null, { action: 'notificationCount' })).count, 0);
  assert.equal(f.service.allowsNotifications('session'), false);
});

test('title prefix paging searches beyond the first activity page in Unicode-normalized order', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-search-'));
  const rows = Array.from({ length: 61 }, (_, i) => {
    const r = row('s' + i, i);
    r.row.title = 'Ａlpha ' + String(i).padStart(2, '0');
    return r;
  });
  const f = fixture(null, rows, dir);
  t.after(() => closeAndRemove(dir, f.service));
  const first = await f.service.request<InboxPage>(null, { action: 'list', searchPrefix: ' ALPHA ' });
  assert.equal(first.items.length, 50);
  assert.equal(first.next?.titleSort, 'alpha 49');
  const next = await f.service.request<InboxPage>(null, { action: 'list', searchPrefix: 'alpha', after: first.next! });
  assert.equal(next.items.length, 11);
  assert.equal(next.items[0].ref.conversationId, 's50');
});

test('first-turn failures with zero results alert immediately, keep zero unread and dedupe across restarts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-failure-'));
  const r = row(),
    notices: { key: string; through?: number }[] = [];
  const activity = {
    sourceId: 'source',
    cursor: 0,
    baselineCursor: 0,
    lastMeaningfulAt: 0,
    previewKind: null,
    pendingActionCount: 0,
    failed: true,
    sourceRevision: 1,
    failureAt: Date.now(),
    failureRevision: 1,
  };
  r.row.activity_json = JSON.stringify(activity);
  const create = () => fixture(null, [r], dir, { notify: (notice) => { notices.push(notice); } });
  const a = create();
  activity.failureAt = Date.now();
  r.row.activity_json = JSON.stringify(activity);
  a.service.start();
  await new Promise((r) => setTimeout(r, 230));
  assert.equal(notices.length, 1);
  assert.equal(notices[0].through, undefined);
  const page = await a.service.request<InboxPage>(null, { action: 'list', filter: 'attention' });
  assert.deepEqual(
    [page.items[0].sourceCursor, page.items[0].unreadCount, page.items[0].lastActivityAt],
    [0, 0, activity.failureAt],
  );
  a.service.close();
  const b = create();
  t.after(() => closeAndRemove(dir, b.service));
  b.service.start();
  await new Promise((r) => setTimeout(r, 230));
  assert.equal(notices.length, 1);
  r.row.activity_json = JSON.stringify({ ...activity, sourceRevision: 3, failureAt: Date.now(), failureRevision: 3 });
  b.service.invalidateLocal();
  await new Promise((r) => setTimeout(r, 420));
  assert.equal(notices.length, 2);
});

test('per-conversation summary exclusion survives restart, forgets only the server row and supports a fenced re-enable', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-consent-'));
  const r = row();
  r.cloudTitle = 'Private';
  const rows = [r, row('other')];
  const f = fixture('owner', rows, dir);
  await f.service.setSummarySync('owner', true);
  await f.service.setConversationSummarySync('owner', key, false);
  const remove = f.calls.find((c) => c.action === 'assistantRemove');
  assert.equal(remove?.conversationConsentRevision, 2);
  assert.equal(remove?.conversationId, 'session');
  assert.deepEqual(await f.service.localRef(key), r.ref);
  assert.equal(
    (await f.service.request<{ item: InboxItem }>('owner', { action: 'get', key })).item.title,
    'private auto-generated prompt',
  );
  await assert.rejects(f.service.setConversationSummarySync('other', key, true), /INVALID_SESSION/);
  await assert.rejects(
    f.service.setConversationSummarySync('owner', 'assistant:remote:session', true),
    /SOURCE_ACCESS_REQUIRED/,
  );
  f.service.close();
  const g = fixture('owner', rows, dir);
  t.after(() => closeAndRemove(dir, g.service));
  assert.equal(await g.service.conversationSummarySync('owner', key), false);
  await g.service.setSummarySync('owner', true);
  assert.ok(!g.calls.some((c) => c.action === 'assistantPublish' && c.conversationId === 'session'));
  await g.service.setConversationSummarySync('owner', key, true);
  assert.equal(
    g.calls.find((c) => c.action === 'assistantPublish' && c.conversationId === 'session')?.conversationConsentRevision,
    3,
  );
});

test('a never-synced excluded conversation does not disclose even its ID when global publication starts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-first-private-'));
  const f = fixture('owner', [row('never-publish'), row('public')], dir);
  t.after(() => closeAndRemove(dir, f.service));
  await f.service.setConversationSummarySync('owner', 'assistant:source:never-publish', false);
  await f.service.setSummarySync('owner', true);
  assert.ok(!f.calls.some((c) => c.conversationId === 'never-publish'));
  assert.ok(f.calls.some((c) => c.conversationId === 'public'));
});

test('an unconfirmed global read cannot advance local rows until the same job is acknowledged', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-unconfirmed-batch-'));
  const id = 'read-job', complete = { jobId: id, state: 'complete', processed: 0 };
  const responses = [new Response('{'), Response.json({ ...complete, jobId: 'another-job' }),
    Response.json({ ...complete, state: 'unknown' }), Response.json(complete)];
  const { service } = fixture('owner', [row()], dir, { fetcher: async () => responses.shift()! });
  t.after(() => closeAndRemove(dir, service));
  const through = async () => (await service.request<{ item: InboxItem }>('owner', { action: 'get', key })).item.readThrough;
  const poll = () => service.request('owner', { action: 'readBatchStatus', jobId: id });
  await assert.rejects(service.request('owner', {
    action: 'markAllReadSnapshot', operationId: id, requestedAt: Date.now(),
  }), /INBOX_REQUEST_FAILED/);
  assert.equal(await through(), 10);
  for (let i = 0; i < 2; i++) {
    await assert.rejects(poll(), /INBOX_REQUEST_FAILED/);
    assert.equal(await through(), 10);
  }
  await poll();
  assert.equal(await through(), 12);
});

test('global job freezes unpaged local rows at admission, never absorbs later rows or a subsequent manual flag on replay', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-global-'));
  const rows = Array.from({ length: 121 }, (_, i) => row('s' + i)),
    id = 'batch-id';
  let issued!: () => void, release!: () => void;
  const waiting = new Promise<void>((r) => (issued = r)),
    hold = new Promise<void>((r) => (release = r));
  const server = async (_: unknown, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body));
    if (req.action === 'markAllReadSnapshot') {
      issued();
      await hold;
    }
    return Response.json({ jobId: id, state: 'complete', processed: 2, changed: 1 });
  };
  const f = fixture('owner', rows, dir, { fetcher: server });
  const start = f.service.request<{ processed: number; changed: number }>('owner', {
    action: 'markAllReadSnapshot',
    requestedAt: Date.now(),
    operationId: id,
    filter: 'unread',
  });
  await waiting;
  const changed = rows[75];
  const a = JSON.parse(changed.row.activity_json!);
  changed.row.activity_json = JSON.stringify({ ...a, cursor: 14, sourceRevision: 3 });
  rows.push(row('new'));
  f.service.invalidateLocal();
  await f.service.request('owner', {
    action: 'markUnread',
    key: 'assistant:source:s75',
    generation: 1,
    operationId: 'manual-new',
    expectedManualUnreadRevision: 0,
  });
  release();
  assert.deepEqual(await start, { jobId: id, state: 'complete', processed: 123, changed: 122 });
  const get = async (s: typeof f.service, k: string) =>
    (await s.request<{ item: InboxItem }>('owner', { action: 'get', key: 'assistant:source:' + k })).item;
  const old = await get(f.service, 's75');
  assert.deepEqual([old.readThrough, old.unreadCount, old.manualUnread], [12, 2, true]);
  assert.equal((await get(f.service, 'new')).readThrough, 10);
  assert.equal((await get(f.service, 's120')).readThrough, 12);
  f.service.close();
  const g = fixture('owner', rows, dir, { fetcher: server });
  t.after(() => closeAndRemove(dir, g.service));
  const status = await g.service.request<{ processed: number }>('owner', { action: 'readBatchStatus', jobId: id });
  assert.equal(status.processed, 123);
  assert.equal((await get(g.service, 'new')).readThrough, 10);
  await assert.rejects(
    g.service.request('owner', {
      action: 'markAllReadSnapshot',
      requestedAt: Date.now(),
      operationId: id,
      category: 'team',
    }),
    /OPERATION_CONFLICT/,
  );
});

test('personal preferences reject stale or blind edits while reads and refreshes preserve the observed revision', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-preferences-cas-'));
  const r = row(),
    f = fixture(null, [r], dir);
  const pref = {
    action: 'preferences' as const,
    key,
    generation: 1,
    patch: { notificationMode: 'none' as const },
    expectedPreferencesRevision: 0,
  };
  const first = await f.service.request<{ item: InboxItem }>(null, pref);
  assert.equal(first.item.preferencesRevision, 1);
  await f.service.request(null, { action: 'markRead', key, generation: 1, through: 12, manualUnreadRevision: 0 });
  f.service.invalidateLocal();
  const after = await f.service.request<{ item: InboxItem }>(null, { action: 'get', key });
  assert.equal(after.item.preferencesRevision, 1);
  assert.equal(after.item.notificationMode, 'none');
  await assert.rejects(f.service.request(null, { ...pref, patch: { pinOrder: 5 } }), /PREFERENCE_REVISION_CONFLICT/);
  await assert.rejects(
    f.service.request(null, { ...pref, expectedPreferencesRevision: undefined }),
    /PREFERENCE_REVISION_CONFLICT/,
  );
  f.service.close();
  const g = fixture(null, [r], dir);
  t.after(() => closeAndRemove(dir, g.service));
  const current = await g.service.request<{ item: InboxItem }>(null, {
    ...pref,
    expectedPreferencesRevision: 1,
    patch: { pinOrder: 0 },
  });
  assert.equal(current.item.preferencesRevision, 2);
  assert.equal(current.item.notificationMode, 'none');
});

test('global local batch refuses an expired initial click and cannot create a missing job through status', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-batch-expiry-'));
  const f = fixture(null, [row()], dir);
  t.after(() => closeAndRemove(dir, f.service));
  await assert.rejects(
    f.service.request(null, {
      action: 'markAllReadSnapshot',
      operationId: 'offline-click',
      requestedAt: Date.now() - 310000,
    }),
    /BATCH_REQUEST_EXPIRED/,
  );
  await assert.rejects(
    f.service.request(null, { action: 'readBatchStatus', jobId: 'offline-click' }),
    /INBOX_JOB_MISSING/,
  );
  const fresh = { action: 'markAllReadSnapshot' as const, operationId: 'fresh-click', requestedAt: Date.now() };
  assert.deepEqual(await f.service.request(null, fresh), {
    jobId: 'fresh-click',
    state: 'complete',
    processed: 1,
    changed: 1,
  });
  const newer = await f.service.request(null, {
    action: 'markUnread',
    key,
    generation: 1,
    operationId: 'later-flag',
    expectedManualUnreadRevision: 0,
  });
  assert.ok(newer);
  await f.service.request(null, { ...fresh, requestedAt: Date.now() - 310000 });
  assert.equal((await f.service.request<{ item: InboxItem }>(null, { action: 'get', key })).item.manualUnread, true);
});

test('exact local preview stays source-scoped, bounded and read-only and fences an in-flight account switch', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-exact-preview-'));
  const r = row();
  let size = 4,
    invalidate = false;
  const f = fixture('owner', [r], dir, {
    activityPreview: async (ref, through) => {
      assert.deepEqual(ref, r.ref);
      assert.equal(through, 11);
      if (invalidate) f.setUid('next');
      return {
        available: true,
        messages: [
          { role: 'assistant', transcript_uuid: 'result', blocks: [{ type: 'text', text: 'x'.repeat(size) }] },
        ],
      };
    },
  });
  t.after(() => closeAndRemove(dir, f.service));
  assert.ok((await f.service.activityPreview(key, 11)).available);
  assert.equal((await f.service.request<{ item: InboxItem }>('owner', { action: 'get', key })).item.readThrough, 10);
  size = 32769;
  assert.deepEqual(await f.service.activityPreview(key, 11), { available: false, messages: [] });
  await assert.rejects(f.service.activityPreview('assistant:remote:session', 11), /SOURCE_ACCESS_REQUIRED/);
  invalidate = true;
  await assert.rejects(f.service.activityPreview(key, 11), /INVALID_SESSION/);
});

test('acknowledging exactly the observed failure suppresses its reminder and never clears failed attention', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-observed-failure-'));
  const r = row(),
    notices: string[] = [];
  const a = {
    sourceId: 'source',
    cursor: 0,
    baselineCursor: 0,
    lastMeaningfulAt: 0,
    previewKind: null,
    pendingActionCount: 0,
    failed: true,
    sourceRevision: 2,
    failureAt: Date.now(),
    failureRevision: 2,
  };
  r.row.activity_json = JSON.stringify(a);
  const f = fixture(null, [r], dir, { notify: (n) => { notices.push(n.key); } });
  const read = { action: 'markRead' as const, key, generation: 1, through: 0, manualUnreadRevision: 0 };
  await f.service.request(null, { ...read, observedFailureRevision: 2 });
  f.service.close();
  const g = fixture(null, [r], dir, { notify: (n) => { notices.push(n.key); } });
  t.after(() => closeAndRemove(dir, g.service));
  g.service.start();
  await new Promise((r) => setTimeout(r, 220));
  const page = await g.service.request<InboxPage>(null, { action: 'list', filter: 'attention' });
  assert.equal(page.items[0].failureRevision, 2);
  assert.deepEqual(notices, []);
  assert.equal(page.items[0].unreadCount, 0);
  r.row.activity_json = JSON.stringify({ ...a, sourceRevision: 4, failureRevision: 4, failureAt: Date.now() });
  g.service.invalidateLocal();
  await g.service.request(null, read);
  await g.service.request(null, { ...read, observedFailureRevision: 2 });
  await new Promise((r) => setTimeout(r, 420));
  assert.deepEqual(notices, [key]);
});

test('a private row promoted during a global read receives the frozen cursor without clearing a newer cloud manual mark', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-promoted-batch-'));
  let start!: () => void, release!: () => void;
  const started = new Promise<void>((r) => (start = r)),
    hold = new Promise<void>((r) => (release = r));
  const calls: Record<string, unknown>[] = [];
  const cloud = { readThrough: 0, manualUnread: true, manualUnreadRevision: 7 };
  const f = fixture('owner', [row()], dir, {
    fetcher: async (_, init) => {
      const c = JSON.parse(String(init?.body));
      calls.push(c);
      if (c.action === 'markAllReadSnapshot') {
        start();
        await hold;
        return Response.json({ jobId: c.operationId, state: 'complete', processed: 0 });
      }
      if (c.action === 'assistantSource') return Response.json({ generation: 1, enabled: true });
      if (c.action === 'get') return Response.json({ item: cloud });
      if (c.action === 'markRead') {
        assert.equal(c.manualUnreadRevision, cloud.manualUnreadRevision);
        assert.equal(c.preserveManualUnread, true);
        cloud.readThrough = c.through;
        return Response.json({ item: cloud });
      }
      return Response.json({ ok: true });
    },
  });
  t.after(() => closeAndRemove(dir, f.service));
  const batch = f.service.request('owner', {
    action: 'markAllReadSnapshot',
    operationId: 'promote-test',
    requestedAt: Date.now(),
  });
  await started;
  await f.service.setSummarySync('owner', true);
  release();
  await batch;
  for (let i = 0; i < 50 && !calls.some((c) => c.action === 'markRead'); i++)
    await new Promise((r) => setTimeout(r, 10));
  const read = calls.find((c) => c.action === 'markRead');
  assert.equal(read?.through, 12);
  assert.equal(read?.manualUnreadRevision, 7);
  assert.equal(read?.preserveManualUnread, true);
  assert.equal(cloud.manualUnread, true);
  assert.ok(read?.operationId);
});

test('Unread and Needs attention include muted archived chats, while All, badges and preferences retain archive behavior', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-archived-filters-'));
  const f = fixture(null, [row(), row('active')], dir);
  t.after(() => closeAndRemove(dir, f.service));
  await f.service.request(null, {
    action: 'preferences',
    key,
    generation: 1,
    expectedPreferencesRevision: 0,
    patch: { archived: true, notificationMode: 'none' },
  });
  const list = async (filter: 'all' | 'unread' | 'attention', archived?: boolean) =>
    (await f.service.request<InboxPage>(null, { action: 'list', filter, archived })).items
      .map((r) => r.ref.conversationId)
      .sort();
  assert.deepEqual(await list('all'), ['active']);
  for (const filter of ['unread', 'attention'] as const) {
    assert.deepEqual(await list(filter), ['active', 'session']);
    assert.deepEqual(await list(filter, false), ['active', 'session']);
    assert.deepEqual(await list(filter, true), ['session']);
  }
  assert.equal(await f.service.badge(null), 1);
  await f.service.request(null, {
    action: 'markAllReadSnapshot',
    operationId: 'archived-unread',
    requestedAt: Date.now(),
    filter: 'unread',
    archived: false,
  });
  assert.deepEqual(await list('unread'), []);
  assert.deepEqual(await list('attention'), ['active', 'session']);
  const { item } = await f.service.request<{ item: InboxItem }>(null, { action: 'get', key });
  assert.equal(item.archived, true);
  assert.equal(item.notificationMode, 'none');
  assert.equal(item.pendingActionCount, 1);
});

test('transient Inbox outage preserves signed-in local conversations', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-outage-'));
  const f = fixture('owner', [row()], dir, { fetcher: async () => new Response(null, { status: 503 }) });
  t.after(() => closeAndRemove(dir, f.service));
  const page = await f.service.request<InboxPage>('owner', { action: 'list' });
  assert.equal(page.partialOffline, true);
  assert.equal(page.items[0].key, key);
  await assert.rejects(f.service.request('other', { action: 'list' }), /INVALID_SESSION/);
});

test('an older Desktop list cannot roll back an acknowledged Assistant read, reminder or preferences', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lingxi-inbox-mirror-order-'));
  const session = row();
  const entry = localEntry(session)!;
  const older: InboxItem = { ...entry.item, manualUnread: true, manualUnreadRevision: 1,
    preferencesRevision: 1, stateRevision: 2, pinOrder: 9 };
  const confirmed: InboxItem = { ...older, readThrough: 12, unreadCount: 0, manualUnread: false,
    manualUnreadRevision: 2, preferencesRevision: 3, stateRevision: 5, pinOrder: null, notificationMode: 'none' };
  let started!: () => void, finish!: () => void, offline = false;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const response = new Promise<void>(resolve => { finish = resolve; });
  const { service } = fixture('owner', [session], dir, { fetcher: async (_, init) => {
    const command = JSON.parse(String(init?.body));
    if (command.action === 'assistantSource') return Response.json({ enabled: true, generation: 1 });
    if (offline) throw new TypeError('offline');
    if (command.action === 'list') {
      started();
      await response;
      return Response.json({ items: [older], next: null });
    }
    if (command.action === 'markRead') return Response.json({ item: confirmed });
    return Response.json({ ok: true });
  } });
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); });
  await service.setSummarySync('owner', true);
  const late = service.request<InboxPage>('owner', { action: 'list' });
  await ready;
  try {
    await service.request('owner', { action: 'markRead', key, generation: 1, through: 12, manualUnreadRevision: 1 });
  } finally { finish(); }
  const state = (row: InboxItem) => [row.readThrough, row.unreadCount, row.manualUnread,
    row.manualUnreadRevision, row.stateRevision, row.notificationMode, row.preferencesRevision, row.pinOrder];
  assert.deepEqual(state((await late).items[0]!), state(confirmed));
  offline = true;
  assert.deepEqual(state((await service.request<{ item: InboxItem }>('owner', { action: 'get', key })).item), state(confirmed));
  assert.deepEqual(state((await service.request<InboxPage>('owner', { action: 'list' })).items[0]!), state(confirmed));
});

test('Desktop Assistant mirrors merge personal versions independently and isolate source generations', t => {
  const dir = mkdtempSync(join(tmpdir(), 'lingxi-inbox-mirror-generation-'));
  const store = new LocalInboxStore(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const entry = localEntry(row())!;
  const initial: InboxItem = { ...entry.item, ref: { ...entry.item.ref, generation: 2 }, readThrough: 12, unreadCount: 0,
    manualUnread: true, manualUnreadRevision: 2, preferencesRevision: 4, notificationMode: 'none' };
  store.rememberMirror('owner', initial);
  const id = entry.ref.sessionId;
  assert.equal(store.allowsNotifications('owner', id, initial.key), false);
  assert.equal(store.allowsNotifications('owner', id), false, 'before local discovery');
  assert.equal(store.allowsNotifications('owner', id, 'assistant:stale:' + id), false);
  assert.equal(store.allowsNotifications('other', id, initial.key), true);
  assert.equal(store.allowsNotifications('owner', id + '-other'), true);
  const merged = store.rememberMirror('owner', { ...initial, readThrough: 11, manualUnread: false,
    manualUnreadRevision: 3, preferencesRevision: 1, notificationMode: 'all' })!;
  assert.deepEqual([merged.readThrough, merged.manualUnread, merged.manualUnreadRevision,
    merged.notificationMode, merged.preferencesRevision], [12, false, 3, 'none', 4]);
  assert.equal(store.rememberMirror('owner', { ...entry.item, readThrough: 12 }), undefined);
  const newGeneration = store.row('owner', entry, undefined, 3);
  assert.deepEqual([newGeneration.ref.generation, newGeneration.readThrough, newGeneration.preferencesRevision], [3, 10, 0]);
});

test('Inbox refreshes a rejected token once while preserving permission denial', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-token-refresh-'));
  const refreshes: boolean[] = [];
  let calls = 0, status = 401;
  const f = fixture('owner', [row()], dir, {
    account: { snapshot: () => ({ user: { uid: 'owner' } }), getIdToken: async force => {
      refreshes.push(Boolean(force)); return force ? 'fresh' : 'old';
    }, onChanged: () => () => {} },
    fetcher: async (_, init) => {
      calls++;
      if (status === 401 && (init?.headers as Record<string, string>).Authorization === 'Bearer fresh')
        return Response.json({ items: [], next: null });
      return Response.json({ error: status === 401 ? 'INVALID_SESSION' : 'SOURCE_ACCESS_REQUIRED' }, { status });
    },
  });
  t.after(() => closeAndRemove(dir, f.service));
  await f.service.request('owner', { action: 'list' });
  assert.deepEqual(refreshes, [false, true]);
  assert.equal(calls, 2);
  status = 403; refreshes.length = 0;
  await assert.rejects(f.service.request('owner', { action: 'list' }), /SOURCE_ACCESS_REQUIRED/);
  assert.deepEqual(refreshes, [false]);
});

test('an HTTP outage leaves the account subscription enabled', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-cloud-watch-recovery-'));
  let available = false, watches = 0;
  const f = fixture('owner', [row()], dir, {
    fetcher: async () => available ? Response.json({ items: [], next: null }) : new Response(null, { status: 503 }),
    watch: () => { watches++; return () => {}; },
  });
  t.after(() => closeAndRemove(dir, f.service));
  f.service.start();
  assert.equal((await f.service.request<InboxPage>('owner', { action: 'list' })).partialOffline, true);
  for (let i = 0; i < 100 && !watches; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(watches, 1);
  available = true;
  assert.equal((await f.service.request<InboxPage>('owner', { action: 'list' })).items[0].key, key);
  assert.equal(watches, 1);
});

test('one mirror page uses one keyed lookup, a single transaction and only writes changed state', t => {
  const dir = mkdtempSync(join(tmpdir(), 'lingxi-inbox-mirror-page-'));
  let store = new LocalInboxStore(dir);
  t.after(() => closeAndRemove(dir, store));
  const items = Array.from({ length: 50 }, (_, n): InboxItem => {
    const item = localEntry(row('session' + n))!.item;
    return { ...item, ref: { ...item.ref, generation: 2 }, readThrough: 12, unreadCount: 0,
      preferencesRevision: 4, notificationMode: 'none', manualUnread: true, manualUnreadRevision: 3 };
  });
  const db = (store as any).db as import('node:sqlite').DatabaseSync;
  const prepare = t.mock.method(db, 'prepare');
  const exec = t.mock.method(db, 'exec');
  assert.equal(store.rememberMirrors('me', items).size, 50);
  assert.equal(prepare.mock.calls.length, 2);
  assert.deepEqual(exec.mock.calls.map(call => call.arguments[0]), ['BEGIN', 'COMMIT']);
  prepare.mock.resetCalls();
  assert.equal(store.rememberMirrors('me', items).size, 50);
  assert.equal(prepare.mock.calls.length, 1);
  assert.match(prepare.mock.calls[0]!.arguments[0], /SELECT key,state FROM personal WHERE uid=\? AND key IN/);
  prepare.mock.restore();
  exec.mock.restore();
  const count = () => db.prepare('SELECT total_changes() AS n').get()!.n;
  const before = count();
  const first = items[0]!, second = items[1]!;
  const page = store.rememberMirrors('me', [
    { ...first, ref: { ...first.ref, generation: 1 } },
    { ...second, readThrough: 10, manualUnread: false, manualUnreadRevision: 4, notificationMode: 'all', preferencesRevision: 1 },
    ...items.slice(2),
  ]);
  assert.equal(count(), Number(before) + 1);
  assert.equal(page.has(first.key), false);
  assert.equal(page.get(second.key)?.readThrough, 12);
  assert.equal(page.get(second.key)?.notificationMode, 'none');
  assert.equal(page.get(second.key)?.manualUnread, false);
  assert.equal(store.personalRows('other').size, 0);
  db.exec("CREATE TRIGGER refuse BEFORE INSERT ON personal WHEN NEW.key = 'assistant:source:session1' BEGIN SELECT RAISE(ABORT,'failed write'); END");
  assert.throws(() => store.rememberMirrors('me', [first, second].map(item => ({ ...item, preferencesRevision: 5 }))), /failed write/);
  store.close();
  store = new LocalInboxStore(dir);
  const saved = store.personalRows('me');
  assert.equal(saved.size, 50);
  assert.equal(saved.get(first.key)?.preferencesRevision, 4);
  assert.equal(saved.get(second.key)?.manualUnread, false);
});

test('list and inboxItems route matched local mirrors through one batch and retain local titles', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-mirror-queries-'));
  const sessions = Array.from({ length: 50 }, (_, n) => row('r' + n, 100 + n));
  const rows = sessions.map(session => ({ ...localEntry(session)!.item, title: 'cloud' }));
  const { service } = fixture('owner', sessions, dir, { fetcher: async (_, init) => {
    const command = JSON.parse(String(init?.body));
    if (command.action === 'assistantSource') return Response.json({ enabled: true, generation: 1 });
    if (command.action === 'assistantPublish') return Response.json({ sourceRevision: command.sourceRevision, sourceCursor: command.sourceCursor });
    if (command.action === 'list' || command.action === 'inboxItems') return Response.json({ items: rows, next: null });
    return Response.json({ ok: true });
  } });
  t.after(() => closeAndRemove(dir, service));
  await service.setSummarySync('owner', true);
  const store = (service as any).store as LocalInboxStore;
  const batched = t.mock.method(store, 'rememberMirrors');
  const single = t.mock.method(store, 'rememberMirror');
  for (let i = 0; i < 2; ++i) {
    const list = await service.request<InboxPage>('owner', { action: 'list' });
    const keyed = await service.request<InboxPage>('owner', { action: 'inboxItems', keys: rows.map(r => r.key) });
    assert.equal(list.items.length, 50);
    assert.equal(keyed.items.length, 50);
    assert.ok([...list.items, ...keyed.items].every(item => item.title !== 'cloud'));
  }
  assert.deepEqual(batched.mock.calls.map(call => call.arguments[1].length), [50, 50, 50, 50]);
  assert.equal(single.mock.calls.length, 0);
});
