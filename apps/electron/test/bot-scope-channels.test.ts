import assert from 'node:assert/strict';
import test from 'node:test';
import type { MessageSnapshot } from '../../../packages/teams/messages';
import { watchBotChannels, type ScopeChannels } from '../src/renderer/bridge/botScopeChannels';

const identity = { uid: 'owner', teamId: 'team0001', generation: 3 };
const target = { teamId: identity.teamId, teamName: 'Design', sharedBotId: 'shared01' };
const card = {
  sharedBotId: target.sharedBotId, instanceId: 'local', state: 'published',
  maintainer: { uid: identity.uid, generation: identity.generation },
  scope: { localApps: [], datasets: [{ dataset: 'briefs' }, { dataset: 'other' }] },
};
const directory = {
  ...identity, fromCache: false, kind: 'directory', conversations: [{
    id: 'channel1', kind: 'channel', title: 'Weekly', participants: ['user:owner', 'shared_bot:shared01'],
    botScopes: { shared01: { revision: 1, datasets: [{ dataset: 'briefs' }] } },
  }],
};
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(overrides: Record<string, unknown> = {}) {
  const changes: ScopeChannels[] = [];
  const reads: unknown[] = [];
  let snapshot: (value: MessageSnapshot) => void;
  let stopped = 0;
  const host = {
    triageTargets: async (uid: string, id: string) => { reads.push([uid, id]); return [target]; },
    list: async (uid: string) => { reads.push(uid); return { teams: [{ id: identity.teamId, generation: identity.generation }] }; },
    messages: async (uid: string, request: { payload: unknown; action: string }) => {
      reads.push([uid, request.action, request.payload]);
      return { bots: [card] };
    },
    watchMessages(uid: string, scope: unknown, conversationId: string, next: typeof snapshot) {
      reads.push([uid, scope, conversationId]);
      snapshot = next;
      return () => stopped++;
    },
    ...overrides,
  };
  const stop = watchBotChannels(host as never, 'owner', 'local', channels => changes.push(channels));
  return { stop, changes, reads, stopped: () => stopped, emit: (value: unknown) => snapshot(value as MessageSnapshot), state: () => changes.at(-1)! };
}

test('only a verified local publication and a current, shared channel are shown, without reading messages or widening the draft', async () => {
  const f = fixture();
  await tick();
  assert.deepEqual(f.reads, [
    ['owner', 'local'], 'owner', ['owner', 'listSharedBots', { sharedBotId: 'shared01' }],
    ['owner', { teamId: 'team0001', generation: 3 }, ''],
  ]);
  f.emit({ ...directory, uid: 'another' });
  f.emit({ ...directory, teamId: 'elsewhere' });
  f.emit({ ...directory, generation: 2 });
  assert.equal(f.state().status, 'loading');
  f.emit({ ...directory, fromCache: true });
  assert.equal(f.state().status, 'unavailable');
  const channel = directory.conversations[0]!;
  f.emit({ ...directory, conversations: [
    channel, { ...channel, kind: 'group' }, { ...channel, kind: 'bot_dm' }, { ...channel, kind: 'dm' },
    { ...channel, participants: ['user:owner', 'shared_bot:another'] }, { ...channel, participants: ['shared_bot:shared01'] },
  ] });
  assert.deepEqual(f.state().rows, [
    { id: 'team0001/shared01/channel1', team: 'Design', title: 'Weekly', paused: false, publishedDatasets: ['briefs'] },
  ]);
  f.emit({ ...directory, conversations: [{ ...channel, botScopes: { shared01: { datasets: [] } } }] });
  assert.deepEqual(f.state().rows[0]!.publishedDatasets, []);
  f.emit({ ...directory, conversations: Array(50).fill({ ...channel, kind: 'bot_dm' }) });
  assert.ok(f.state().limited);
  assert.deepEqual(f.state().rows, []);
  f.emit(directory);
  f.emit({ ...identity, kind: 'error', error: 'STALE_MEMBERSHIP', fromCache: false });
  assert.equal(f.state().status, 'unavailable');
  assert.deepEqual(f.state().rows, []);
  f.stop();
  assert.equal(f.stopped(), 1);
  const before = f.changes.length;
  f.emit(directory);
  assert.equal(f.changes.length, before);
});

test('no publication, a new owner, a replaced deployment and a failed directory are distinct from an empty channel list', async () => {
  for (const changed of [
    { ...card, instanceId: 'another' }, { ...card, state: 'retired' },
    { ...card, maintainer: { uid: 'else', generation: 3 } }, { ...card, maintainer: { uid: 'owner', generation: 1 } },
  ]) {
    const f = fixture({ messages: async () => ({ bots: [changed] }) });
    await tick();
    f.emit(directory);
    assert.equal(f.state().status, 'unpublished');
    assert.deepEqual(f.state().rows, []);
    f.stop();
  }
  for (const [options, status] of [
    [{ triageTargets: async () => [] }, 'unpublished'],
    [{ list: async () => ({ teams: [] }) }, 'unavailable'],
    [{ messages: async () => { throw new Error('not authorized'); } }, 'unavailable'],
    [{ watchMessages: undefined }, 'unavailable'],
  ] as const) {
    const f = fixture(options);
    await tick();
    assert.equal(f.state().status, status);
    assert.deepEqual(f.state().rows, []);
    f.stop();
  }
  const empty = fixture();
  await tick();
  empty.emit({ ...directory, conversations: [] });
  assert.equal(empty.state().status, 'ready');
  empty.stop();
});

test('a handover signal clears the publication and a late verification cannot restore it', async () => {
  let release!: (result: unknown) => void;
  let call = 0;
  const pending = new Promise(resolve => { release = resolve; });
  const f = fixture({ messages: async () => ++call === 1 ? { bots: [{ ...card, state: 'paused' }] } : call === 2 ? pending : { bots: [] } });
  await tick();
  f.emit(directory);
  assert.equal(f.state().rows[0]!.paused, true);
  const signal = { ...identity, kind: 'signal', fromCache: false, signal: { bots: true } };
  f.emit(signal);
  assert.deepEqual(f.state().rows, []);
  f.emit(signal);
  await tick();
  release({ bots: [card] });
  await tick();
  assert.equal(f.state().status, 'unpublished');
  assert.deepEqual(f.state().rows, []);
  f.stop();
});

test('leaving Scope before publication lookup finishes starts no directory watch', async () => {
  const f = fixture();
  f.stop();
  await tick();
  assert.equal(f.reads.length, 2);
  assert.equal(f.changes.length, 1);
});
