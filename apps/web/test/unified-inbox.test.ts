import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import {
  freezeRead,
  inboxKey,
  matchesInboxCategory,
  type InboxCommand,
  type InboxItem,
  type InboxPage,
  type InboxRequest,
  type InboxSignalSnapshot,
} from '../../../packages/inbox/contracts';
import { InboxController } from '../../../packages/inbox/controller';
import { createInboxRequest } from '../../../packages/inbox/client';
import { shareInboxWatch, watchInbox } from '../../../packages/inbox/firestore';
import type { InboxMetadata, InboxStorage } from '../../../packages/inbox/storage';
import { memoryInbox as memory } from './support/inboxMemory';
import { mergeRanges, VisibleReadFrontier } from '../../../packages/inbox/visibility';
import {
  applyMessageSnapshot,
  emptyProjection,
  type MessageSnapshot,
  type TeamMessage,
} from '../../../packages/teams/messages';
import { unreadCount } from '../../../packages/teams/workspace';
import { saveTeamDraft, teamDraftKey } from '../../../packages/teams/drafts';
import { loadTeamsModule } from './support/loadTeamsModule';
import { noticeTargetFromSearch, sourceRoute } from '../src/inbox/route';

function row(id: number, extra: Partial<InboxItem> = {}): InboxItem {
  const ref = { kind: 'team' as const, sourceId: 'source', conversationId: 'C' + id, generation: 2 };
  return {
    schemaVersion: 1,
    key: inboxKey(ref),
    ref,
    category: 'team',
    title: 'Chat ' + id,
    preview: 'hello',
    lastActivityAt: 10000 - id,
    sourceRevision: 2,
    sourceCursor: 7,
    readThrough: 3,
    unreadCount: 2,
    mentionCount: 0,
    pendingActionCount: 1,
    state: 'idle',
    pinOrder: null,
    archived: false,
    manualUnread: false,
    manualUnreadRevision: 4,
    stateRevision: 2,
    offline: false,
    notificationMode: 'mentions',
    ...extra,
  };
}
function controller(handler: (c: InboxCommand) => unknown, storage = memory().storage) {
  const request: InboxRequest = async <T>(cmd: InboxCommand) => (await handler(cmd)) as T;
  return new InboxController({ uid: 'alice', request, storage });
}

test('key deduplicates a Friends pair, rejects ambiguous segments, and routes by source authority', () => {
  const item = row(1, { category: 'friend', peerUid: 'bob' });
  assert.equal(item.key, 'team:source:C1');
  assert.equal(sourceRoute(item), '/friends?chat=bob');
  assert.equal(sourceRoute({ ...item, category: 'team' }), '/teams?team=source&chat=C1');
  const ref = { ...item.ref, kind: 'assistant' as const };
  assert.equal(sourceRoute({ ...item, ref, key: inboxKey(ref) }), undefined);
  assert.equal(
    sourceRoute({ ...item, ref, key: inboxKey(ref), remoteHostId: 'Host' }),
    '/remote/Host/C1?inbox=assistant%3Asource%3AC1',
  );
  assert.throws(() => inboxKey({ ...ref, sourceId: 'bad:pair' }));
  assert.equal(
    unreadCount({ lastSeq: 100, lastReadSeq: 1, unreadCount: 0 }),
    0,
    'own messages and edits leave count unchanged',
  );
});

function friendRow(id: number): InboxItem {
  const ref = { kind: 'team' as const, sourceId: 'f_pair' + id, conversationId: 'friend_chat', generation: 2 };
  return row(id, { ref, key: inboxKey(ref), category: 'friend', peerUid: 'friend' + id, conversationKind: 'dm' });
}

test('Private chats shows only a friends pair in lists, cached pages and bulk-read scopes', async () => {
  const messages = [friendRow(1)];
  const other = [row(2, { conversationKind: 'dm' }), row(3, { category: 'service' }), row(5, { conversationKind: 'channel' }),
    row(6, { category: 'friend', conversationKind: 'bot_dm' }), row(7, { conversationKind: 'group' })];
  const agent = row(4, { category: 'assistant' });
  const { records, storage } = memory();
  const scopes: (string | undefined)[] = [];
  const request: InboxRequest = async <T>(command: InboxCommand): Promise<T> => {
    if (command.action === 'list') {
      return { items: [...messages, ...other, agent].filter(item => matchesInboxCategory(item, command.category)) } as T;
    }
    if (command.action === 'markAllReadSnapshot') {
      scopes.push(command.category);
      return { jobId: command.operationId, state: 'complete' } as T;
    }
    throw new Error('Unexpected inbox command');
  };
  for (const scope of ['messages', 'assistant'] as const) {
    const model = new InboxController({ uid: 'alice', scope, storage, request });
    try {
      await model.start();
      const expected = scope === 'messages' ? messages : [agent];
      assert.deepEqual(model.getSnapshot().items, expected);
      assert.deepEqual(records.get('alice')?.scopedCache?.[scope]?.page.items, expected);
      await model.markAllReadSnapshot();
    } finally {
      model.close();
    }
  }
  assert.deepEqual(scopes, ['messages', 'assistant']);
});

test('confirmed exposure only advances contiguous content; flush uses the original manual generation', () => {
  let now = 0;
  const sent: number[][] = [];
  const f = new VisibleReadFrontier(
    2,
    3,
    (...args) => sent.push(args),
    () => now,
  );
  f.confirm([5]);
  now = 301;
  assert.deepEqual(sent, []);
  f.leave();
  assert.deepEqual(sent, []);
  f.confirm([3, 4]);
  assert.deepEqual(sent, [[5, 3]]);
  now += 350;
  f.confirm([6]);
  assert.equal(sent.length, 1);
  f.close();
  assert.deepEqual(sent, [
    [5, 3],
    [6, 3],
  ]);
});

