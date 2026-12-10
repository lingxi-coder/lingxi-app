import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTeamVisualizations } from '../src/team-visualizations.mjs';
import { createTeamsHandler, teamsHttpRequest } from '../src/teams.mjs';
import { createDatasetChangeWaiter } from '../src/team-visualization-watch.mjs';

function markers() {
  let observe, listeners = 0;
  return {
    path: 'datasets/fixture',
    onSnapshot(callback) {
      observe = callback;
      listeners += 1;
      return () => { listeners -= 1; };
    },
    notify: () => observe(),
    listeners: () => listeners,
  };
}

test('Dataset markers wake Core without exposing unprojected events', async () => {
  const waitForDatasetChanges = createDatasetChangeWaiter();
  const source = markers();
  const checks = [];
  let projectedChange = false;
  let answered = false;
  const read = waitForDatasetChanges(source, ['start'], async cursors => {
    checks.push(cursors);
    return { cursors: [String(checks.length)], schemaVersion: 1, hasMore: false, changed: projectedChange };
  }).then(value => { answered = true; return value; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(checks.length, 1);
  source.notify();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(checks.length, 2);
  assert.equal(answered, false);
  projectedChange = true;
  source.notify();
  assert.equal((await read).changed, true);
  assert.equal(source.listeners(), 1);
  assert.deepEqual(checks, [['start'], ['1'], ['2']]);
});

test('Dataset watch stops checking a viewer on revocation and disconnect', async () => {
  for (const disconnect of [false, true]) {
    const waitForDatasetChanges = createDatasetChangeWaiter();
    const source = markers();
    const client = new AbortController();
    let calls = 0;
    const waiting = waitForDatasetChanges(source, [], async () => {
      if (++calls > 1) throw new Error('DATA_ACCESS_REQUIRED');
      return { cursors: ['initial'], schemaVersion: 1, changed: false };
    }, client.signal);
    await new Promise(resolve => setImmediate(resolve));
    if (disconnect) client.abort();
    else source.notify();
    await assert.rejects(waiting, disconnect ? { name: 'AbortError' } : { message: 'DATA_ACCESS_REQUIRED' });
    assert.equal(source.listeners(), 1);
  }
});


test('overlapping viewers share a marker listener and keep their own grants and cursors', async () => {
  const source = markers();
  const waitForDatasetChanges = createDatasetChangeWaiter();
  const cancelled = new AbortController();
  let updated = false;
  const makeCheck = expected => async cursors => {
    assert.deepEqual(cursors, [expected]);
    return { cursors, changed: updated, schemaVersion: 1 };
  };
  const first = waitForDatasetChanges(source, ['first'], makeCheck('first'), cancelled.signal);
  const second = waitForDatasetChanges(source, ['second'], makeCheck('second'));
  assert.equal(source.listeners(), 1);
  cancelled.abort();
  await assert.rejects(first, { name: 'AbortError' });
  updated = true;
  source.notify();
  assert.deepEqual((await second).cursors, ['second']);
  assert.equal(source.listeners(), 1);
});

test('a resumed watch returns the authorized page and checkpoint in the same response', async () => {
  const wait = createDatasetChangeWaiter();
  const source = markers();
  const projected = { changed: true, hasMore: false, schemaVersion: 2, cursors: ['through-change'],
    data: { records: [{ value: { quantity: 3 } }] }, access: 'live' };
  let checked = 0;
  const watching = wait(source, ['last-delivered'], async (cursors, schemaVersion) => {
    assert.equal(schemaVersion, 1);
    if (++checked === 1) {
      assert.deepEqual(cursors, ['last-delivered']);
      return { changed: false, hasMore: false, cursors: ['checked'], schemaVersion: 1 };
    }
    assert.deepEqual(cursors, ['checked']);
    return projected;
  }, undefined, 1);
  await new Promise(resolve => setImmediate(resolve));
  source.notify();
  assert.equal(await watching, projected);
  assert.equal(checked, 2);
});

test('a disconnected viewer cannot receive an in-flight snapshot and a second viewer still can', async () => {
  const wait = createDatasetChangeWaiter();
  const source = markers();
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const snapshot = { changed: true, cursors: ['current'], schemaVersion: 1, data: { records: [] } };
  const disconnected = wait(source, ['old'], async (_, __, check) => {
    started.resolve(check.signal);
    return pending.promise;
  }, controller.signal);
  const rejected = assert.rejects(disconnected, { name: 'AbortError' });
  const upstream = await started.promise;
  controller.abort();
  await rejected;
  assert.equal(upstream.aborted, true);
  assert.equal(await wait(source, ['other'], async () => snapshot), snapshot);
  pending.resolve(snapshot);
});

test('an idle watch uses one initial and one deadline authorization check', async () => {
  const wait = createDatasetChangeWaiter({ waitMs: 30 });
  const source = markers();
  const starts = [];
  const result = await wait(source, ['old'], async (cursors, version, check) => {
    starts.push({ cursors, version, initial: check.initial });
    return { changed: false, hasMore: false, schemaVersion: 1, cursors: [String(starts.length)] };
  });
  assert.deepEqual(starts, [
    { cursors: ['old'], version: undefined, initial: true },
    { cursors: ['1'], version: 1, initial: false },
  ]);
  assert.deepEqual(result.cursors, ['2']);
});

test('the Core check deadline aborts a stalled request', async () => {
  const wait = createDatasetChangeWaiter({ checkTimeoutMs: 30 });
  let upstream;
  await assert.rejects(wait(markers(), [], (_, __, check) => {
    upstream = check.signal;
    return new Promise(() => {});
  }), { status: 503, code: 'DATA_UNAVAILABLE' });
  assert.equal(upstream.aborted, true);
});

test('a visible update following repeated irrelevant markers is checked before the wait expires', { timeout: 1_200 }, async () => {
  const wait = createDatasetChangeWaiter({ waitMs: 2_000, minWakeIntervalMs: 10 });
  const source = markers();
  const checked = Array.from({ length: 6 }, () => Promise.withResolvers());
  let calls = 0;
  let visible = false;
  const response = wait(source, ['initial'], async () => {
    const call = calls++;
    checked[call].resolve();
    return { changed: visible, hasMore: false, schemaVersion: 1, cursors: [String(call)] };
  });
  await checked[0].promise;
  for (let index = 1; index < 5; index += 1) {
    source.notify();
    await checked[index].promise;
  }
  visible = true;
  for (let index = 0; index < 10; index += 1) source.notify();
  assert.equal((await response).changed, true);
  assert.equal(calls, 6);
});

test('the gateway reuses only the initial card authorization and rechecks authority after the marker', async () => {
  const viewer = { uid: 'viewer' };
  const team = 'teams/test_team', thread = team + '/conversations/test_channel';
  const message = 'viz_test', version = 'a'.repeat(64);
  const locator = { teamId: 'test_team', conversationId: 'test_channel', generation: 1, message, version };
  const conversation = { kind: 'channel', memberUids: [viewer.uid], participants: ['user:' + viewer.uid] };
  const documents = new Map([
    [team, { state: 'active' }],
    [thread, conversation],
    [team + '/members/' + viewer.uid, { generation: 1 }],
    [thread + '/messages/' + message, { visualization: { reference: { page: message, version }, bindings: [
      { alias: 'report', reference: { kind: 'dataset', dataset: 'test_dataset' }, grant: 'test_grant', mode: 'live' },
    ] } }],
    ['teamVisualizations/' + message + '/versions/' + version, { status: 'active',
      audience: { [viewer.uid]: 1 }, destination: { team: locator.teamId, conversation: locator.conversationId } }],
  ]);
  const ref = path => ({ path, get parent() { return ref(path.slice(0, path.lastIndexOf('/'))); },
    collection: name => ref(path + '/' + name), doc: name => ref(path + '/' + name) });
  const feed = markers();
  let transactions = 0, reads = 0, coreCalls = 0;
  const db = { doc: ref, collection: () => feed, runTransaction(work) {
    transactions += 1;
    return work({ getAll(...paths) {
      reads += paths.length;
      return paths.map(({ path }) => ({ exists: documents.has(path), data: () => documents.get(path) }));
    } });
  } };
  const first = Promise.withResolvers();
  const cursors = Array(16).fill('cursor');
  const api = createTeamVisualizations({ db, bucket: {}, core: async (_token, body, signal) => {
    coreCalls += 1;
    assert.deepEqual(body.command.request, { action: 'changes', cursors, schemaVersion: 1 });
    assert.ok(signal instanceof AbortSignal);
    first.resolve();
    return { changed: false, hasMore: false, schemaVersion: 1, cursors };
  } });
  const client = new AbortController();
  const response = assert.rejects(api.execute(viewer, 'fixture-token', { ...locator, action: 'data', alias: 'report',
    request: { action: 'changes', wait: true, cursors, schemaVersion: 1 } }, client.signal),
  { code: 'DATA_ACCESS_REQUIRED' });
  try {
    await first.promise;
    assert.equal(transactions, 1);
    assert.equal(reads, 5);
    conversation.memberUids = [];
    feed.notify();
    await response;
    assert.equal(transactions, 2);
    assert.equal(coreCalls, 1);
  } finally { client.abort(); }
});

test('the Teams HTTP adapter passes visualization disconnects to the handler', async () => {
  const client = new AbortController();
  const started = Promise.withResolvers();
  const handler = createTeamsHandler({ verifyToken: async () => ({ uid: 'viewer' }), visualizations: {
    execute: async (_viewer, _token, _body, signal) => {
      started.resolve(signal);
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  } });
  const headers = new Headers({ Authorization: 'Bearer fixture-token', 'Content-Type': 'application/json' });
  const request = teamsHttpRequest('https://teams.test/v1/teams/visualizations', 'POST', headers, Buffer.from('{}'), client.signal);
  const response = handler(request);
  const upstream = await started.promise;
  client.abort();
  assert.equal(upstream.aborted, true);
  assert.equal((await response).status, 499);
});
