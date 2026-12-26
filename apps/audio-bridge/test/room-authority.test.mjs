import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { hash } from '../../firebase/src/shared-bots.mjs';
import { watchRoomAuthority } from '../../firebase/src/voice-rooms.mjs';

// Preserve document paths and ordered transaction snapshots. There is no
// snapshot.docs fallback, so processing a delta cannot walk the collection.
function store() {
  const rows = new Map();
  const watches = new Map();
  const transactions = [];
  let writes = Promise.resolve();
  const doc = (path) => {
    const ref = reference(path);
    const data = rows.get(path);
    return { ref, id: ref.id, data: () => data };
  };
  const reference = (path) => ({
    path,
    id: path.split('/').at(-1),
    collection: (name) => reference(path + '/' + name),
    doc: (name) => reference(path + '/' + name),
    onSnapshot(next, error) {
      const subscriptions = watches.get(path) ?? new Set();
      watches.set(path, subscriptions);
      const listener = { next, error };
      subscriptions.add(listener);
      queueMicrotask(() => {
        if (!subscriptions.has(listener)) return;
        if (path.split('/').length % 2 === 0) return next(doc(path));
        const changes = [...rows.keys()]
          .filter((key) => key.slice(0, key.lastIndexOf('/')) === path)
          .map((key) => ({ type: 'added', doc: doc(key) }));
        next({ docChanges: () => changes });
      });
      return () => subscriptions.delete(listener);
    },
  });
  return {
    rows,
    watches,
    transactions,
    collection: reference,
    doc: reference,
    publish(path, data) {
      const type = data === undefined ? 'removed' : rows.has(path) ? 'modified' : 'added';
      if (data === undefined) rows.delete(path);
      else rows.set(path, data);
      for (const listener of watches.get(path) ?? []) listener.next(doc(path));
      const collection = path.slice(0, path.lastIndexOf('/'));
      for (const listener of watches.get(collection) ?? []) {
        listener.next({ docChanges: () => [{ type, doc: doc(path) }] });
      }
    },
    runTransaction(callback, { readOnly }) {
      const run = async () => {
        const record = { readOnly, reads: [], writes: [] };
        transactions.push(record);
        const result = await callback({
          async getAll(...refs) {
            record.reads.push(...refs.map((ref) => ref.path));
            return refs.map((ref) => doc(ref.path));
          },
          set(ref, value) {
            assert.equal(readOnly, false);
            record.writes.push([ref.path, value]);
          },
        });
        for (const [path, value] of record.writes) rows.set(path, value);
        return result;
      };
      if (readOnly) return run();
      writes = writes.then(run);
      return writes;
    },
  };
}

const teamId = 'team_' + randomUUID();
const team = 'teams/' + teamId;
const bots = ['first_bot', 'other_bot'];
const scope = (conversationId, uid = 'alice') => ({ teamId, conversationId, uid, generation: 1 });
const computer = 'computer_' + randomUUID();
const presence = 'botHostPresence/' + hash(['owner', computer]);
function fixture() {
  const db = store();
  db.rows.set(team, { state: 'active' });
  for (const uid of ['alice', 'bob', 'owner']) {
    db.rows.set(team + '/members/' + uid, { generation: 1, displayName: uid, role: 'member' });
  }
  for (const [conversation, users] of [
    ['one', ['alice', 'bob']],
    ['two', ['alice']],
  ]) {
    db.rows.set(team + '/conversations/' + conversation, {
      kind: 'group',
      memberUids: [...users, 'owner'],
      participants: [...users.map((uid) => 'user:' + uid), ...bots.map((id) => 'shared_bot:' + id)],
      autoReply: { targets: bots },
    });
  }
  const owner = { uid: 'owner', generation: 1 };
  for (const id of bots) {
    const deployment = 'deploy_' + id;
    db.rows.set(team + '/sharedBots/' + id, {
      identity: {
        schemaVersion: 1,
        teamId,
        sharedBotId: id,
        revision: 1,
        state: 'published',
        maintainer: owner,
        activeDeploymentId: deployment,
        usePolicy: { mode: 'all' },
      },
      name: id,
      grants: [],
      autoReply: { daily: 1 },
    });
    db.rows.set(team + '/deployments/' + deployment, {
      owner,
      sharedBotId: id,
      revision: 1,
      hostSession: 'current',
      hostGeneration: 1,
      hostId: computer,
      enabled: true,
      ready: true,
      onlineUntil: Date.now() + 90_000,
    });
  }
  db.rows.set(presence, { generation: 1, session: 'current', until: Date.now() + 90_000 });
  return db;
}