test('a remote read closes a gap during the write throttle without leaving the transcript', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000 });
  const writes: number[] = [];
  const frontier = new VisibleReadFrontier(0, 0, through => writes.push(through));
  try {
    frontier.confirm([1]);
    frontier.confirm([3]);
    t.mock.timers.tick(400);
    frontier.advance(2);
    t.mock.timers.tick(700);
    assert.deepEqual(writes, [1, 3]);
  } finally { frontier.close(); }
});

test('browser and cached Firestore disconnects expire cloud previews and preserve independently authorized local items', async context => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000 });
  const eventTarget = new EventTarget();
  const names = ['addEventListener', 'removeEventListener'] as const;
  const events = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  for (const name of names) Object.defineProperty(globalThis, name, { configurable: true, value: eventTarget[name].bind(eventTarget) });
  const cloud = row(1);
  const local = row(2, { category: 'assistant' });
  let current: InboxPage = { items: [cloud], next: null };
  let connected: (available: boolean) => void = () => {};
  const model = new InboxController({
    uid: 'alice', storage: memory().storage,
    request: async <T>(command: InboxCommand) => {
      assert.equal(command.action, 'list');
      return current as T;
    },
    watch: (_dirty, _badge, _error, _messageBadge, connection) => {
      connected = connection!;
      return () => {};
    },
  });
  try {
    await model.start();
    assert.equal(model.getSnapshot().offline, false);
    eventTarget.dispatchEvent(new Event('offline'));
    assert.equal(model.getSnapshot().offline, true);
    context.mock.timers.tick(299_999);
    assert.deepEqual(model.getSnapshot().items, [cloud]);
    context.mock.timers.tick(2);
    assert.deepEqual(model.getSnapshot().items, []);

    eventTarget.dispatchEvent(new Event('online'));
    assert.equal(model.getSnapshot().offline, true, 'the online event still requires an authorized list');
    await model.refresh();
    assert.equal(model.getSnapshot().offline, false);
    assert.deepEqual(model.getSnapshot().items, [cloud]);

    connected(false);
    current = { items: [local], next: null, partialOffline: true };
    await model.refresh();
    assert.deepEqual(model.getSnapshot().items, [cloud, local]);
    context.mock.timers.tick(300_001);
    assert.deepEqual(model.getSnapshot().items, [local]);

    connected(true);
    assert.equal(model.getSnapshot().offline, true);
    current = { items: [], next: null };
    await model.refresh();
    assert.deepEqual(model.getSnapshot().items, []);
    assert.equal(model.getSnapshot().offline, false);
  } finally {
    model.close();
    for (const [name, descriptor] of events)
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
  }
});

test('a truncated success response leaves the same read in the outbox until confirmed', async () => {
  const { storage } = memory();
  const commands: InboxCommand[] = [];
  const request = createInboxRequest('/v1/inbox', async () => 'token', async (_, init) => {
    commands.push(JSON.parse(String(init?.body)));
    return commands.length === 1 ? new Response('{"item":') : Response.json({ item: row(1, { readThrough: 7 }) });
  });
  const model = new InboxController({ uid: 'alice', request, storage });
  try {
    model.startOutbox();
    await model.markRead(row(1));
    assert.equal(model.getSnapshot().pending, 1);
    assert.equal(model.getSnapshot().error, 'INBOX_REQUEST_FAILED');
    await model.markRead(row(2));
    assert.deepEqual(commands[1], commands[0]);
    assert.equal(model.getSnapshot().pending, 1, 'an acknowledgement for another row is not success');
  } finally { model.close(); }
});

test('bulk read requires a result for each requested row and keeps explicit refusals', async () => {
  const entries = [freezeRead(row(1)), freezeRead(row(2))];
  const command = { action: 'markAllRead' as const, entries };
  const first = { key: entries[0]!.key, ok: true };
  const second = { key: entries[1]!.key, ok: false, code: 'STALE_MEMBERSHIP' };
  const send = (value: unknown, status = 200) =>
    createInboxRequest('/v1/inbox', async () => 'token', async () => Response.json(value, { status }))(command);
  for (const results of [[first], [first, first], [first, { key: second.key }]]) {
    await assert.rejects(send({ results }), /INBOX_REQUEST_FAILED/);
  }
  await assert.rejects(send(null, 401), /INVALID_SESSION/);
  assert.deepEqual(await send({ results: [first, second] }), { results: [first, second] });
});

test('a queue-only entry replays durable reads when reopened without listing the inbox', async () => {
  const { records, storage } = memory();
  const first = controller(() => { throw Error('offline'); }, storage);
  await first.markRead(row(1));
  first.close();
  const queued = records.get('alice')!.queue[0]!;
  queued.lease = undefined;
  const calls: InboxCommand[] = [];
  let delivered!: () => void;
  const replayed = new Promise<void>(resolve => { delivered = resolve; });
  const reopened = controller(cmd => {
    calls.push(cmd);
    delivered();
    return {};
  }, storage);
  const timeout = setTimeout(delivered, 1_000);
  try {
    reopened.startOutbox();
    await replayed;
    assert.deepEqual(calls, [queued.command]);
  } finally {
    clearTimeout(timeout);
    reopened.close();
  }
});

test('a legacy manual-revision rejection cannot block later read intents', async () => {
  const { records, storage } = memory();
  const paused = controller(() => { throw Error('offline'); }, storage);
  await paused.mutate({ action: 'markUnread', key: row(1).key, generation: row(1).ref.generation, operationId: 'old-flag' });
  await paused.markRead(row(2));
  paused.close();
  for (const entry of records.get('alice')!.queue) entry.lease = undefined;
  const actions: string[] = [];
  let delivered!: () => void;
  const replayed = new Promise<void>(resolve => { delivered = resolve; });
  const reopened = controller(cmd => {
    actions.push(cmd.action);
    if (cmd.action === 'markUnread') throw Error('MANUAL_REVISION_REQUIRED');
    delivered();
    return {};
  }, storage);
  const timeout = setTimeout(delivered, 1_000);
  try {
    reopened.startOutbox();
    await replayed;
    assert.deepEqual(actions, ['markUnread', 'markRead']);
  } finally {
    clearTimeout(timeout);
    reopened.close();
  }
});

