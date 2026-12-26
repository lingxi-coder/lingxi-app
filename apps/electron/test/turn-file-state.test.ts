import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { GitApi, GitResult } from '../src/shared/git';
import { turnFileState } from '../src/renderer/model/turnFileState';

const scope = { projectPath: '/project', sessionId: 'session' };
const key = { snapshot: 'b8b00575-1199-41ae-a48b-63bb944c878d', ids: ['a', 'b'] };
const undo = { turnAction: 'undo' } as const;
const redo = { turnAction: 'redo' } as const;
function api(request: GitApi['request']): GitApi {
  return { request, onChanged: () => () => {} };
}

test('concurrent remounts share only identical in-flight keys and batch by session within limits', async () => {
  const batches: number[] = [];
  const git = api(async (_, request) => {
    if (request.kind === 'turnFileStates') {
      batches.push(request.entries.length);
      return { turnStates: request.entries.map(() => undo) };
    }
    assert.ok(request.kind === 'turnFiles' && request.action === 'state');
    batches.push(1);
    return undo;
  });
  const first = turnFileState(git, scope, key);
  assert.equal(first, turnFileState(git, { ...scope }, structuredClone(key)));
  const reads = Array.from({ length: 17 }, (_, index) => turnFileState(git, scope, { ...key, ids: [String(index)] }));
  const other = turnFileState(git, { ...scope, sessionId: 'other' }, key);
  assert.deepEqual(await Promise.all([first, ...reads, other]), Array(19).fill(undo));
  assert.deepEqual(batches, [16, 2, 1]);
  assert.notEqual(first, turnFileState(git, scope, key));
});

test('lost replies and direction conflicts only re-read state and propagate partial paths', async () => {
  for (const expected of [redo, { turnAction: 'partial', paths: ['recover'] }, { turnAction: 'unavailable' }, undo]) {
    const sent: string[] = [];
    const git = api(async (_, request) => {
      if (request.kind !== 'turnFiles') throw new Error();
      sent.push(request.action);
      if (request.action === 'state') return expected as GitResult;
      if (expected === redo) throw new Error('lost reply');
      return { turnAction: 'conflict' };
    });
    assert.deepEqual(await turnFileState(git, scope, key, '1', 'undo'), expected);
    assert.deepEqual(sent, ['undo', 'state']);
  }
});

test('a superseded read and a remount follow a pending write even if old state arrives later', async () => {
  let old!: (state: GitResult) => void;
  let finish!: (state: GitResult) => void;
  const git = api(async (_, request) => new Promise<GitResult>(resolve => {
    if (request.kind === 'turnFiles' && request.action === 'state') old = resolve;
    else finish = resolve;
  }));
  const read = turnFileState(git, scope, key);
  await Promise.resolve();
  const write = turnFileState(git, scope, key, undefined, 'undo');
  assert.equal(turnFileState(git, scope, key), write);
  assert.equal(turnFileState(git, scope, key, undefined, 'undo'), write);
  finish(redo);
  assert.deepEqual(await write, redo);
  old(undo);
  assert.deepEqual(await read, redo);
});

test('a new completed turn invalidates an in-flight state query for an evicted snapshot', async () => {
  let prior!: (state: GitResult) => void;
  let requests = 0;
  const git = api(async () => ++requests === 1
    ? new Promise<GitResult>(resolve => { prior = resolve; }) : { turnAction: 'unavailable' });
  const read = turnFileState(git, scope, key, 'previous');
  await Promise.resolve();
  const refresh = turnFileState(git, scope, key, 'latest');
  prior(undo);
  assert.deepEqual(await read, { turnAction: 'unavailable' });
  assert.deepEqual(await refresh, { turnAction: 'unavailable' });
  assert.equal(requests, 2);
});

test('batching splits on UTF-8 bytes or ID count even with fewer than 16 cards', async () => {
  for (const ids of [Array(2049).fill('a'), Array(257).fill('汉'.repeat(170) + '!!')]) {
    let singles = 0;
    const git = api(async (_, request) => {
      assert.equal(request.kind, 'turnFiles');
      singles++;
      return undo;
    });
    const reads = ['a', 'b'].map(id => turnFileState(git, scope, { ...key, ids: [id, ...ids] }));
    assert.deepEqual(await Promise.all(reads), [undo, undo]);
    assert.equal(singles, 2);
  }
});