function open(db, room, changed = () => {}, lost = () => assert.fail('unexpected loss')) {
  const provider = { destination: () => room, subscribe: () => () => {}, permit: () => true };
  return watchRoomAuthority(db, scope(room), provider, changed, lost, () => undefined);
}

test('two conversations share only team reads, process deltas and detach on final release', async (t) => {
  const db = fixture();
  const changes = [0, 0];
  const [a, b] = await Promise.all([open(db, 'one', () => changes[0]++), open(db, 'two', () => changes[1]++)]);
  t.after(() => {
    a.close();
    b.close();
  });
  for (const path of [team, ...['members', 'sharedBots', 'deployments'].map((kind) => team + '/' + kind)]) {
    assert.equal(db.watches.get(path).size, 1);
  }
  assert.equal(db.watches.get(presence).size, 2);
  assert.notEqual(a.host.destination(bots[0]), b.host.destination(bots[0]));
  db.publish(team + '/members/outside', { generation: 1, displayName: 'Outside' });
  assert.ok(a.host.mentionsPerson('@Outside'));
  assert.ok(b.host.mentionsPerson('@Outside'));
  db.publish(team + '/members/outside', undefined);
  assert.equal(a.host.mentionsPerson('@Outside'), false);
  assert.deepEqual(changes, [0, 0]);
  db.publish(team + '/members/bob', { generation: 2, displayName: 'bob' });
  assert.equal(a.host.current(scope('one', 'bob')), false);
  assert.deepEqual(changes, [1, 0]);
  a.close();
  a.close();
  assert.equal(db.watches.get(team).size, 1);
  assert.equal(db.watches.get(presence).size, 1);
  db.publish(team + '/sharedBots/' + bots[0], undefined);
  assert.equal(b.host.canInvite('alice', bots[0]), false);
  assert.equal(b.host.canInvite('alice', bots[1]), true);
  assert.deepEqual(
    b.host.addressees().map((bot) => bot.sharedBotId),
    [bots[1]],
  );
  b.close();
  for (const set of db.watches.values()) assert.equal(set.size, 0);
});

test('team listener loss closes all dependent rooms and a fresh open observes new authority', async (t) => {
  const db = fixture();
  let lost = 0;
  const a = await open(db, 'one', undefined, () => lost++);
  const b = await open(db, 'two', undefined, () => lost++);
  db.watches
    .get(team + '/members')
    .values()
    .next()
    .value.error();
  assert.equal(lost, 2);
  assert.equal(a.host.current(scope('one')), false);
  assert.equal(b.host.current(scope('two')), false);
  for (const set of db.watches.values()) assert.equal(set.size, 0);
  const replacement = await open(db, 'one');
  t.after(replacement.close);
  assert.equal(replacement.host.current(scope('one')), true);
});

test('loss while two rooms are opening rejects both without affecting another database', async (t) => {
  const db = fixture();
  const other = await open(fixture(), 'one');
  t.after(other.close);
  const a = open(db, 'one');
  const b = open(db, 'two');
  db.watches
    .get(team + '/deployments')
    .values()
    .next()
    .value.error();
  await Promise.all([assert.rejects(a, /CALL_ACCESS_LOST/), assert.rejects(b, /CALL_ACCESS_LOST/)]);
  for (const set of db.watches.values()) assert.equal(set.size, 0);
  assert.equal(other.host.current(scope('one')), true);
});