test('offline intents survive restart; storage admission, auth fencing and user-visible read revision remain independent', async () => {
  const { records, storage } = memory();
  let online = false;
  const commands: InboxCommand[] = [];
  const handler = (cmd: InboxCommand) => {
    if (cmd.action === 'list') return { items: [row(1)] };
    if (!online) throw Error('offline');
    commands.push(cmd);
    return {};
  };
  const first = controller(handler, storage);
  await first.start();
  await first.markRead(row(1));
  assert.equal(records.get('alice')!.queue.length, 1);
  first.close();
  const pending = records.get('alice')!.queue[0]!;
  pending.lease = undefined;
  online = true;
  const second = controller(handler, storage);
  try {
    await second.start();
    assert.equal(records.get('alice')!.queue.length, 0);
    assert.deepEqual(commands[0], pending.command);
    assert.equal(records.has('bob'), false);
    const frozen = freezeRead(row(1));
    assert.equal(frozen.through, 7);
    assert.equal(frozen.manualUnreadRevision, 4);
    assert.ok(frozen.operationId);
  } finally {
    second.close();
  }
});
test('batch freezes all cursors before networking, dedupes shared keys, and preserves new arrivals', async () => {
  const rows = Array.from({ length: 62 }, (_, i) => row(i)),
    seen: InboxCommand[] = [];
  const c = controller((cmd) => {
    if (cmd.action === 'list') return { items: rows.slice(0, 50) };
    seen.push(structuredClone(cmd));
    rows.forEach((v) => {
      v.sourceCursor++;
      v.manualUnreadRevision++;
    });
    return { results: [] };
  });
  try {
    await c.markAllRead(rows);
    assert.deepEqual(
      seen.map((s) => (s.action === 'markAllRead' ? s.entries.length : 0)),
      [50, 12],
    );
    for (const s of seen)
      if (s.action === 'markAllRead')
        for (const entry of s.entries) {
          assert.equal(entry.through, 7);
          assert.equal(entry.manualUnreadRevision, 4);
        }
  } finally {
    c.close();
  }
});
test('filter switches fence late replies and an authoritative replacement evicts revoked rows', async () => {
  let delay: ((p: InboxPage) => void) | undefined;
  const c = controller(async (cmd) => {
    if (cmd.action !== 'list') return {};
    if (cmd.filter === 'unread')
      return await new Promise<InboxPage>((r) => {
        delay = r;
      });
    return { items: cmd.filter === 'attention' ? [] : [row(1)] };
  });
  try {
    await c.start();
    const slow = c.setFilter('unread');
    await c.setFilter('attention');
    delay!({ items: [row(3)] });
    await slow;
    assert.deepEqual(c.getSnapshot().items, []);
    assert.equal(c.getSnapshot().filter, 'attention');
  } finally {
    c.close();
  }
});
test('paged transcript retains a recalled old row by ID and enforces 200 in either browsing direction', () => {
  const scope = { teamId: 'team', generation: 1 },
    id = 'chat';
  const m = (seq: number): TeamMessage => ({
    id: String(seq),
    seq,
    changeSeq: seq,
    changeId: String(seq),
    text: 'message',
    createdAt: null,
    kind: 'text',
    author: { kind: 'user', uid: 'bob' },
  });
  const snapshot: Extract<MessageSnapshot, { kind: 'messages' }> = {
    ...scope,
    uid: 'alice',
    fromCache: false,
    kind: 'messages',
    conversationId: id,
    messages: [],
    replace: false,
  };
  let state = emptyProjection('alice', scope);
  state = applyMessageSnapshot(state, {
    ...snapshot,
    messages: Array.from({ length: 200 }, (_, i) => m(101 + i)),
    replace: true,
  });
  state = applyMessageSnapshot(state, {
    ...snapshot,
    messages: Array.from({ length: 50 }, (_, i) => m(51 + i)),
    older: true,
  });
  assert.deepEqual([state.threads[id]!.messages[0]!.seq, state.threads[id]!.messages.at(-1)!.seq], [51, 250]);
  state = applyMessageSnapshot(state, {
    ...snapshot,
    updatedIds: ['52', '1'],
    messages: [{ ...m(52), recalled: true, changeSeq: 450 }, m(1)],
  });
  assert.equal(state.threads[id]!.messages.length, 200);
  assert.equal(state.threads[id]!.messages[1]!.recalled, true);
});

test('disjoint source exposures survive a reopen and close only a contiguous cursor gap', () => {
  const seen: number[] = [];
  const ledger = mergeRanges(
    [
      [8, 9],
      [6, 7],
      [12, 14],
      [1, 3],
    ],
    4,
  );
  assert.deepEqual(ledger, [
    [6, 9],
    [12, 14],
  ]);
  const reader = new VisibleReadFrontier(4, 7, (through) => seen.push(through));
  reader.restore(ledger);
  assert.deepEqual(seen, []);
  reader.restore([[5, 5]]);
  reader.close();
  assert.deepEqual(seen, [9]);
});

test('indexed title search starts from its own cursor, survives paging and restores default feed on clear', async () => {
  const calls: InboxCommand[] = [];
  const c = controller((cmd) => {
    calls.push(cmd);
    if (cmd.action !== 'list') return {};
    if (cmd.searchPrefix === 'abc')
      return {
        items: [row(cmd.after ? 101 : 100)],
        next: cmd.after ? null : { titleSort: 'abc', key: row(100).key, lastActivityAt: 10 },
      };
    return { items: [row(1)] };
  });
  try {
    await c.start();
    await c.setFilter('all', undefined, false, ' ＡbC ');
    await c.more();
    assert.deepEqual(
      c.getSnapshot().items.map((r) => r.key),
      [row(100).key, row(101).key],
    );
    const page = calls.find((cmd) => cmd.action === 'list' && cmd.after);
    assert.ok(page?.action === 'list' && page.after?.titleSort === 'abc');
    await c.setFilter('all', undefined, false, '');
    assert.equal(c.getSnapshot().items[0]?.key, row(1).key);
  } finally {
    c.close();
  }
});

