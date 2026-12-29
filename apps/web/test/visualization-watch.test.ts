import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readVisualizationWatch, visualizationPageChanged, watchVisualization } from '../../../packages/teams/visualization-watch.js';

const initial = { data: 1, cursors: ['1'], schemaVersion: 1, access: 'live' as const };
const reply = (data: number, schemaVersion = 1) => ({
  data, changed: true, cursors: [String(data)], schemaVersion, access: 'live' as const,
});
const noRetire = (error: Error) => assert.fail(error.message);

test('a disconnected renderer can retire stale rows before reopening under a fresh grant', async () => {
  let interruptions = 0;
  await watchVisualization(initial, new AbortController().signal, async () => { throw new Error('DATA_UNAVAILABLE'); },
    () => assert.fail('stale update'), noRetire, () => { interruptions++; });
  assert.equal(interruptions, 1);
  let denial = '';
  await watchVisualization(initial, new AbortController().signal, async () => { throw new Error('DATA_ACCESS_REQUIRED'); },
    () => assert.fail('revoked update'), error => { denial = error.message; }, () => assert.fail('must not reconnect'));
  assert.equal(denial, 'DATA_ACCESS_REQUIRED');
});

test('a slow alias leaves another alias free to apply successive responses', async () => {
  const slow = new AbortController();
  const fast = new AbortController();
  let release!: (value: unknown) => void;
  const held = new Promise(resolve => { release = resolve; });
  const blocked = watchVisualization(initial, slow.signal, async <R>() => await held as R,
    () => assert.fail('a retired alias advanced its snapshot'), noRetire);
  const seen: number[] = [];
  let revision = 1;
  await watchVisualization(initial, fast.signal, async <R>(request: Record<string, unknown>) => {
    assert.equal(request.action, 'changes');
    assert.deepEqual(request.cursors, [String(revision)]);
    return reply(++revision) as R;
  }, updated => {
    seen.push(updated.data);
    if (updated.data === 3) fast.abort();
  }, noRetire);
  assert.deepEqual(seen, [2, 3]);
  slow.abort();
  release(reply(2));
  await blocked;
});

test('reconnection uses the last accepted cursor and ignores a late pre-disconnect response', async () => {
  const old = new AbortController();
  const next = new AbortController();
  let deliver!: (value: unknown) => void;
  const late = new Promise(resolve => { deliver = resolve; });
  const previous = watchVisualization(initial, old.signal, async <R>() => await late as R,
    () => assert.fail('snapshot from the old subscription'), noRetire);
  old.abort();
  await watchVisualization(initial, next.signal, async <R>(request: Record<string, unknown>) => {
    assert.deepEqual(request.cursors, ['1']);
    assert.equal(request.schemaVersion, 1);
    return reply(3, 2) as R;
  }, snapshot => {
    assert.deepEqual(snapshot.cursors, ['3']);
    assert.equal(snapshot.data, 3);
    assert.equal(snapshot.schemaVersion, 2);
    next.abort();
  }, noRetire);
  deliver(reply(2));
  await previous;
});

test('an expired cursor rebases once under current access and resumes from that checkpoint', async () => {
  const controller = new AbortController();
  const requests: Record<string, unknown>[] = [];
  await watchVisualization(initial, controller.signal, async <R>(request: Record<string, unknown>) => {
    requests.push(request);
    if (requests.length === 1) throw new Error('DATA_BACKFILL_REQUIRED');
    if (requests.length === 2) return reply(4) as R;
    assert.deepEqual(request.cursors, ['4']);
    return reply(5) as R;
  }, snapshot => { if (snapshot.data === 5) controller.abort(); }, noRetire);
  assert.deepEqual(requests.map(request => request.action), ['changes', 'read', 'changes']);
});

test('denial retires the card and suppresses a sibling snapshot already in flight', async () => {
  for (const code of ['DATA_ACCESS_REQUIRED', 'STALE_MEMBERSHIP', 'INVALID_DATA_REQUEST',
    'MEMBERSHIP_REQUIRED', 'STALE_CHANNEL_MEMBERSHIP', 'CONVERSATION_REQUIRED', 'LIVE_GRANT_CHANGED', 'NOT_LIVE_DATASET']) {
    const controller = new AbortController();
    let finish!: (value: unknown) => void;
    const inFlight = new Promise(resolve => { finish = resolve; });
    const sibling = watchVisualization(initial, controller.signal, async <R>() => await inFlight as R,
      () => assert.fail('a late response reached a retired card'), noRetire);
    let failure: string | undefined;
    await watchVisualization(initial, controller.signal, async () => { throw new Error(code); },
      () => assert.fail('revocation produced data'), error => {
        failure = error.message;
        controller.abort();
      });
    finish(reply(2));
    await sibling;
    assert.equal(failure, code);
  }
});

