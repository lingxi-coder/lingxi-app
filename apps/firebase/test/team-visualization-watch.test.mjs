import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LingxiDataError } from '../src/data-error.mjs';
import { createTeamVisualizations } from '../src/team-visualizations.mjs';
import { createTeamsHandler, teamsHttpRequest } from '../src/teams.mjs';
import { createDatasetChangeWaiter } from '../src/team-visualization-watch.mjs';

function markers(initial = true) {
  let observe, fail, listeners = 0;
  return {
    path: 'datasets/fixture',
    onSnapshot(callback, error) {
      observe = callback;
      fail = error;
      listeners += 1;
      if (initial) callback();
      return () => { listeners -= 1; };
    },
    notify: () => observe(),
    fail: () => fail(new Error('listener ended')),
    listeners: () => listeners,
  };
}

test('a short-lived gateway closes the shared listener only when its last caller exits', async () => {
  const source = markers();
  const wait = createDatasetChangeWaiter({ keepSubscribedMs: 0 });
  const pending = Promise.withResolvers();
  const first = wait(source, [], () => pending.promise);
  await wait(source, [], async () => ({ changed: true }));
  assert.equal(source.listeners(), 1);
  pending.resolve({ changed: true });
  await first;
  assert.equal(source.listeners(), 0);
});

test('a cold snapshot before the authorized read is covered by the first check', async () => {
  const source = markers(false);
  const wait = createDatasetChangeWaiter({ waitMs: 85 });
  let checks = 0;
  const poll = wait(source, [], async () => ({ changed: false, cursors: [String(++checks)] }));
  assert.equal(checks, 0);
  source.notify();
  assert.deepEqual((await poll).cursors, ['1']);
  assert.equal(checks, 1);
});

test('a first marker arriving during a slow initial read still requires a second check', async () => {
  const source = markers(false);
  const wait = createDatasetChangeWaiter({ waitMs: 1000 });
  let checks = 0;
  const poll = wait(source, [], async () => {
    if (++checks === 1) source.notify();
    return { changed: checks > 1, cursors: [String(checks)] };
  });
  assert.deepEqual((await poll).cursors, ['2']);
  assert.equal(checks, 2);
});

test('a terminal marker failure releases all waiters including one still reading', async () => {
  const wait = createDatasetChangeWaiter({ waitMs: 10_000 });
  const source = markers();
  const delayed = Promise.withResolvers();
  const current = { changed: false, cursors: ['authorized'] };
  const end = AbortSignal.timeout(1500);
  const a = wait(source, [], async () => current, end);
  const b = wait(source, [], () => delayed.promise, end);
  await new Promise(resolve => setImmediate(resolve));
  source.fail();
  delayed.resolve(current);
  assert.deepEqual(await Promise.all([a, b]), [current, current]);
  const fresh = { changed: true, cursors: ['new'] };
  assert.equal(await wait(source, [], async () => fresh, end), fresh);
});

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

test('an idle watch makes one check and returns its cursors when the wait runs out', async () => {
  const wait = createDatasetChangeWaiter({ waitMs: 30 });
  const source = markers();
  const starts = [];
  const result = await wait(source, ['old'], async (cursors, version, check) => {
    starts.push({ cursors, version, initial: check.initial });
    return { changed: false, hasMore: false, schemaVersion: 1, cursors: [String(starts.length)] };
  });
  assert.deepEqual(starts, [{ cursors: ['old'], version: undefined, initial: true }]);
  assert.deepEqual(result.cursors, ['1']);
});

test('a client that leaves during the wait gets no response', async () => {
  const wait = createDatasetChangeWaiter({ waitMs: 2_000 });
  const client = new AbortController();
  const checked = Promise.withResolvers();
  const response = wait(markers(), ['old'], async () => {
    checked.resolve();
    return { changed: false, hasMore: false, schemaVersion: 1, cursors: ['1'] };
  }, client.signal);
  await checked.promise;
  client.abort(new Error('client gone'));
  await assert.rejects(response, { message: 'client gone' });
});