test('a 100,000-message team keeps the active projection at 200 across 50-message batches', () => {
  const scope = { teamId: 'large-team', generation: 2 },
    conversationId = 'active-chat';
  let state = emptyProjection('member-1', scope);
  const members = Array.from({ length: 200 }, (_, index) => 'member-' + index);
  for (let start = 1; start <= 100000; start += 50) {
    const messages: TeamMessage[] = Array.from({ length: 50 }, (_, index) => {
      const seq = start + index;
      return {
        id: String(seq),
        seq,
        changeSeq: seq,
        changeId: 'c' + seq,
        createdAt: null,
        kind: 'text',
        author: { kind: 'user', uid: members[seq % members.length]! },
        text: 'Fixture message ' + seq,
      };
    });
    state = applyMessageSnapshot(state, {
      ...scope,
      uid: 'member-1',
      kind: 'messages',
      conversationId,
      fromCache: false,
      replace: false,
      messages,
    });
    assert.ok(state.threads[conversationId]!.messages.length <= 200);
  }
  assert.deepEqual(
    state.threads[conversationId]!.messages.map((row) => row.seq),
    Array.from({ length: 200 }, (_, index) => 99801 + index),
  );
});

test('mark unread carries the manual revision seen on the row', async () => {
  let command: InboxCommand | undefined;
  const model = controller((cmd) => {
    if (cmd.action === 'markUnread') command = cmd;
    return cmd.action === 'list' ? { items: [] } : {};
  });
  try {
    await model.markUnread(row(2, { manualUnreadRevision: 9 }));
    assert.ok(command?.action === 'markUnread');
    assert.equal(command.expectedManualUnreadRevision, 9);
  } finally {
    model.close();
  }
});
test('global read snapshots the server scope without listing every page and request identity survives a lost reply', async () => {
  const seen: InboxCommand[] = [];
  const { records, storage } = memory();
  const model = controller((cmd) => {
    seen.push(cmd);
    if (cmd.action === 'list') return { items: [row(1)], next: { key: row(1).key, lastActivityAt: 100 } };
    if (cmd.action === 'markAllReadSnapshot') throw Error('connection dropped after commit');
    if (cmd.action === 'readBatchStatus')
      return { jobId: cmd.jobId, state: 'complete', processed: 10000, changed: 9999 };
    return {};
  }, storage);
  try {
    await model.start();
    await model.setFilter('unread', 'team', false, 'Fix');
    await model.markAllReadSnapshot();
    const [issued] = seen.filter((cmd) => cmd.action === 'markAllReadSnapshot');
    assert.ok(issued?.action === 'markAllReadSnapshot');
    assert.equal(issued.searchPrefix, 'fix');
    assert.equal(issued.category, 'team');
    assert.ok(issued.requestedAt > 0);
    assert.ok(seen.some((cmd) => cmd.action === 'readBatchStatus' && cmd.jobId === issued.operationId));
    assert.equal(
      seen.some((cmd) => cmd.action === 'list' && cmd.after),
      false,
    );
    assert.equal(records.get('alice')?.batch, undefined);
    assert.equal(model.getSnapshot().batchBusy, false);
  } finally {
    model.close();
  }
});
test('restart resumes an existing batch without creating a new read boundary', async () => {
  const { storage } = memory();
  await storage.update('alice', (r) => {
    r.batch = { jobId: 'existing', startedAt: 1 };
  });
  const seen: InboxCommand[] = [];
  const model = controller((cmd) => {
    seen.push(cmd);
    return cmd.action === 'list' ? { items: [] } : { jobId: 'existing', state: 'complete' };
  }, storage);
  try {
    await model.start();
    assert.ok(seen.some((c) => c.action === 'readBatchStatus'));
    assert.ok(!seen.some((c) => c.action === 'markAllReadSnapshot'));
  } finally {
    model.close();
  }
});
test('stale preference and its dependent offline edits never overwrite the remote device', async () => {
  let connection = false,
    revision = 4;
  const tried: number[] = [];
  const { records, storage } = memory(),
    initial = row(1, { preferencesRevision: 3 });
  const model = controller((cmd) => {
    if (cmd.action === 'list')
      return { items: [{ ...initial, preferencesRevision: connection ? revision : 3 }] };
    if (cmd.action === 'preferences') {
      if (!connection) throw Error('offline');
      tried.push(cmd.expectedPreferencesRevision!);
      if (cmd.expectedPreferencesRevision !== revision) throw Error('PREFERENCE_REVISION_CONFLICT');
      return { item: { ...initial, ...cmd.patch, preferencesRevision: ++revision } };
    }
    return {};
  }, storage);
  try {
    await model.start();
    await model.preferences(initial, { notificationMode: 'none' });
    await model.preferences(initial, { archived: true });
    assert.deepEqual(
      records
        .get('alice')!
        .queue.map((q) =>
          q.command.action === 'preferences' ? q.command.expectedPreferencesRevision : undefined,
        ),
      [3, 4],
    );
    connection = true;
    await model.markRead(initial);
    assert.deepEqual(tried, [3]);
    assert.equal(revision, 4);
    assert.equal(records.get('alice')!.queue.length, 0);
    assert.equal(model.getSnapshot().error, 'PREFERENCE_REVISION_CONFLICT');
  } finally {
    model.close();
  }
});
test('moving a pinned conversation keeps source keys stable and changes only its rank when there is space', async () => {
  const rows = [row(1, { pinOrder: 100 }), row(2, { pinOrder: 200 }), row(3, { pinOrder: 300 })],
    seen: InboxCommand[] = [];
  const model = controller((cmd) => {
    if (cmd.action === 'list') return { items: rows };
    if (cmd.action === 'preferences') {
      seen.push(cmd);
      const item = rows.find((r) => r.key === cmd.key)!;
      Object.assign(item, cmd.patch);
      return { item };
    }
    return {};
  });
  try {
    await model.start();
    await model.movePinned(rows[2]!, -1);
    assert.equal(seen.length, 1);
    assert.equal(rows[2]!.pinOrder, 150);
  } finally {
    model.close();
  }
});