test('a retryable gateway failure preserves the checkpoint until a response is accepted', async () => {
  const controller = new AbortController();
  const watchdog = setTimeout(() => controller.abort(), 2_000);
  let tries = 0;
  let revision = 0;
  try {
    await watchVisualization(initial, controller.signal, async <R>(request: Record<string, unknown>) => {
      assert.equal(request.action, 'changes');
      assert.deepEqual(request.cursors, ['1']);
      if (++tries === 1) throw new Error('DATA_UNAVAILABLE');
      return reply(2) as R;
    }, updated => {
      revision = updated.data;
      controller.abort();
    }, noRetire);
    assert.equal(tries, 2);
    assert.equal(revision, 2);
  } finally { clearTimeout(watchdog); }
});

test('a first read recovers from 503 within the original watch', async () => {
  const controller = new AbortController();
  const watchdog = setTimeout(() => controller.abort(), 2_000);
  let reads = 0;
  try {
    const result = await readVisualizationWatch(async <R>(request: Record<string, unknown>) => {
      assert.deepEqual(request, { action: 'read', watch: true });
      if (++reads === 1) throw new Error('DATA_UNAVAILABLE');
      return initial as R;
    }, controller.signal);
    assert.equal(reads, 2);
    assert.equal(result.data, 1);
  } finally { clearTimeout(watchdog); }
});

test('a denied first read stops and an unregistered alias drops an in-flight snapshot', async () => {
  const controller = new AbortController();
  let reads = 0;
  await assert.rejects(readVisualizationWatch(async () => {
    reads += 1;
    throw new Error('DATA_ACCESS_REQUIRED');
  }, controller.signal), { message: 'DATA_ACCESS_REQUIRED' });
  assert.equal(reads, 1);

  let deliver!: (value: unknown) => void;
  const pending = new Promise(resolve => { deliver = resolve; });
  const result = readVisualizationWatch(async <R>() => await pending as R, controller.signal);
  controller.abort();
  deliver(initial);
  await assert.rejects(result, { name: 'AbortError' });
});

test('cursor progress and resealed pagination do not repaint an unchanged version', async () => {
  const controller = new AbortController();
  const atStart = { ...initial, pageVersion: 'page-1', data: { records: [1], cursor: 'opaque-1' } };
  const received: string[] = [];
  let calls = 0;
  let last = atStart;
  await watchVisualization(atStart, controller.signal, async <R>(request: Record<string, unknown>) => {
    if (++calls === 1) {
      return { ...atStart, changed: true, cursors: ['2'], data: { records: [1], cursor: 'opaque-2' } } as R;
    }
    if (calls === 2) {
      assert.deepEqual(request.cursors, ['2']);
      return { changed: false, hasMore: true, cursors: ['3'], schemaVersion: 1 } as R;
    }
    assert.deepEqual(request.cursors, ['3']);
    return { ...atStart, changed: true, pageVersion: 'page-2', cursors: ['4'], data: { records: [2], cursor: 'opaque-3' } } as R;
  }, current => {
    if (visualizationPageChanged(last, current)) received.push(current.data.cursor);
    last = current as typeof atStart;
    if (calls === 3) controller.abort();
  }, noRetire);
  assert.deepEqual(received, ['opaque-3']);
});

test('cursors refused after a grant change re-read under the current grant instead of retiring', async () => {
  const controller = new AbortController();
  const requests: Record<string, unknown>[] = [];
  await watchVisualization(initial, controller.signal, async <R>(request: Record<string, unknown>) => {
    requests.push(request);
    if (requests.length === 1) throw new Error('INVALID_DATA_REQUEST');
    if (requests.length === 2) return reply(4) as R;
    assert.deepEqual(request.cursors, ['4']);
    return reply(5) as R;
  }, snapshot => { if (snapshot.data === 5) controller.abort(); }, noRetire);
  assert.deepEqual(requests.map(request => request.action), ['changes', 'read', 'changes']);
});

test('a new schema version on an unchanged page re-reads instead of retrying the same cursors', async () => {
  const controller = new AbortController();
  const requests: Record<string, unknown>[] = [];
  await watchVisualization(initial, controller.signal, async <R>(request: Record<string, unknown>) => {
    requests.push(request);
    if (requests.length === 1) return { changed: false, hasMore: false, cursors: ['2'], schemaVersion: 2 } as R;
    return reply(3, 2) as R;
  }, snapshot => {
    assert.equal(snapshot.schemaVersion, 2);
    controller.abort();
  }, noRetire);
  assert.deepEqual(requests.map(request => request.action), ['changes', 'read']);
});

test('a live provider table is permanently unsupported even with a live sharing grant', async () => {
  let calls = 0;
  await assert.rejects(readVisualizationWatch(async () => {
    calls++;
    throw new Error('LIVE_DATASET');
  }, AbortSignal.timeout(1000)), /LIVE_DATASET/u);
  assert.equal(calls, 1);
});
