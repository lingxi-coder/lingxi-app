// Playwright CLI run-code against the Web dev server. Use a fresh browser session.
async page => {
  const origin = new URL(page.url()).origin;
  const fixture = origin + '/test/fixtures/inbox-storage.html';
  const ready = async tab => {
    await tab.goto(fixture);
    await tab.waitForFunction(() => !!window.inboxStorage);
  };
  const assert = (ok, message) => { if (!ok) throw new Error(message); };
  await ready(page);
  const migrated = await page.evaluate(async () => {
    const opened = indexedDB.open('lingxi-inbox-v1', 1);
    const legacy = await new Promise((resolve, reject) => {
      opened.onupgradeneeded = () => opened.result.createObjectStore('accounts');
      opened.onsuccess = () => resolve(opened.result);
      opened.onerror = () => reject(opened.error);
    });
    let upgraded = false;
    legacy.onversionchange = () => { upgraded = true; legacy.close(); };
    const frozen = key => ({ key, generation: 1, through: 5, manualUnreadRevision: 0, operationId: key });
    const tx = legacy.transaction('accounts', 'readwrite');
    const accounts = tx.objectStore('accounts');
    accounts.put({
      version: 1, cache: { page: { items: [] }, verifiedAt: 45 }, batch: { jobId: 'existing-batch', startedAt: 12 },
      queue: [
        { id: 'bulk', command: { action: 'markAllRead', entries: [frozen('first'), frozen('second')] },
          lease: { owner: 'old-session', until: Date.now() - 1 } },
        { id: 'legacy-tail', command: { action: 'markRead', ...frozen('third') } },
      ],
    }, 'alice');
    accounts.put({ version: 1, exposure: { revision: 6, ranges: [[7, 9]] }, queue: [] }, 'exposure');
    accounts.put({ version: 1, queue: [{ id: 'bob-read', command: { action: 'markRead', ...frozen('bob') } }] }, 'bob');
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = () => reject(tx.error); });
    const store = window.inboxStorage;
    const head = await store.outbox.claim('alice', 'initial-tab');
    return { upgraded, head, state: await store.read('alice', value => value), exposure: await store.read('exposure', value => value),
      other: await store.outbox.count('bob') };
  });
  assert(migrated.upgraded && migrated.head.pending === 2 && migrated.head.intent.id === 'bulk', 'v1 upgrade preserves FIFO and releases an expired lease');
  assert(migrated.state.cache.verifiedAt === 45 && migrated.state.batch.jobId === 'existing-batch' && !('queue' in migrated.state), 'cache and batch survive outside the outbox');
  assert(migrated.exposure.exposure.ranges[0][1] === 9 && migrated.other === 1, 'exposure ranges and other accounts survive migration');

  const second = await page.context().newPage();
  try {
    await ready(second);
    const busy = await second.evaluate(() => window.inboxStorage.outbox.claim('alice', 'second-tab'));
    assert(!busy.intent && busy.busyUntil === migrated.head.intent.lease.until, 'another tab cannot send the leased intent');
    const reclaimed = await second.evaluate(async () => {
      const clock = Date.now;
      const after = clock() + 31_000;
      Date.now = () => after;
      try { return await window.inboxStorage.outbox.claim('alice', 'second-tab'); } finally { Date.now = clock; }
    });
    const pending = await page.evaluate(claim =>
      window.inboxStorage.outbox.finish('alice', claim, { action: 'acknowledge' }), migrated.head.intent);
    assert(pending === 2 && reclaimed.intent.id === 'bulk', 'a late acknowledgement cannot remove a renewed lease');
    await second.evaluate(async claim => {
      const { outbox } = window.inboxStorage;
      await outbox.admit('alice', [{ id: 'new-tail', command: { action: 'markUnread', key: 'fourth', generation: 1, operationId: 'unread4' } }]);
      await outbox.finish('alice', claim, { action: 'replace', intents: claim.command.entries.map(entry => ({
        id: 'split-' + entry.key, command: { action: 'markRead', ...entry },
      })) });
    }, reclaimed.intent);
    await ready(page);
    const replay = await page.evaluate(async () => {
      const { outbox } = window.inboxStorage;
      const ids = [];
      while (true) {
        const { intent } = await outbox.claim('alice', 'reopened-tab');
        if (!intent) return ids;
        ids.push([intent.id, intent.command.operationId]);
        await outbox.finish('alice', intent, { action: 'acknowledge' });
      }
    });
    assert(JSON.stringify(replay) === JSON.stringify([['split-first', 'first'], ['split-second', 'second'], ['legacy-tail', 'third'], ['new-tail', 'unread4']]),
      'reload preserves frozen operation identities and bulk retries retain their FIFO position');
  } finally { await second.close(); }

  let offline;
  await page.context().setOffline(true);
  try {
    offline = await page.evaluate(async () => {
      const attempted = [];
      const controller = new window.InboxController({ uid: 'offline-browser', request: async command => {
        attempted.push(command);
        if (navigator.onLine) throw new Error('EXPECTED_OFFLINE');
        throw new Error('INBOX_OFFLINE');
      } });
      try {
        for (const key of ['offline-first', 'offline-second']) {
          await controller.markUnread({ key, ref: { generation: 1 }, manualUnreadRevision: 0 });
        }
        return { attempted: attempted[0], ...controller.getSnapshot() };
      } finally { controller.close(); }
    });
  } finally { await page.context().setOffline(false); }
  assert(offline.pending === 2 && offline.offline && offline.error === 'INBOX_OFFLINE', 'writes are queued while the browser is offline');
  await ready(page);
  const restarted = await page.evaluate(async () => {
    const sent = [];
    const clock = Date.now;
    Date.now = () => clock() + 31_000;
    const controller = new window.InboxController({ uid: 'offline-browser', request: async command => {
      sent.push(command);
      return {};
    } });
    try {
      const done = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('offline outbox replay did not finish')), 5000);
        controller.subscribe(() => {
          if (sent.length === 2 && controller.getSnapshot().pending === 0) { clearTimeout(timeout); resolve(); }
        });
      });
      controller.startOutbox();
      await done;
      return { sent, remaining: await window.inboxStorage.outbox.count('offline-browser') };
    } finally { controller.close(); Date.now = clock; }
  });
  assert(restarted.sent.map(command => command.key).join() === 'offline-first,offline-second' && restarted.remaining === 0 &&
    restarted.sent[0].operationId === offline.attempted.operationId, 'the Inbox replays both pending mutations in order after reconnecting and reopening');

  const preferences = await page.evaluate(async () => {
    const { outbox } = window.inboxStorage;
    const preference = (id, key, generation, expectedPreferencesRevision = 4) => ({
      id, command: { action: 'preferences', key, generation, expectedPreferencesRevision, patch: { archived: true } },
    });
    const first = await outbox.admitPreference('prefs', preference('first', 'chat', 1));
    const next = await outbox.admitPreference('prefs', preference('second', 'chat', 1));
    const newer = await outbox.admitPreference('prefs', preference('newer-observation', 'chat', 1, 5), 5);
    await outbox.admitPreference('prefs', preference('other-generation', 'chat', 2));
    await outbox.admitPreference('prefs', preference('other-key', 'other', 1));
    const { intent } = await outbox.claim('prefs', 'tab');
    await outbox.finish('prefs', intent, { action: 'discardPreferences' });
    return { expected: [first.expected, next.expected, newer.expected], remaining: await outbox.preferences('prefs') };
  });
  assert(preferences.expected.join() === '4,5,5' && preferences.remaining.length === 3 &&
    preferences.remaining.some(item => item.key === 'chat' && item.generation === 1 && item.expectedPreferencesRevision === 5) &&
    preferences.remaining.some(item => item.generation === 2) && preferences.remaining.some(item => item.key === 'other'),
  'the preferences index fences dependent edits by item and generation');

  const lostAck = await page.evaluate(async () => {
    const uid = 'lost-preference-ack';
    const row = { key: 'team:record01:thread01', ref: { kind: 'team', sourceId: 'record01', conversationId: 'thread01', generation: 1 },
      preferencesRevision: 0, notificationMode: 'all', pinOrder: null };
    const committed = new Map(), attempts = [];
    const request = async command => {
      if (command.action !== 'preferences') return { items: [] };
      attempts.push(command);
      if (!command.operationId) throw Error('INVALID_INPUT');
      const receipt = committed.get(command.operationId);
      if (receipt) {
        if (JSON.stringify(receipt) !== JSON.stringify(command)) throw Error('OPERATION_CONFLICT');
        return { item: { ...row } };
      }
      if (command.expectedPreferencesRevision !== row.preferencesRevision) throw Error('PREFERENCE_REVISION_CONFLICT');
      Object.assign(row, command.patch);
      row.preferencesRevision++;
      committed.set(command.operationId, command);
      if (attempts.length === 1) throw Error('INBOX_OFFLINE');
      return { item: { ...row } };
    };
    const base = { ...row };
    const writer = new window.InboxController({ uid, request });
    writer.startOutbox();
    try {
      await writer.preferences(base, { pinOrder: 1024 });
      await writer.preferences(base, { notificationMode: 'none' });
    } finally { writer.close(); }
    return { row, attempts, pending: await window.inboxStorage.outbox.count(uid) };
  });
  assert(lostAck.attempts.length === 3 && lostAck.attempts[0].operationId === lostAck.attempts[1].operationId &&
    lostAck.attempts[1].operationId !== lostAck.attempts[2].operationId && lostAck.row.preferencesRevision === 2 &&
    lostAck.row.pinOrder === 1024 && lostAck.row.notificationMode === 'none' && lostAck.pending === 0,
    'a lost acknowledgement reuses the persisted operation ID and the dependent preference still reaches the server');

  const cachedPreferences = await page.evaluate(async () => {
    const uid = 'cached-preferences';
    const item = (id, lastActivityAt) => ({
      key: 'team:fixture:' + id, ref: { kind: 'team', sourceId: 'fixture', conversationId: id, generation: 1 },
      category: 'team', title: id, lastActivityAt, archived: false, pinOrder: null, preferencesRevision: 0,
    });
    const items = [item('oldest', 1), item('middle', 2), item('newest', 3)];
    let online = true;
    const request = async () => {
      if (!online) throw new Error('INBOX_OFFLINE');
      return { items };
    };
    const first = new window.InboxController({ uid, request });
    const reopened = new window.InboxController({ uid, request });
    try {
      await first.start();
      online = false;
      await first.preferences(items[2], { archived: true });
      await first.preferences(items[0], { pinOrder: 10 });
      first.close();
      await reopened.start();
      const snapshot = reopened.getSnapshot();
      return { items: snapshot.items.map(item => item.title), pending: snapshot.pending };
    } finally { first.close(); reopened.close(); }
  });
  assert(cachedPreferences.pending === 2 && cachedPreferences.items.join() === 'oldest,middle',
    'IndexedDB restores queued archive and pin state on a leased cached page');

  const reads = await page.evaluate(async () => {
    const { outbox } = window.inboxStorage;
    const read = (id, through) => ({ id, command: { action: 'markRead', key: 'chat', generation: 1, through, manualUnreadRevision: 0, operationId: id } });
    await outbox.admit('reads', [read('unleased', 4), read('combined', 5)]);
    const first = (await outbox.claim('reads', 'tab')).intent;
    await outbox.admit('reads', [read('leased-boundary', 6), {
      id: 'mark-unread', command: { action: 'markUnread', key: 'chat', generation: 1, operationId: 'reset' },
    }, read('after-unread', 7)]);
    await outbox.finish('reads', first, { action: 'release' });
    const retry = (await outbox.claim('reads', 'tab')).intent;
    return { first, retry, count: await outbox.count('reads') };
  });
  assert(reads.count === 4 && reads.first.command.through === 5 && reads.retry.command.operationId === 'unleased',
    'adjacent reads coalesce and retries keep their id across release, leases, and mark-unread boundaries');

  const work = await page.evaluate(async () => {
    const { outbox } = window.inboxStorage;
    const group = (start, length) => Array.from({ length }, (_, offset) => {
      const id = 'intent-' + (start + offset);
      return { id, command: { action: 'markUnread', key: id, generation: 1, operationId: id } };
    });
    await outbox.admit('large', group(0, 9999));
    let itemLimit = '';
    try { await outbox.admit('large', group(9999, 2)); } catch (error) { itemLimit = error.message; }
    const countAfterAbort = await outbox.count('large');
    let byteLimit = '';
    const oversized = { id: 'oversized', command: { action: 'markUnread', key: '界'.repeat(6 * 1024 * 1024), generation: 1, operationId: 'oversized' } };
    try { await outbox.admit('bytes', [group(0, 1)[0], oversized]); } catch (error) { byteLimit = error.message; }
    const bytesAfterAbort = await outbox.count('bytes');

    const operations = [];
    for (const name of ['add', 'put', 'get', 'getAll', 'openCursor', 'delete']) {
      const perform = IDBObjectStore.prototype[name];
      IDBObjectStore.prototype[name] = function (...args) {
        operations.push(this.name + '.' + name);
        return perform.apply(this, args);
      };
    }
    for (const name of ['update', 'delete']) {
      const perform = IDBCursor.prototype[name];
      IDBCursor.prototype[name] = function (...args) {
        operations.push(this.source.name + '.cursor.' + name);
        return perform.apply(this, args);
      };
    }
    const added = await outbox.admit('large', group(9999, 1));
    const { intent } = await outbox.claim('large', 'tab');
    const remaining = await outbox.finish('large', intent, { action: 'acknowledge' });
    return { itemLimit, byteLimit, countAfterAbort, bytesAfterAbort, added, remaining, operations };
  });
  assert(work.itemLimit === 'INBOX_OUTBOX_FULL' && work.byteLimit === 'INBOX_OUTBOX_FULL' && work.countAfterAbort === 9999 &&
    work.bytesAfterAbort === 0 && work.added === 10_000 && work.remaining === 9999, 'count and UTF-8 byte limits roll back full admissions');
  assert(work.operations.filter(name => name === 'outbox.add').length === 1 &&
    work.operations.filter(name => name === 'outbox.cursor.update').length === 1 &&
    work.operations.filter(name => name === 'outbox.cursor.delete').length === 1 &&
    work.operations.every(name => !name.startsWith('accounts.') && !name.endsWith('.getAll')),
  'admission, lease and acknowledgement each touch one intent with no account-ledger read or rewrite');
  return { migration: 'PASS', crossTabAndReload: 'PASS', offlineReplay: 'PASS', preferences: 'PASS', lostPreferenceAcknowledgement: 'PASS',
    cachedPreferences: 'PASS', coalescing: 'PASS', limits: 'PASS', perIntent: work.operations };
}