test('a notification preview verifies generation, conversation, ID, and source cursor without writing a read', async () => {
  const { readSourceNotice } = loadTeamsModule<typeof import('../../../packages/inbox/SourceNoticePreview')>(
    '../inbox/SourceNoticePreview',
  );
  const scope = { kind: 'team' as const, sourceId: 'source', conversationId: 'C3', generation: 2 };
  const calls: unknown[] = [];
  const api = {
    messages: async <T>(command: unknown) => {
      calls.push(command);
      return {
        messages: [
          { id: 'new', seq: 5, text: 'later content' },
          { id: 'wanted', seq: 4, text: 'source entry' },
        ],
      } as T;
    },
  };
  const target = { key: 'team:source:C3', generation: 2, through: 4, messageId: 'wanted' };
  assert.deepEqual(await readSourceNotice(api, scope, target), { text: 'source entry', recalled: undefined });
  await assert.rejects(
    readSourceNotice(api, scope, { ...target, messageId: 'not-present' }),
    /TARGET_UNAVAILABLE/,
  );
  await assert.rejects(readSourceNotice(api, scope, { ...target, generation: 1 }), /STALE_MEMBERSHIP/);
  assert.deepEqual(calls, ['wanted', 'not-present'].map(messageId => ({
    action: 'noticeMessage', conversationId: 'C3', teamId: 'source', generation: 2, seq: 4, messageId,
  })));
  const url = new URL(sourceRoute(row(3), target)!, 'http://test.invalid');
  assert.deepEqual(noticeTargetFromSearch(url.search), target);
  assert.equal(noticeTargetFromSearch('?preview=1&through=3.1')?.through, -1);
});
test('the source task preview refuses a task from a different conversation', async () => {
  const { readSourceNotice } = loadTeamsModule<typeof import('../../../packages/inbox/SourceNoticePreview')>(
    '../inbox/SourceNoticePreview',
  );
  const scope = {
    kind: 'service' as const,
    sourceId: 's_abcdefghijkl',
    conversationId: 'room',
    generation: 1,
  };
  const api = {
    serviceMessages: async <T>() =>
      ({ taskId: 'task-012345', conversationId: 'other', state: 'running' }) as T,
  };
  await assert.rejects(
    readSourceNotice(api, scope, { through: 0, taskId: 'task-012345' }),
    /TARGET_UNAVAILABLE/,
  );
});
test('a failed source retains attention after a read observes the failure revision', () => {
  const failed = row(1, {
    failureRevision: 9,
    pendingActionRevision: 4,
    state: 'failed',
    attentionKind: 'failure',
  });
  assert.equal(freezeRead(failed).observedFailureRevision, 9);
  assert.equal(failed.attentionKind, 'failure');
});

test('All hides archived conversations while Unread and Attention can include them without unarchiving', async () => {
  const muted = row(1, { archived: true, notificationMode: 'none', unreadCount: 2, pendingActionCount: 0 });
  const pending = row(2, { archived: true, pendingActionCount: 1, unreadCount: 0 });
  const normal = row(3, { unreadCount: 0, pendingActionCount: 0 });
  const all = [muted, pending, normal],
    commands: InboxCommand[] = [];
  const model = controller((cmd) => {
    commands.push(cmd);
    if (cmd.action !== 'list') return {};
    const items = all.filter((item) => {
      if (cmd.archived === true && !item.archived) return false;
      if (cmd.archived === false && item.archived) return false;
      if (cmd.filter === 'unread') return item.unreadCount > 0;
      if (cmd.filter === 'attention') return item.pendingActionCount > 0;
      return cmd.archived === true || !item.archived;
    });
    return { items };
  });
  try {
    await model.start();
    assert.deepEqual(
      model.getSnapshot().items.map((r) => r.key),
      [normal.key],
    );
    await model.setFilter('unread');
    assert.deepEqual(model.getSnapshot().items, [muted]);
    await model.setFilter('attention');
    assert.deepEqual(model.getSnapshot().items, [pending]);
    assert.ok(commands.every((c) => c.action === 'list' && c.archived === undefined));
    assert.equal(muted.archived, true);
    assert.equal(pending.archived, true);
  } finally {
    model.close();
  }
});

test('batched Inbox changes and an expired signal window preserve loaded Messages pages', async () => {
  const rows = Array.from({ length: 500 }, (_, i) => friendRow(i));
  let signal: (value: InboxSignalSnapshot) => void = () => {};
  const calls: InboxCommand[] = [];
  let revision = 1;
  const model = new InboxController({
    uid: 'alice', scope: 'messages', storage: memory().storage,
    watch: change => { signal = change; return () => {}; },
    request: async <T>(command: InboxCommand) => {
      calls.push(command);
      if (command.action === 'inboxItems') return { items: rows.filter(row => command.keys.includes(row.key)) } as T;
      assert.equal(command.action, 'list');
      const offset = command.after ? rows.findIndex(r => r.key === command.after?.key) + 1 : 0;
      const items = rows.slice(offset, offset + 50), last = items.at(-1)!;
      return { items, next: offset + items.length < rows.length
        ? { lastActivityAt: last.lastActivityAt, key: last.key, pinOrder: last.pinOrder } : null,
        signals: command.includeSignals ? { '0': revision } : undefined } as T;
    }
  });
  async function settled(check: () => boolean) {
    for (let i = 0; i < 100; i++) {
      if (check()) return;
      await wait(10);
    }
    assert.fail('Inbox did not converge');
  }
  try {
    signal({ '0': { revision } });
    await model.start();
    for (let i = 1; i < 10; i++) await model.more();
    assert.equal(model.getSnapshot().items.length, 500);
    calls.length = 0;
    rows[475] = { ...rows[475]!, preview: 'new' };
    const key = rows[475]!.key;
    revision += 2;
    signal({ '0': { revision, historyFloor: 0, changes: [{ key, revision }] } });
    await settled(() => model.getSnapshot().items.find(row => row.key === key)?.preview === 'new');
    assert.deepEqual(calls, [{ action: 'inboxItems', keys: [key] }]);
    rows.splice(475, 1);
    signal({ '0': { revision: ++revision, historyFloor: 0, changes: [{ key, revision }] } });
    await settled(() => !model.getSnapshot().items.some(row => row.key === key));
    calls.length = 0;
    revision += 2;
    signal({ '0': { revision, historyFloor: revision - 1, changes: [{ key: rows[0]!.key, revision }] } });
    await settled(() => !model.getSnapshot().busy && calls.length === 10);
    assert.equal(model.getSnapshot().items.length, 499);
    assert.ok(calls.every(call => call.action === 'list'));
    assert.deepEqual(calls[0], { action: 'list', filter: 'all', category: 'messages', includeSignals: true });
  } finally { model.close(); }
});