test('a round reads each committed path once and independently reserves a winning quota', async (t) => {
  const db = fixture();
  const { host, close } = await open(db, 'one');
  t.after(close);
  const alice = scope('one');
  const audience = [alice, scope('one', 'bob')];
  const signal = new AbortController().signal;
  const bid = () => host.mayBidMany([...bots, bots[0]], alice, signal, audience);
  assert.deepEqual(await bid(), new Set(bots));
  assert.equal(db.transactions.length, 1);
  const [round] = db.transactions;
  assert.ok(round.readOnly);
  assert.equal(round.reads.length, 12); // team + chat + three members + two Bot triples + shared lease
  assert.equal(new Set(round.reads).size, round.reads.length);
  assert.equal(round.writes.length, 0);
  const publication = team + '/sharedBots/' + bots[0];
  const saved = db.rows.get(publication);
  db.rows.set(publication, { grants: [] });
  assert.deepEqual(await bid(), new Set([bots[1]]));
  db.rows.set(publication, saved);
  const permit = (id) => host.permit(bots[0], alice, id, false, signal, audience);
  assert.deepEqual(await Promise.all([permit('one'), permit('two')]), [true, false]);
  assert.equal(db.transactions.filter((entry) => !entry.readOnly).length, 2);
  assert.equal(db.transactions.flatMap((entry) => entry.writes).length, 1);
  assert.deepEqual(await bid(), new Set([bots[1]]));
  // Committed changes arrive before any listener update.
  db.rows.set(team + '/members/bob', { generation: 2 });
  assert.deepEqual(await bid(), new Set());
  assert.equal(await host.permit(bots[1], alice, 'three', false, signal, audience), false);
  db.rows.set(team + '/members/bob', { generation: 1 });
  db.rows.set(presence, { generation: 2, session: 'replacement', until: Date.now() + 90_000 });
  assert.deepEqual(await bid(), new Set());
  assert.equal(db.transactions.flatMap((entry) => entry.writes).length, 1);
});

test('a listener revocation arriving just after the committed read fences the whole audience', async (t) => {
  const db = fixture();
  const run = db.runTransaction.bind(db);
  db.runTransaction = async (...args) => {
    const result = await run(...args);
    db.publish(team + '/members/bob', { generation: 2 });
    return result;
  };
  const { host, close } = await open(db, 'one');
  t.after(close);
  const alice = scope('one');
  const selected = await host.mayBidMany(bots, alice, new AbortController().signal, [alice, scope('one', 'bob')]);
  assert.deepEqual(selected, new Set());
});

test(
  'Firestore serializes two concurrent winner reservations after a multi-Bot round',
  {
    skip: !/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? ''),
    timeout: 45_000,
  },
  async (t) => {
    const fromFirebase = createRequire(new URL('../../firebase/package.json', import.meta.url));
    const { initializeApp, deleteApp } = fromFirebase('firebase-admin/app');
    const { getFirestore } = fromFirebase('firebase-admin/firestore');
    const app = initializeApp({ projectId: 'demo-lingxi-room' }, randomUUID());
    const db = getFirestore(app);
    t.after(async () => {
      await db.terminate();
      await deleteApp(app);
    });
    const batch = db.batch();
    for (const [path, value] of fixture().rows) batch.set(db.doc(path), value);
    await batch.commit();
    const { host, close } = await open(db, 'one');
    try {
      const alice = scope('one');
      const audience = [alice, scope('one', 'bob')];
      const signal = new AbortController().signal;
      const bid = () => host.mayBidMany(bots, alice, signal, audience);
      assert.deepEqual(await bid(), new Set(bots));
      const permit = (id) => host.permit(bots[0], alice, id, false, signal, audience);
      const outcomes = await Promise.all([permit('one'), permit('two')]);
      assert.equal(outcomes.filter(Boolean).length, 1);
      assert.deepEqual(await bid(), new Set([bots[1]]));
      await db.doc(team + '/members/bob').update({ generation: 2 });
      assert.equal(await host.permit(bots[1], alice, 'three', false, signal, audience), false);
      const counters = await db.collection(team + '/requestQuotas').get();
      assert.equal(counters.size, 1);
      assert.equal(counters.docs[0].data().used, 1);
    } finally {
      close();
    }
  },
);