test('the Core check deadline aborts a stalled request', async () => {
  const wait = createDatasetChangeWaiter({ initialCheckTimeoutMs: 30 });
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

function gatewayFixture() {
  const viewer = { uid: 'viewer' };
  const team = 'teams/test_team', thread = team + '/conversations/test_channel';
  const message = 'viz_test', version = 'a'.repeat(64);
  const locator = { teamId: 'test_team', conversationId: 'test_channel', generation: 1, message, version };
  const conversation = { kind: 'channel', channelMemberGenerations: { ['user:' + viewer.uid]: 1 }, memberUids: [viewer.uid], participants: ['user:' + viewer.uid] };
  const documents = new Map([
    [team, { state: 'active' }],
    [thread, conversation],
    [team + '/members/' + viewer.uid, { generation: 1 }],
    [thread + '/messages/' + message, { visualization: { reference: { page: message, version }, bindings: [
      { alias: 'report', reference: { kind: 'dataset', dataset: 'test_dataset' }, grant: 'test_grant', mode: 'live' },
    ] } }],
    ['teamVisualizations/' + message + '/versions/' + version, { status: 'active',
      channelReaders: { [viewer.uid]: 1 }, audience: { [viewer.uid]: 1 }, destination: { team: locator.teamId, conversation: locator.conversationId } }],
  ]);
  const ref = path => ({ path, get parent() { return ref(path.slice(0, path.lastIndexOf('/'))); },
    collection: name => ref(path + '/' + name), doc: name => ref(path + '/' + name) });
  const feed = markers();
  let transactions = 0, reads = 0;
  const db = { doc: ref, collection: () => feed, runTransaction(work) {
    transactions += 1;
    return work({ getAll(...paths) {
      reads += paths.length;
      return paths.map(({ path }) => ({ exists: documents.has(path), data: () => documents.get(path) }));
    } });
  } };
  const row = documents.get('teamVisualizations/' + message + '/versions/' + version);
  const binding = documents.get(thread + '/messages/' + message).visualization.bindings[0];
  return { viewer, locator, conversation, row, binding, feed, db, counts: () => ({ transactions, reads }) };
}

test('insert requires an editable dataset, strict create-only fields and an outer operation', async () => {
  const { viewer, locator, db, binding, row } = gatewayFixture();
  const commands = [];
  const api = createTeamVisualizations({ db, bucket: {}, core: async (token, body) => {
    commands.push([token, body]);
    return { reference: { record: 'generated', revision: 1 } };
  } });
  const request = { action: 'insert', value: { qty: 3 }, schemaVersion: 1, partition: 'east' };
  const call = (changes = {}, operation = 'save_1') => api.execute(viewer, 'token', {
    ...locator, alias: 'report', action: 'data', operation: operation ?? undefined, request: { ...request, ...changes },
  });
  await assert.rejects(call(), { code: 'DATA_ACCESS_REQUIRED' });
  binding.mode = 'edit';
  await assert.rejects(call({}, null), { code: 'INVALID_DATA_REQUEST' });
  for (const change of [{ value: {} }, { schemaVersion: 0 }, { partition: '' }, { value: [] }, { archive: false },
    { record: 'chosen' }, { expectedRevision: 0 }, { dataset: 'another' }, { operation: 'nested' }]) {
    await assert.rejects(call(change), { name: 'ZodError' });
  }
  assert.equal(commands.length, 0);
  assert.equal((await call()).reference.record, 'generated');
  const [[token, { operation, command }]] = commands;
  assert.equal(token, 'token');
  assert.equal(operation, 'save_1');
  assert.deepEqual(command, { action: 'visualization', destination: { team: locator.teamId, conversation: locator.conversationId },
    message: locator.message, version: locator.version, alias: 'report', request });
  row.status = 'recalled';
  await assert.rejects(call(), { code: 'DATA_ACCESS_REQUIRED' });
  assert.equal(commands.length, 1);
});

test('a managed grant stays viewable but cannot fall back to direct writes if the Local App is disabled', async () => {
  const { viewer, locator, db, binding, row } = gatewayFixture();
  binding.mode = 'edit';
  row.appActions = { report: 'retired-policy' };
  const api = createTeamVisualizations({ db, bucket: {}, core: async (_token, body) => {
    assert.ok(['read', 'changes'].includes(body.command.request.action));
    return { access: 'edit', canInsert: true, data: { records: [] } };
  } });
  const call = request => api.execute(viewer, 'token', { ...locator, alias: 'report', action: 'data', operation: 'try', request });
  for (const request of [{ action: 'read' }, { action: 'changes', cursors: Array(16).fill('a') }]) {
    assert.deepEqual(await call(request), { access: 'live', canInsert: false, requiresLocalApp: true, data: { records: [] } });
  }
  await assert.rejects(call({ action: 'insert', value: { qty: 1 }, partition: 'east', schemaVersion: 1 }), { code: 'DATA_ACCESS_REQUIRED' });
  await assert.rejects(call({ action: 'patch', changes: { qty: 1 }, record: 'r1', expectedRevision: 1,
    partition: 'east', schemaVersion: 1 }), { code: 'DATA_ACCESS_REQUIRED' });
});

test('the gateway reuses only the initial card authorization and rechecks authority after the marker', async () => {
  const { viewer, locator, conversation, feed, db, counts } = gatewayFixture();
  let coreCalls = 0;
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
    assert.equal(counts().transactions, 1);
    assert.equal(counts().reads, 5);
    conversation.memberUids = [];
    feed.notify();
    await response;
    assert.equal(counts().transactions, 2);
    assert.equal(coreCalls, 1);
  } finally { client.abort(); }
});

test('a later check that misses its deadline hands back the last accepted cursors', async () => {
  const wait = createDatasetChangeWaiter({ waitMs: 2_000, checkTimeoutMs: 30 });
  const source = markers();
  const initial = Promise.withResolvers();
  let later;
  const response = wait(source, ['old'], (_, __, check) => {
    if (check.initial) {
      initial.resolve();
      return { changed: false, hasMore: false, schemaVersion: 1, cursors: ['checked'] };
    }
    later = check.signal;
    return new Promise(() => {});
  });
  await initial.promise;
  source.notify();
  assert.deepEqual(await response, { changed: false, hasMore: false, schemaVersion: 1, cursors: ['checked'] });
  assert.equal(later.aborted, true);
});

test('a check that does not wait keeps the command timeout and the client signal', async () => {
  const { viewer, locator, db } = gatewayFixture();
  const cursors = Array(16).fill('cursor');
  const client = new AbortController();
  let upstream;
  const slow = Promise.withResolvers();
  const api = createTeamVisualizations({ db, bucket: {}, core: async (_token, body, signal) => {
    assert.deepEqual(body.command.request, { action: 'changes', cursors });
    upstream = signal;
    setTimeout(() => slow.resolve({ changed: false, hasMore: false, schemaVersion: 1, cursors }), 4_200);
    return slow.promise;
  } });
  const result = await api.execute(viewer, 'fixture-token', { ...locator, action: 'data', alias: 'report',
    request: { action: 'changes', cursors } }, client.signal);
  assert.deepEqual(result.cursors, cursors);
  assert.equal(upstream, client.signal);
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

test('waiting checks use only the watch route, and the watch route serves only them', async () => {
  const served = [];
  const handler = createTeamsHandler({ verifyToken: async () => ({ uid: 'viewer' }), visualizations: {
    execute: async (_viewer, _token, body) => { served.push(body.request.action); return {}; },
  } });
  const headers = new Headers({ Authorization: 'Bearer fixture-token', 'Content-Type': 'application/json' });
  const send = (path, request) => handler(teamsHttpRequest('https://teams.test' + path, 'POST', headers,
    Buffer.from(JSON.stringify({ action: 'data', request }))));
  const waiting = { action: 'changes', cursors: [], wait: true };
  const status = async (path, request) => (await send(path, request)).status;
  assert.equal(await status('/v1/teams/visualization-watch', waiting), 200);
  assert.equal(await status('/v1/teams/visualizations', { action: 'changes', cursors: [] }), 200);
  assert.equal(await status('/v1/teams/visualizations', { action: 'read' }), 200);
  assert.equal(await status('/v1/teams/visualizations', waiting), 400);
  assert.equal(await status('/v1/teams/visualization-watch', { action: 'changes', cursors: [] }), 400);
  assert.equal(await status('/v1/teams/visualization-watch', { action: 'read' }), 400);
  assert.deepEqual(served, ['changes', 'changes', 'read']);
});

test('a transient snapshot failure gets one fresh authorization and one retry', async () => {
  for (const scenario of ['recovered', 'unavailable', 'revoked', 'cancelled', 'forbidden', 'mismatch']) {
    const { db, viewer, locator, conversation, counts } = gatewayFixture();
    const client = new AbortController();
    let calls = 0;
    const api = createTeamVisualizations({ db, bucket: {}, core: async (_token, body, signal) => {
      calls++;
      assert.equal(body.command.request.action, 'read');
      if (scenario === 'revoked') conversation.memberUids = [];
      if (scenario === 'cancelled') client.abort();
      if (scenario === 'forbidden') throw new LingxiDataError(403, 'DATA_ACCESS_REQUIRED');
      if (scenario === 'mismatch') throw new LingxiDataError(503, 'DATA_CONTRACT_MISMATCH');
      if (calls === 1 || scenario === 'unavailable') throw new LingxiDataError(503, 'DATA_UNAVAILABLE');
      assert.ok(signal instanceof AbortSignal);
      return { cursors: ['fresh'] };
    } });
    const result = api.execute(viewer, 'fixture-token', { ...locator, action: 'data', alias: 'report',
      request: { action: 'read', watch: true } }, client.signal);
    if (scenario === 'recovered') assert.deepEqual(await result, { cursors: ['fresh'] });
    else if (scenario === 'revoked' || scenario === 'forbidden') await assert.rejects(result, { code: 'DATA_ACCESS_REQUIRED' });
    else await assert.rejects(result, { code: scenario === 'mismatch' ? 'DATA_CONTRACT_MISMATCH' : 'DATA_UNAVAILABLE' });
    assert.equal(counts().transactions, ['recovered', 'unavailable', 'revoked'].includes(scenario) ? 2 : 1, scenario);
    assert.equal(calls, ['recovered', 'unavailable'].includes(scenario) ? 2 : 1, scenario);
  }
});

test('channel cards require a recorded reader even for the author and reject re-entry', async () => {
  const { viewer, locator, conversation, row, db } = gatewayFixture();
  Object.assign(row, { channelAuthorUid: viewer.uid, channelGeneration: 1 });
  const api = createTeamVisualizations({ db, bucket: {}, core: async () => assert.fail('unexpected dataset read') });
  const read = () => api.execute(viewer, 'fixture-token', { ...locator, action: 'data', alias: 'report',
    request: { action: 'changes', cursors: Array(16).fill('cursor'), schemaVersion: 1 } }, new AbortController().signal);
  delete row.channelReaders;
  await assert.rejects(read(), { code: 'DATA_ACCESS_REQUIRED' });
  row.channelReaders = { [viewer.uid]: 1 };
  conversation.channelMemberGenerations['user:' + viewer.uid] = 2;
  await assert.rejects(read(), { code: 'DATA_ACCESS_REQUIRED' });
});

test('channel publication preserves each reader admission through delivery', async () => {
  const { visualizationChannelReaders, checkVisualizationChannel } = await import('../src/team-visualization-contract.mjs');
  const thread = { kind: 'channel', participants: ['user:a', 'user:b'], channelMemberGenerations: { 'user:a': 3, 'user:b': 4 } };
  const audience = { a: 1, b: 1 };
  const channelReaders = visualizationChannelReaders(thread, audience);
  assert.deepEqual(channelReaders, { a: 3, b: 4 });
  const row = { audience, channelReaders, channelAuthorUid: 'a', channelGeneration: 3, channelMode: 'chat' };
  checkVisualizationChannel(thread, row);
  thread.channelMemberGenerations['user:b']++;
  assert.throws(() => checkVisualizationChannel(thread, row), { code: 'DATA_SHARE_CHANGED' });
  const task = { channelInputAudience: { channelReaders: [{ uid: 'a', generation: 3 }, { uid: 'b', generation: 4 }] } };
  assert.throws(() => visualizationChannelReaders(thread, audience, task), { code: 'DATA_SHARE_CHANGED' });
});

test('channel cards require an explicit matching admission even for the original author', async () => {
  const { viewer, locator, db, row: publication } = gatewayFixture();
  const api = createTeamVisualizations({ db, bucket: {}, core: async () => ({ ok: true }) });
  const read = () => api.execute(viewer, 'fixture-token', {
    ...locator, action: 'data', alias: 'report', request: { action: 'read' },
  });
  delete publication.channelReaders;
  publication.channelAuthorUid = 'another';
  publication.channelGeneration = 1;
  await assert.rejects(read(), { code: 'DATA_ACCESS_REQUIRED' });
  publication.channelAuthorUid = viewer.uid;
  await assert.rejects(read(), { code: 'DATA_ACCESS_REQUIRED' });
  for (const readers of [null, {}, { another: 1 }, { [viewer.uid]: 2 }, { [viewer.uid]: '1' }]) {
    publication.channelReaders = readers;
    await assert.rejects(read(), { code: 'DATA_ACCESS_REQUIRED' });
  }
  publication.channelReaders = { [viewer.uid]: 1 };
  assert.deepEqual(await read(), { ok: true });
});