test('a shared Inbox watch replays the confirmed account snapshot to a second view', () => {
  let starts = 0, stops = 0;
  const snapshot = { '0': { revision: 3, historyFloor: 0, changes: [{ key: row(1).key, revision: 3 }] } };
  const watch = shareInboxWatch((dirty, badge, _, messages, connection) => {
    starts++;
    connection?.(true);
    dirty(snapshot); badge(4); messages?.(9);
    return () => { stops++; };
  });
  const values: unknown[] = [];
  const add = () => watch(value => values.push(value), value => values.push(value),
    assert.fail, value => values.push(value), value => values.push(value));
  const first = add(), second = add();
  assert.deepEqual(values, [true, snapshot, 4, 9, true, snapshot, 4, 9]);
  assert.equal(starts, 1);
  first();
  assert.equal(stops, 0);
  second();
  assert.equal(stops, 1);
});

test('Inbox refreshes after terminal signal and badge listeners recover from server', context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  type Snapshot = { metadata: { fromCache: boolean }; docs: unknown[] };
  const watches = new Map<string, { next(snapshot: Snapshot): void; fail(error: { code: string }): void }>();
  const sdk = {
    collection: (_db: unknown, ...path: string[]) => path.at(-1),
    query: (path: string) => path,
    limit: () => {},
    onSnapshot(path: string, _options: unknown, next: (value: Snapshot) => void, fail: (error: { code: string }) => void) {
      watches.set(path, { next, fail });
      return () => { watches.delete(path); };
    },
  } as unknown as typeof import('firebase/firestore');
  const dirty: (InboxSignalSnapshot | undefined)[] = [], connection: boolean[] = [], errors: string[] = [];
  const stop = watchInbox(sdk, {} as never, 'alice', value => dirty.push(value), () => {}, error => errors.push(error.message),
    undefined, online => connection.push(online));
  context.after(stop);
  const signals = 'inboxSignals', badges = 'inboxBadges';
  const server = { metadata: { fromCache: false }, docs: [] };
  watches.get(signals)!.next(server);
  watches.get(badges)!.next(server);
  watches.get(signals)!.fail({ code: 'unavailable' });
  watches.get(badges)!.fail({ code: 'internal' });
  assert.equal(watches.size, 0);
  context.mock.timers.tick(999);
  assert.equal(watches.size, 0);
  context.mock.timers.tick(1);
  assert.equal(watches.size, 2);
  watches.get(signals)!.next({ ...server, metadata: { fromCache: true } });
  assert.deepEqual(dirty, [{}]);
  watches.get(signals)!.next(server);
  assert.deepEqual(connection, [true, false], 'the badge listener has not recovered yet');
  watches.get(badges)!.next(server);
  assert.deepEqual(connection, [true, false, true]);
  assert.deepEqual(dirty, [{}, undefined, {}, undefined]);
  assert.deepEqual(errors, ['unavailable', 'internal']);
  stop();
  assert.equal(watches.size, 0);
});

test('Inbox draft previews use the structured account scope and notify subscribers when it changes', async context => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true,
    value: { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key) } });
  context.after(() => { if (previous) Object.defineProperty(globalThis, 'localStorage', previous); else Reflect.deleteProperty(globalThis, 'localStorage'); });
  const item = row(1);
  const key = teamDraftKey('alice', item.ref.sourceId, item.ref.generation, item.ref.conversationId);
  values.set('lingxi.teamDraft.' + key, 'Legacy text');
  const model = controller(() => ({ items: [item], next: null }));
  context.after(() => model.close());
  await model.start();
  assert.equal(model.draftPreview(item), '');
  saveTeamDraft(key, { text: 'Structured draft', entities: [], formats: [] });
  assert.equal(model.getSnapshot().draftRevision, 1);
  assert.equal(model.draftPreview(item), 'Structured draft');
  saveTeamDraft(teamDraftKey('another-account', item.ref.sourceId, item.ref.generation, item.ref.conversationId), {
    text: 'Other draft', entities: [], formats: [],
  });
  assert.equal(model.getSnapshot().draftRevision, 1);
  saveTeamDraft(key, { text: '', entities: [], formats: [] });
  assert.equal(model.getSnapshot().draftRevision, 2);
  assert.equal(model.draftPreview(item), '');
});

test('draft reads are lazy and invalidate one loaded generation at a time or all on clear', async context => {
  const values = new Map<string, string>();
  const reads: string[] = [];
  const storageEvents = new EventTarget();
  const globals = {
    localStorage: {
      getItem(key: string) { reads.push(key); return values.get(key) ?? null; },
      setItem(key: string, value: string) { values.set(key, value); },
    },
    addEventListener: storageEvents.addEventListener.bind(storageEvents),
    removeEventListener: storageEvents.removeEventListener.bind(storageEvents),
  };
  for (const [name, value] of Object.entries(globals)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    context.after(() => { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else Reflect.deleteProperty(globalThis, name); });
  }
  const items = Array.from({ length: 40 }, (_, i) => row(i));
  const model = controller(() => ({ items, next: null }));
  context.after(() => model.close());
  await model.start();
  const visible = () => model.getSnapshot().items.slice(0, 10).map(item => model.draftPreview(item));
  const save = (index: number, generation: number) =>
    saveTeamDraft(teamDraftKey('alice', 'source', generation, 'C' + index), { text: 'draft', entities: [], formats: [] });
  reads.length = 0;
  assert.deepEqual(visible(), Array(10).fill(''));
  assert.equal(reads.length, 10);
  reads.length = 0;
  save(1, 2);
  save(20, 2);
  assert.equal(visible()[1], 'draft');
  assert.deepEqual(reads, ['lingxi.teamStructuredDraft.v1.alice:source:2:C1']);
  items[1] = row(1, { ref: { ...row(1).ref, generation: 3 }, sourceRevision: 3 });
  await model.refresh();
  assert.equal(visible()[1], '');
  const revision = model.getSnapshot().draftRevision;
  save(1, 2);
  assert.equal(model.getSnapshot().draftRevision, revision);
  save(1, 3);
  assert.equal(visible()[1], 'draft');
  values.clear();
  reads.length = 0;
  storageEvents.dispatchEvent(Object.assign(new Event('storage'), { key: null }));
  assert.deepEqual(visible(), Array(10).fill(''));
  assert.equal(reads.length, 10);
});

test('a remote update outside the cached page neither rewrites it nor scans the outbox', async () => {
  let record: InboxMetadata = {}, writeCount = 0, updateCount = 0, preferenceReads = 0;
  const outbox = memory().storage.outbox;
  const storage: InboxStorage = {
    async read(_, select) { return select(structuredClone(record)); },
    async update(_, reduce, shouldWrite) {
      updateCount++;
      const copy = structuredClone(record);
      const result = reduce(copy);
      if (!shouldWrite || shouldWrite(result)) { writeCount++; record = copy; }
      return result;
    },
    outbox: { ...outbox, preferenceIntents(uid) { preferenceReads++; return outbox.preferenceIntents(uid); } },
  };
  let receive: (value: InboxSignalSnapshot) => void = () => {};
  const head = friendRow(0), older = friendRow(99);
  let lookedUp = false;
  const model = new InboxController({
    uid: 'fixture', scope: 'messages', storage,
    watch: dirty => { receive = dirty; return () => {}; },
    request: async <T>(command: InboxCommand) => {
      if (command.action === 'list') return { items: [head], signals: { '0': 1 },
        next: { key: head.key, lastActivityAt: head.lastActivityAt, pinOrder: null } } as T;
      assert.equal(command.action, 'inboxItems');
      lookedUp = true;
      return { items: [older] } as T;
    },
  });
  try {
    await model.start();
    writeCount = updateCount = preferenceReads = 0;
    receive({ '0': { revision: 2, historyFloor: 0, changes: [{ key: older.key, revision: 2 }] } });
    for (let i = 0; i < 50 && !lookedUp; i++) await wait(10);
    assert.equal(lookedUp, true);
    assert.equal(writeCount, 0);
    assert.equal(updateCount, 1);
    assert.equal(preferenceReads, 0);
  } finally { model.close(); }
});

test('a source preview only loads original completion content and attaches authorized files', async () => {
  const { readSourceNotice } = loadTeamsModule<typeof import('../../../packages/inbox/SourceNoticePreview')>(
    '../inbox/SourceNoticePreview',
  );
  const scope = { kind: 'team' as const, sourceId: 'team-source', conversationId: 'C3', generation: 2 };
  const attachment = { attachmentId: 'attachment_1', name: 'report.pdf', mime: 'application/pdf', byteLength: 12, sha256: 'a'.repeat(64) };
  const task = { taskId: 'task-0001', conversationId: 'C3', sharedBotId: 'helper', state: 'completed', replyId: 'wanted' };
  const actions: string[] = [];
  const api = {
    messages: async <T>(command: { action: string }) => {
      actions.push(command.action);
      return (command.action === 'getTask' ? task : {
        messages: [
          { seq: 3, id: 'old', text: 'previous reply' },
          { seq: 4, id: 'wanted', text: 'actual source reply', author: { kind: 'shared_bot' }, attachments: [attachment] },
        ],
      }) as T;
    },
    historyPage: async () => assert.fail('cached history cannot authorize an explicit notification preview'),
  };
  const target = { key: 'team:team-source:C3', generation: 2, through: 4, messageId: 'wanted', taskId: task.taskId };
  const completed = await readSourceNotice(api, scope, { ...target, kind: 'completion' });
  assert.deepEqual(completed, { task, text: 'actual source reply', recalled: undefined, markdown: true, attachments: [attachment] });
  const failure = await readSourceNotice(api, scope, { ...target, kind: 'failure' });
  assert.deepEqual(failure, { task });
  const mismatched = await readSourceNotice(api, scope, { ...target, kind: 'completion', messageId: 'old', through: 3 });
  assert.deepEqual(mismatched, { task });
  assert.deepEqual(actions, ['getTask', 'noticeMessage', 'getTask', 'getTask']);
});

test('Inbox reruns delivery when a read is admitted as an empty drain is finishing', async () => {
  const item = row(1);
  for (let offset = 0; offset < 5; offset++) {
    const { storage } = memory();
    const claim = storage.outbox.claim;
    const fixture: { finishEmpty?: () => void } = {};
    storage.outbox.claim = (uid, owner) => fixture.finishEmpty ? claim(uid, owner)
      : new Promise(resolve => { fixture.finishEmpty = () => resolve({ pending: 0 }); });
    const sent: InboxCommand[] = [];
    const model = controller(command => { sent.push(command); return {}; }, storage);
    try {
      model.startOutbox();
      assert.ok(fixture.finishEmpty);
      fixture.finishEmpty();
      for (let turn = 0; turn < offset; turn++) await Promise.resolve();
      await model.markRead(item);
      assert.equal(sent.length, 1, 'admission must wake the drain in microtask ' + offset);
      assert.equal(sent[0]?.action, 'markRead');
      assert.equal(await storage.outbox.count('alice'), 0);
    } finally { model.close(); }
  }
});

test('Inbox keeps a preference based on a fresh server revision when an older chain is rejected', async () => {
  const { storage } = memory();
  let current = row(1, { preferencesRevision: 0 });
  let finishStale: (() => void) | undefined;
  const until = async (ready: () => boolean) => {
    for (let tries = 0; tries < 200 && !ready(); tries++) await wait(1);
    assert.ok(ready(), 'the expected Inbox queue state was reached');
  };
  const attempts: number[] = [];
  const model = controller(command => {
    if (command.action === 'list') return { items: [current] };
    assert.equal(command.action, 'preferences');
    const expected = command.expectedPreferencesRevision!;
    attempts.push(expected);
    if (expected === 0)
      return new Promise((_resolve, reject) => { finishStale = () => reject(new Error('PREFERENCE_REVISION_CONFLICT')); });
    assert.equal(expected, current.preferencesRevision);
    current = { ...current, ...command.patch, preferencesRevision: expected + 1 };
    return { item: current };
  }, storage);
  try {
    await model.start();
    const stale = model.preferences(model.getSnapshot().items[0]!, { pinOrder: 5 });
    await until(() => !!finishStale);
    const dependent = model.preferences(model.getSnapshot().items[0]!, { archived: true });
    await until(() => model.getSnapshot().pending === 2);
    current = { ...current, preferencesRevision: 1, notificationMode: 'all' };
    await model.refresh();
    const authoritative = model.getSnapshot().items[0]!;
    assert.equal(authoritative.archived, false, 'the dependent archive is not projected onto a newer server row');
    assert.equal(authoritative.preferencesRevision, 1);
    const newer = model.preferences(authoritative, { notificationMode: 'none' });
    await until(() => model.getSnapshot().pending === 3);
    finishStale?.();
    await Promise.all([stale, dependent, newer]);
    assert.deepEqual(attempts, [0, 1]);
    assert.equal(current.notificationMode, 'none');
    assert.equal(current.pinOrder, null);
    assert.equal(current.archived, false);
    assert.equal(await storage.outbox.count('alice'), 0);
  } finally { model.close(); }
});

test('Inbox restores archived and pinned preferences on its leased first page while offline', async () => {
  const { storage } = memory();
  const items = [row(1, { preferencesRevision: 0 }), row(2, { preferencesRevision: 0 }), row(3, { preferencesRevision: 0 })];
  let online = true;
  const request = (command: InboxCommand) => {
    if (!online) throw new Error('INBOX_OFFLINE');
    assert.equal(command.action, 'list');
    return { items };
  };
  const first = controller(request, storage), reopened = controller(request, storage);
  try {
    await first.start();
    online = false;
    await first.preferences(items[0]!, { archived: true });
    await first.preferences(items[2]!, { pinOrder: 10 });
    first.close();
    await reopened.start();
    assert.equal(reopened.getSnapshot().offline, true);
    assert.equal(reopened.getSnapshot().pending, 2);
    assert.deepEqual(reopened.getSnapshot().items.map(item => item.key), [items[2]!.key, items[1]!.key]);
    assert.equal(reopened.getSnapshot().items[0]?.pinOrder, 10);
  } finally { first.close(); reopened.close(); }
});

for (const phase of ['claim', 'acknowledge'] as const) {
  test('outbox retries an aborted ' + phase + ' locally, preserving the preference id', async context => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100 });
    const { storage } = memory();
    const { claim, finish } = storage.outbox;
    let interrupted = false;
    const abort = () => { interrupted = true; throw new DOMException('aborted', 'AbortError'); };
    storage.outbox.claim = async (...args) => phase === 'claim' && !interrupted ? abort() : claim(...args);
    storage.outbox.finish = async (...args) => phase === 'acknowledge' && !interrupted ? abort() : finish(...args);
    const sent: InboxCommand[] = [];
    const model = controller(cmd => { sent.push(cmd); return {}; }, storage);
    try {
      await model.preferences(row(1), { archived: true });
      assert.equal(await storage.outbox.count('alice'), 1);
      assert.equal(model.getSnapshot().error, 'aborted');
      context.mock.timers.tick(999);
      assert.equal(sent.length, phase === 'claim' ? 0 : 1);
      context.mock.timers.tick(1);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(await storage.outbox.count('alice'), 0);
      const writes = sent.filter(cmd => cmd.action === 'preferences');
      assert.equal(writes.length, phase === 'claim' ? 1 : 2);
      assert.ok(writes[0]!.operationId);
      assert.deepEqual(writes[0], writes.at(-1));
    } finally { model.close(); }
  });
}

test('outbox backs off, stops after close and does not retry permanent storage errors', async context => {
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100 });
  for (const reason of ['INBOX_STORAGE_FAILED', 'INBOX_STORAGE_INVALID']) {
    const { storage } = memory();
    let claims = 0;
    storage.outbox.claim = async () => { claims++; throw Error(reason); };
    const model = controller(() => ({}), storage);
    await model.markRead(row(1));
    context.mock.timers.tick(1000);
    await new Promise(resolve => setImmediate(resolve));
    context.mock.timers.tick(1999);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(claims, reason === 'INBOX_STORAGE_FAILED' ? 2 : 1);
    model.close();
    context.mock.timers.tick(60_000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(claims, reason === 'INBOX_STORAGE_FAILED' ? 2 : 1);
  }
});
