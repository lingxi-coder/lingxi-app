import type { PresenceUpdate, TeamsApi } from '../../../packages/teams';
import { readFileSync } from 'node:fs';
import { PRESENCE_BATCH_SIZE } from '../../../packages/teams/presence-contract';
import assert from 'node:assert/strict';
import { createElement, Profiler } from 'react';
import type { TeamsSnapshot, TeamsWorkspace } from '../../../packages/teams/workspace';
import { loadTeamsModule } from './support/loadTeamsModule';
import { reactTestRenderer, scenario, withDom } from './support/workspacePage';
import { members, team } from './support/fakeTeams';

const { useMemberPresence, useMemberState, useHeartbeat } = loadTeamsModule<typeof import('../../../packages/teams/MemberPresence')>('MemberPresence');
const { ConversationPeople } = loadTeamsModule<typeof import('../../../packages/teams/ConversationPeople')>('ConversationPeople');
const renderer = reactTestRenderer();

scenario('presence cost for two simultaneous member views with stable and changed results', async context => {
  withDom(context);
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const directory = members(...Array.from({ length: 200 }, (_, i) => 'user' + i));
  const people = directory.map(m => ({ kind: 'user' as const, id: m.uid, self: false, name: m.displayName }));
  const snapshot = { uid: 'user0', team: team('team-test'), directory, authority: 1 } as TeamsSnapshot;
  let requests = 0, commits = 0;
  const subscriptions = new Set<() => void>();
  let online = true, first = true, avatars = 0;
  const renderAvatar = () => { avatars++; return null; };
  const api: Pick<TeamsApi, 'watchPresence'> = { watchPresence: ({ ids }, next) => {
    ++requests;
    const push = () => next({ rows: ids.map(uid => ({ uid, online: uid === 'user0' ? first : online })) });
    subscriptions.add(push);
    push();
    return () => { subscriptions.delete(push); };
  } };
  const workspace = { api } as TeamsWorkspace;
  function Panel() {
    const presence = useMemberPresence(workspace, snapshot, true, people);
    return createElement(ConversationPeople, { directory, people, presence, renderAvatar, locale: 'en' });
  }
  // Web and Electron both use createRoot. The legacy renderer does not batch
  // external-store notifications from the same microtask.
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
  let root: ReturnType<typeof renderer.create>;
  await renderer.act(async () => {
    root = renderer.create(createElement(Profiler, { id: 'members', onRender: () => { commits++; } },
      createElement(Panel), createElement(Panel)), { unstable_isConcurrent: true });
  });
  context.after(async () => {
    await renderer.act(async () => root.unmount());
    if (previous) Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', previous);
    else Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  });
  const tick = (ms: number) => renderer.act(async () => { context.mock.timers.tick(ms); });
  commits = 0;
  const renew = async () => {
    await tick(30000);
    await renderer.act(async () => { for (const push of subscriptions) push(); });
  };
  for (let i = 0; i < 3; ++i) await renew();
  const stable = commits;
  commits = 0;
  await tick(86400000);
  assert.equal(commits, 0);
  assert.equal(root.root.findAllByProps({ 'data-presence': 'online' }).length, 400);
  avatars = 0;
  first = false;
  await renew();
  assert.equal(root.root.findAllByProps({ 'data-presence': 'offline' }).length, 2);
  assert.equal(avatars, 0);
  console.log({ singleMemberAvatarCalls: avatars, commits });
  commits = 0;
  online = false;
  await renew();
  console.log({ requests, stable, transitionCommits: commits, rows: directory.length });
  assert.equal(requests, 7);
  assert.equal(stable, 0);
  assert.ok(commits > 0 && commits <= 2);
  assert.equal(avatars, 0);
  assert.equal(root.root.findAllByProps({ 'data-presence': 'offline' }).length, 400);

});

scenario('retry transient subscriptions only, ignore malformed statuses and close on unmount', async context => {
  withDom(context);
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const snapshot = { team: team('team-test'), directory: members('a', 'b', 'c') } as TeamsSnapshot;
  let calls = 0, stopped = 0;
  let send!: (event: PresenceUpdate) => void;
  const api: Pick<TeamsApi, 'watchPresence'> = { watchPresence: (_, next) => {
    ++calls;
    send = next;
    return () => { ++stopped; };
  } };
  const workspace = { api } as TeamsWorkspace;
  function Panel() {
    const value = useMemberPresence(workspace, snapshot, true);
    const a = useMemberState(value, 'a'), b = useMemberState(value, 'b'), c = useMemberState(value, 'c');
    return createElement('div', {}, JSON.stringify([a, b, c]));
  }
  let root: ReturnType<typeof renderer.create>;
  await renderer.act(async () => { root = renderer.create(createElement(Panel)); });
  await renderer.act(async () => send({ rows: [{ uid: 'a', online: null as never }, { uid: 'b', online: 'yes' as never }, { uid: 'c', online: true }] }));
  assert.deepEqual(root.root.findByType('div').children, ['[null,null,"online"]']);
  await renderer.act(async () => send({ error: 'temporary' }));
  assert.deepEqual(root.root.findByType('div').children, ['[null,null,null]']);
  await renderer.act(async () => { context.mock.timers.tick(1001); });
  assert.equal(calls, 2);
  await renderer.act(async () => send({ error: 'denied' }));
  await renderer.act(async () => { context.mock.timers.tick(120000); });
  assert.equal(calls, 2);
  await renderer.act(async () => root.unmount());
  assert.equal(stopped, 2);
});

scenario('a slow heartbeat survives visibility changes without overlapping, then backs off and stops on denial', async context => {
  withDom(context);
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const events = new EventTarget();
  Object.assign(document, { hidden: false, addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events) });
  context.mock.method(Math, 'random', () => 0.5);
  let resolve!: (time: { now: number }) => void;
  const first = new Promise<{ now: number }>(done => { resolve = done; });
  let beats = 0;
  const api = { heartbeat: async () => {
    if (++beats === 1) return first;
    throw new Error(beats === 2 ? 'SERVICE_UNAVAILABLE' : 'INVALID_SESSION');
  } } as TeamsApi;
  function Panel() { useHeartbeat(api); return null; }
  let root: ReturnType<typeof renderer.create>;
  await renderer.act(async () => { root = renderer.create(createElement(Panel)); });
  context.after(() => renderer.act(async () => root.unmount()));
  for (const hidden of [true, false, true, false]) {
    Object.assign(document, { hidden });
    events.dispatchEvent(new Event('visibilitychange'));
  }
  assert.equal(beats, 1);
  await renderer.act(async () => resolve({ now: Date.now() }));
  const tick = (ms: number) => renderer.act(async () => { context.mock.timers.tick(ms); });
  await tick(30000);
  await tick(740);
  assert.equal(beats, 2);
  await tick(300);
  assert.equal(beats, 3);
  await tick(120000);
  assert.equal(beats, 3);
});

scenario('Firestore listener rejects unsafe input, cached and uncommitted snapshots and malformed states', async () => {
  const { watchFirestorePresence } = await import('../../../packages/teams/firestore');
  const events: PresenceUpdate[] = [];
  let publish!: (snapshot: unknown) => void;
  let fail!: (error: { code: string }) => void;
  const sdk = {
    collection: () => 'memberPresence', documentId: () => 'id', query: (...args: unknown[]) => args,
    where: (...args: unknown[]) => args, limit: (size: number) => size,
    onSnapshot(q: unknown, _: unknown, next: typeof publish, reject: typeof fail) {
      assert.deepEqual(q, ['memberPresence', ['id', 'in', ['a', 'b']], 2]);
      publish = next; fail = reject;
      return () => {};
    },
  } as unknown as Parameters<typeof watchFirestorePresence>[0];
  const watch = (ids: string[]) => watchFirestorePresence(sdk, {} as never,
    { teamId: 'team-test', generation: 1, ids }, event => events.push(event));
  assert.throws(() => watch(['bad/path']), /INVALID_INPUT/);
  assert.throws(() => watch(Array(31).fill('a')), /INVALID_INPUT/);
  const stop = watch(['a', 'b']);
  const docs = [{ id: 'a', get: () => true }, { id: 'b', get: () => 100001 }];
  publish({ docs, metadata: { fromCache: true } });
  publish({ docs, metadata: { hasPendingWrites: true } });
  publish({ docs, metadata: {} });
  fail({ code: 'permission-denied' });
  assert.deepEqual(events, [{ unverified: true }, { unverified: true }, { rows: [{ uid: 'a', online: true }] }, { error: 'denied' }]);
  stop();
});

scenario('membership generation, hidden panels and offline transitions cannot reuse old online states', async context => {
  withDom(context);
  const updates: ((event: PresenceUpdate) => void)[] = [];
  let stops = 0;
  const api: Pick<TeamsApi, 'watchPresence'> = { watchPresence: (_, next) => {
    updates.push(next);
    return () => { stops++; };
  } };
  const workspace = { api } as TeamsWorkspace;
  function Panel({ generation, visible, offline }: { generation: number; visible: boolean; offline: boolean }) {
    const snapshot = { uid: 'alice', team: team('team-test', { generation }), directory: members('alice'), offline } as TeamsSnapshot;
    const states = useMemberPresence(workspace, snapshot, visible);
    return createElement('div', {}, useMemberState(states, 'alice') ?? 'unknown');
  }
  const panel = (generation: number, visible = true, offline = false) => createElement(Panel, { generation, visible, offline });
  let root: ReturnType<typeof renderer.create>;
  await renderer.act(async () => { root = renderer.create(panel(1)); });
  const push = (i: number) => renderer.act(async () => updates[i]!({ rows: [{ uid: 'alice', online: true }] }));
  const text = () => root.root.findByType('div').children[0];
  await push(0);
  assert.equal(text(), 'online');
  await renderer.act(async () => root.update(panel(2)));
  await push(0);
  assert.equal(text(), 'unknown');
  await push(1);
  assert.equal(text(), 'online');
  await renderer.act(async () => root.update(panel(2, false)));
  await renderer.act(async () => root.update(panel(2)));
  assert.equal(text(), 'unknown');
  await push(2);
  await renderer.act(async () => root.update(panel(2, true, true)));
  assert.equal(text(), 'unknown');
  await renderer.act(async () => root.unmount());
  assert.equal(stops, 3);
});

scenario('cached snapshots never reset backoff, a confirmed empty page does', async context => {
  withDom(context);
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  context.mock.method(Math, 'random', () => 0);
  const info = context.mock.method(console, 'info', () => {});
  const warn = context.mock.method(console, 'warn', () => {});
  const attempts: number[] = [];
  let send!: (event: PresenceUpdate) => void;
  const api: Pick<TeamsApi, 'watchPresence'> = { watchPresence: (_, next) => {
    attempts.push(Date.now());
    send = next;
    next({ unverified: true });
    return () => {};
  } };
  const snapshot = { team: team('team-test'), directory: members('a') } as TeamsSnapshot;
  function Panel() { useMemberPresence({ api } as TeamsWorkspace, snapshot, true); return null; }
  let root: ReturnType<typeof renderer.create>;
  await renderer.act(async () => { root = renderer.create(createElement(Panel)); });
  context.after(() => renderer.act(async () => root.unmount()));
  const delays = [750, 1500, 3000, 6000, 12000, 24000, 45000, 45000];
  for (const delay of delays) {
    const before = attempts.length;
    await renderer.act(async () => {
      send({ error: 'temporary' });
      context.mock.timers.tick(delay - 1);
      assert.equal(attempts.length, before);
      context.mock.timers.tick(1);
    });
    assert.equal(attempts.length, before + 1);
  }
  assert.equal(info.mock.callCount(), 0);
  assert.equal(warn.mock.callCount(), 1);
  await renderer.act(async () => send({ rows: [] }));
  assert.equal(info.mock.callCount(), 1);
  await renderer.act(async () => { send({ error: 'temporary' }); context.mock.timers.tick(750); });
  assert.equal(attempts.length, delays.length + 2);
  console.log({ retryMs: attempts.slice(1).map((time, i) => time - attempts[i]!) });
});

scenario('batch contract, short hide, long hide, stale callbacks and immediate authority release', async context => {
  withDom(context);
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const events = new EventTarget();
  Object.assign(document, { hidden: false, addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events) });
  const rules = readFileSync(new URL('../../../infra/firebase/firestore.default.rules', import.meta.url), 'utf8');
  const limit = /match \/memberPresence\/\{uid\} \{\s*allow list: if request\.query\.limit <= (\d+)/.exec(rules);
  assert.equal(Number(limit?.[1]), PRESENCE_BATCH_SIZE);
  const batches: number[] = [];
  let stopped = 0;
  const callbacks: ((event: PresenceUpdate) => void)[] = [];
  const api: Pick<TeamsApi, 'watchPresence'> = { watchPresence: ({ ids }, next) => {
    batches.push(ids.length);
    callbacks.push(next);
    return () => { stopped++; };
  } };
  const snapshot = { team: team('team-test'), directory: members(...Array.from({ length: 31 }, (_, i) => 'u' + i)) } as TeamsSnapshot;
  function Panel({ authority }: { authority: number }) {
    const feed = useMemberPresence({ api } as TeamsWorkspace, { ...snapshot, authority }, true);
    return createElement('div', {}, useMemberState(feed, 'u0') ?? 'unknown');
  }
  let root: ReturnType<typeof renderer.create>;
  const text = () => root.root.findByType('div').children[0];
  await renderer.act(async () => { root = renderer.create(createElement(Panel, { authority: 1 })); });
  assert.deepEqual(batches, [30, 1]);
  const push = (index: number) => renderer.act(async () => callbacks[index]!({ rows: [{ uid: 'u0', online: true }] }));
  const hide = (hidden: boolean) => renderer.act(async () => {
    Object.assign(document, { hidden });
    events.dispatchEvent(new Event('visibilitychange'));
  });
  await push(0);
  assert.equal(text(), 'online');
  await hide(true);
  assert.equal(text(), 'unknown');
  await renderer.act(async () => { context.mock.timers.tick(4999); });
  await hide(false);
  assert.equal(text(), 'online');
  assert.equal(stopped, 0);
  await hide(true);
  await renderer.act(async () => { context.mock.timers.tick(5001); });
  assert.equal(stopped, 2);
  await hide(false);
  await push(0);
  assert.equal(text(), 'unknown');
  await push(2);
  assert.equal(text(), 'online');
  await hide(true);
  await renderer.act(async () => root.update(createElement(Panel, { authority: 2 })));
  assert.equal(stopped, 4);
  await hide(false);
  assert.equal(text(), 'unknown');
  await renderer.act(async () => root.unmount());
  assert.equal(stopped, 6);
});

scenario('stable member IDs are not rescanned or resubscribed on unrelated parent renders', async context => {
  withDom(context);
  let scans = 0, watches = 0;
  const people = [{ kind: 'user' as const, get id() { scans++; return 'alice'; }, name: 'Alice' }];
  const snapshot = { team: team('team-test'), directory: members('alice') } as TeamsSnapshot;
  const api: Pick<TeamsApi, 'watchPresence'> = { watchPresence: () => { watches++; return () => {}; } };
  function Panel({ revision }: { revision: number }) {
    useMemberPresence({ api } as TeamsWorkspace, { ...snapshot, loading: revision % 2 === 0 }, true, people);
    return null;
  }
  let root: ReturnType<typeof renderer.create>;
  await renderer.act(async () => { root = renderer.create(createElement(Panel, { revision: 0 })); });
  for (let revision = 1; revision <= 10; revision++) {
    await renderer.act(async () => root.update(createElement(Panel, { revision })));
  }
  assert.deepEqual({ scans, watches }, { scans: 1, watches: 1 });
  await renderer.act(async () => root.unmount());
});

scenario('a stable team reuses batches on reorder, removal and re-addition; updates only scan the changed batch', async context => {
  withDom(context);
  const ids = Array.from({ length: 200 }, (_, i) => 'u' + i);
  let started = 0, stopped = 0, observed = 0, visited = 0;
  const changes = new Map<string, () => void>();
  const api: Pick<TeamsApi, 'watchPresence'> = { watchPresence: ({ ids }, next) => {
    started++;
    observed += ids.length;
    const emit = (changed?: string) => next({ rows: ids.map(uid => ({
      uid, get online() { visited++; return changed !== uid; },
    })) });
    ids.forEach(id => changes.set(id, () => emit(id)));
    emit();
    return () => { stopped++; ids.forEach(id => changes.delete(id)); };
  } };
  const snapshot = { team: team('team-test') } as TeamsSnapshot;
  function Panel({ list }: { list: string[] }) {
    const statuses = useMemberPresence({ api } as TeamsWorkspace, { ...snapshot, directory: members(...list) }, true);
    return createElement('div', {}, useMemberState(statuses, 'u0'));
  }
  let root: ReturnType<typeof renderer.create>;
  const panel = (list: string[]) => createElement(Panel, { list });
  await renderer.act(async () => { root = renderer.create(panel(ids)); });
  await renderer.act(async () => root.update(panel([...ids].reverse().concat(ids[0]!))));
  assert.deepEqual([started, stopped, observed], [7, 0, 200]);
  visited = 0;
  await renderer.act(async () => changes.get('u0')!());
  assert.equal(root.root.findByType('div').children[0], 'offline');
  assert.equal(visited, PRESENCE_BATCH_SIZE);
  await renderer.act(async () => root.update(panel(ids.slice(0, 199))));
  assert.deepEqual([started, stopped, observed], [8, 1, 229]);
  await renderer.act(async () => root.update(panel(ids)));
  assert.deepEqual([started, stopped, observed], [9, 1, 230]);
  assert.equal(root.root.findByType('div').children[0], 'offline');
  await renderer.act(async () => root.unmount());
  assert.equal(started, stopped);
});

scenario('hidden heartbeat results preserve the success deadline, backoff or denial until reauthentication', async context => {
  withDom(context);
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  context.mock.method(Math, 'random', () => 0.5);
  const events = new EventTarget();
  function hide(hidden: boolean) {
    Object.assign(document, { hidden });
    events.dispatchEvent(new Event('visibilitychange'));
  }
  Object.assign(document, { addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events) });
  let calls = 0, finish!: (error?: string) => void;
  const api = { heartbeat: () => new Promise<{ now: number }>((resolve, reject) => {
    calls++;
    finish = error => error ? reject(new Error(error)) : resolve({ now: Date.now() });
  }) } as TeamsApi;
  function Panel({ authority }: { authority: number }) { useHeartbeat(api, undefined, authority); return null; }
  let root: ReturnType<typeof renderer.create>;
  await renderer.act(async () => { root = renderer.create(createElement(Panel, { authority: 1 })); });
  const tick = (ms: number) => renderer.act(async () => { context.mock.timers.tick(ms); });
  const result = async (code?: string) => {
    const before = calls;
    hide(true);
    await renderer.act(async () => finish(code));
    hide(false);
    assert.equal(calls, before);
  };
  await result();
  await tick(29999);
  assert.equal(calls, 1);
  await tick(1);
  await result('SERVICE_UNAVAILABLE');
  await tick(874);
  assert.equal(calls, 2);
  await tick(1);
  assert.equal(calls, 3);
  await result();
  await tick(30000);
  assert.equal(calls, 4);
  await result('INVALID_SESSION');
  await tick(120000);
  assert.equal(calls, 4);
  await renderer.act(async () => root.update(createElement(Panel, { authority: 2 })));
  assert.equal(calls, 5);
  await renderer.act(async () => { finish(); root.unmount(); });
});

scenario('two visible windows share one renewal and hand over without sharing across accounts', async context => {
  withDom(context);
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  context.mock.method(Math, 'random', () => 0.5);
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const tails = new Map<string, Promise<void>>();
  const locks = {
    request(key: string, { signal }: { signal: AbortSignal }, grant: () => Promise<void>) {
      const task = (tails.get(key) ?? Promise.resolve()).then(() => signal.aborted ? undefined : grant());
      tails.set(key, task);
      return task;
    },
  };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks } });
  context.after(() => {
    if (saved) Object.defineProperty(globalThis, 'navigator', saved);
    else Reflect.deleteProperty(globalThis, 'navigator');
  });
  const calls = [0, 0, 0];
  const apis = calls.map((_, i) => ({ inviteProjectId: 'fixture', heartbeat: async () => {
    calls[i]!++; return { now: Date.now() };
  } } as TeamsApi));
  function Panel({ id }: { id: number }) { useHeartbeat(apis[id], id === 2 ? 'bob' : 'alice'); return null; }
  const windows = (ids: number[]) => createElement('div', {}, ids.map(id => createElement(Panel, { key: id, id })));
  let root: ReturnType<typeof renderer.create>;
  await renderer.act(async () => { root = renderer.create(windows([0, 1, 2])); });
  for (let n = 0; n < 3; n++) await renderer.act(async () => { context.mock.timers.tick(30000); });
  assert.deepEqual(calls, [4, 0, 4]);
  await renderer.act(async () => root.update(windows([1, 2])));
  assert.deepEqual(calls, [4, 1, 4]);
  await renderer.act(async () => { context.mock.timers.tick(30000); });
  assert.deepEqual(calls, [4, 2, 5]);
  await renderer.act(async () => root.unmount());
  await Promise.all(tails.values());
});

scenario('reauthentication does not inherit a late rejection from a previous identity epoch', async context => {
  withDom(context);
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  context.mock.method(Math, 'random', () => 0.5);
  let calls = 0, rejectOld!: (error: Error) => void;
  const api = { heartbeat: () => ++calls === 1
    ? new Promise<{ now: number }>((_, reject) => { rejectOld = reject; })
    : Promise.resolve({ now: Date.now() }) } as TeamsApi;
  function Panel({ epoch }: { epoch: number }) { useHeartbeat(api, undefined, epoch); return null; }
  let root: ReturnType<typeof renderer.create>;
  await renderer.act(async () => { root = renderer.create(createElement(Panel, { epoch: 1 })); });
  await renderer.act(async () => root.update(createElement(Panel, { epoch: 2 })));
  assert.equal(calls, 2);
  await renderer.act(async () => rejectOld(new Error('INVALID_SESSION')));
  await renderer.act(async () => { context.mock.timers.tick(30000); });
  assert.equal(calls, 3);
  await renderer.act(async () => root.unmount());
});

function lockFixture(context: Parameters<typeof withDom>[0]) {
  withDom(context);
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  context.mock.method(Math, 'random', () => 0);
  const storage = new Map<string, string>();
  Object.assign(window, { localStorage: { getItem: (k: string) => storage.get(k), removeItem: (k: string) => storage.delete(k),
    setItem: (k: string, v: string) => storage.set(k, v) } });
  const old = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let tail = Promise.resolve();
  const locks = { request(_: string, { signal }: { signal: AbortSignal }, enter: () => Promise<void>) {
    tail = tail.then(() => signal.aborted ? undefined : enter());
    return tail;
  } };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks } });
  context.after(() => {
    if (old) Object.defineProperty(globalThis, 'navigator', old);
    else Reflect.deleteProperty(globalThis, 'navigator');
  });
  return (ms: number) => renderer.act(async () => { context.mock.timers.tick(ms); });
}

async function heartbeatPair(heartbeat: (index: number) => Promise<{ now: number }>) {
  const apis = [0, 1].map(i => ({ heartbeat: () => heartbeat(i) } as TeamsApi));
  function Window({ id }: { id: number }) { useHeartbeat(apis[id], 'member'); return null; }
  const view = (ids: number[]) => createElement('div', {}, ids.map(id => createElement(Window, { key: id, id })));
  let root: ReturnType<typeof renderer.create>;
  await renderer.act(async () => { root = renderer.create(view([0, 1])); });
  return { leave: () => renderer.act(async () => root.update(view([1]))),
    stop: () => renderer.act(async () => root.unmount()) };
}

scenario('two consecutive temporary failures yield to the healthy window inside the lease', async context => {
  const tick = lockFixture(context);
  const calls: number[] = [];
  const pair = await heartbeatPair(async id => {
    calls.push(id);
    if (!id) throw Error('SERVICE_UNAVAILABLE');
    return { now: Date.now() };
  });
  await tick(750);
  assert.deepEqual(calls, [0, 0]);
  await tick(1500);
  assert.deepEqual(calls, [0, 0, 1]);
  await tick(27000);
  assert.deepEqual(calls, [0, 0, 1, 1]);
  await pair.stop();
});

scenario('429 cooldown survives a leader change and missing hints wait a full window', async context => {
  const tick = lockFixture(context);
  let calls = 0;
  const pair = await heartbeatPair(async () => {
    if (++calls === 1) throw Object.assign(Error('RATE_LIMITED'), { retryAfterMs: 22750 });
    if (calls === 2) throw Error('RATE_LIMITED');
    return { now: Date.now() };
  });
  await pair.leave();
  await tick(22749);
  assert.equal(calls, 1);
  await tick(1);
  assert.equal(calls, 2);
  await tick(29999);
  assert.equal(calls, 2);
  await tick(1);
  assert.equal(calls, 3);
  await pair.stop();
});

for (const hangs of [false, true]) scenario('handover waits for a pending heartbeat, bounded even if it hangs: ' + hangs, async context => {
  const tick = lockFixture(context);
  const calls: number[] = [];
  let finish!: () => void;
  const pair = await heartbeatPair(async id => {
    calls.push(id);
    if (!id) await new Promise<void>(resolve => { finish = resolve; });
    return { now: Date.now() };
  });
  await pair.leave();
  await tick(1000);
  assert.deepEqual(calls, [0]);
  if (hangs) await tick(200);
  else {
    await renderer.act(async () => finish());
    await tick(26999);
    assert.deepEqual(calls, [0]);
    await tick(1);
  }
  assert.deepEqual(calls, [0, 1]);
  if (hangs) await renderer.act(async () => finish());
  await pair.stop();
});

scenario('panel replacement reuses all seven listeners and regrouping keeps verified peers until timeout or cache', async context => {
  withDom(context);
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let starts = 0, stops = 0;
  let snapshot!: (event: PresenceUpdate) => void;
  const api: Pick<TeamsApi, 'watchPresence'> = { watchPresence: ({ ids }, next) => {
    starts++;
    if (starts <= 7) next({ rows: ids.map(uid => ({ uid, online: true })) });
    else snapshot = next;
    return () => { stops++; };
  } };
  const ids = Array.from({ length: 200 }, (_, i) => 'u' + String(i).padStart(3, '0'));
  function Panel({ count }: { count: number }) {
    const state = useMemberPresence({ api } as TeamsWorkspace, { uid: ids[0], authority: 1,
      team: team('team-test'), directory: members(...ids.slice(0, count)) } as TeamsSnapshot, true);
    return createElement('div', {}, useMemberState(state, 'u190') ?? 'unknown');
  }
  let root: ReturnType<typeof renderer.create>;
  const view = (key: number, count: number) => createElement(Panel, { key, count });
  const status = () => root.root.findByType('div').children[0];
  await renderer.act(async () => { root = renderer.create(view(1, 200)); });
  await renderer.act(async () => root.update(view(2, 200)));
  assert.deepEqual([starts, stops], [7, 0]);
  await renderer.act(async () => root.update(view(2, 199)));
  assert.deepEqual([starts, stops], [8, 1]);
  assert.equal(status(), 'online');
  await renderer.act(async () => snapshot({ unverified: true }));
  assert.equal(status(), 'unknown');
  await renderer.act(async () => snapshot({ rows: [{ uid: 'u190', online: false }] }));
  await renderer.act(async () => root.update(view(2, 198)));
  assert.equal(status(), 'offline');
  await renderer.act(async () => { context.mock.timers.tick(2000); });
  assert.equal(status(), 'unknown');
  await renderer.act(async () => root.unmount());
  assert.equal(starts, stops);
});

for (const sharedStorage of [true, false]) scenario('persistent 429 hands over after cooldown, storage=' + sharedStorage, async context => {
  const tick = lockFixture(context);
  context.mock.method(performance, 'now', () => Date.now());
  if (!sharedStorage) Reflect.deleteProperty(window, 'localStorage');
  const calls: number[] = [];
  const pair = await heartbeatPair(async id => {
    calls.push(id);
    if (!id) throw Object.assign(Error('RATE_LIMITED'), { status: 429, retryAfterMs: 12500 });
    return { now: Date.now(), renewAfterMs: 40000 };
  });
  await tick(12500);
  await tick(12499);
  assert.deepEqual(calls, [0, 0]);
  await tick(1);
  assert.deepEqual(calls, [0, 0, 1]);
  await tick(36999);
  assert.equal(calls.length, 3);
  await tick(1);
  assert.deepEqual(calls, [0, 0, 1, 1]);
  await pair.stop();
});

scenario('compaction leaves dense batches intact on a fragmented 200-member roster', async context => {
  withDom(context);
  const directory = members(...Array.from({ length: 200 }, (_, i) => 'u' + String(i).padStart(3, '0')));
  const snapshot = { uid: 'u000', team: team('team-test'), directory, authority: 1 } as TeamsSnapshot;
  let reads = 0, active = 0;
  const api: Pick<TeamsApi, 'watchPresence'> = { watchPresence: ({ ids }, next) => {
    ++active; reads += ids.length;
    next({ rows: ids.map(uid => ({ uid, online: true })) });
    return () => { active--; };
  } };
  const workspace = { api } as TeamsWorkspace;
  function Panel({ removed }: { removed: number }) {
    const selected = directory.filter((_, i) => i % 30 || i >= removed * 30);
    useMemberPresence(workspace, { ...snapshot, directory: selected }, true);
    return null;
  }
  let root!: ReturnType<typeof renderer.create>;
  await renderer.act(async () => { root = renderer.create(createElement(Panel, { removed: 0 })); });
  for (const removed of [1,2,3,4,5,6,7,6,5,4]) {
    reads = 0;
    await renderer.act(async () => root.update(createElement(Panel, { removed })));
    assert.ok(active <= 8);
  }
  assert.ok(reads <= 3);
  await renderer.act(async () => root.unmount());
  assert.equal(active, 0);
});

scenario('a Bot projection update does not rebind local human listeners', async context => {
  withDom(context);
  let registrations = 0, releases = 0;
  const subscribe = () => { registrations++; return () => { releases++; }; };
  function Row({ online }: { online: boolean }) {
    useMemberState({ subscribe, get: () => 'online', hostState: () => online ? 'online' : 'offline' }, 'alice');
    return null;
  }
  let root!: ReturnType<typeof renderer.create>;
  await renderer.act(async () => { root = renderer.create(createElement(Row, { online: true })); });
  await renderer.act(async () => root.update(createElement(Row, { online: false })));
  assert.deepEqual([registrations, releases], [1, 0]);
  await renderer.act(async () => root.unmount());
  assert.equal(releases, 1);
});

scenario('slow response and one timeout yield before the last safe renewal margin', async context => {
  const tick = lockFixture(context);
  context.mock.method(performance, 'now', () => Date.now());
  const calls: number[] = [];
  const pair = await heartbeatPair(async id => {
    calls.push(id);
    if (!id) {
      if (calls.length === 1) await new Promise(resolve => setTimeout(resolve, 15000));
      else { await new Promise(resolve => setTimeout(resolve, 20000)); throw Error('SERVICE_UNAVAILABLE'); }
    }
    return { now: Date.now(), renewAfterMs: 40000 };
  });
  await tick(15000);
  await tick(21999);
  assert.deepEqual(calls, [0]);
  await tick(1);
  assert.deepEqual(calls, [0, 0]);
  await tick(20000);
  await tick(751);
  assert.deepEqual(calls, [0, 0, 1]);
  await pair.stop();
});

scenario('a Bot status change in a 200-person panel does not render the avatars again', async context => {
  withDom(context);
  const directory = members(...Array.from({ length: 200 }, (_, i) => 'u' + i));
  const people = directory.map(m => ({ kind: 'user' as const, id: m.uid, self: false, name: m.displayName }));
  const workspace = { api: {} } as TeamsWorkspace;
  let renders = 0;
  const renderAvatar = () => { renders++; return null; };
  function Panel({ online }: { online: boolean }) {
    const rows = [...people.map(x => ({ ...x })), { kind: 'bot' as const, id: 'bot-0001', name: 'Bot', self: false }];
    const snapshot = { uid: 'u0', team: team('team-test'), directory, authority: 1,
      bots: [{ sharedBotId: 'bot-0001', state: 'published', hostOnline: online }] } as unknown as TeamsSnapshot;
    const presence = useMemberPresence(workspace, snapshot, true, rows);
    return createElement(ConversationPeople, { directory, people: rows, presence, locale: 'en', renderAvatar });
  }
  let root!: ReturnType<typeof renderer.create>;
  await renderer.act(async () => { root = renderer.create(createElement(Panel, { online: true })); });
  assert.equal(renders, 201); renders = 0;
  await renderer.act(async () => root.update(createElement(Panel, { online: false })));
  assert.equal(root.root.findAllByProps({ 'data-presence': 'offline' }).length, 1);
  assert.equal(renders, 0);
  await renderer.act(async () => root.unmount());
});

scenario('an external Bot-only status update refreshes its row without rebuilding the roster',async context=>{
  withDom(context);
  const { MemberStatus, useBotNames }=loadTeamsModule<typeof import('../../../packages/teams/MemberPresence')>('MemberPresence');
  const listeners=new Set<()=>void>();
  let snapshot={uid:'u0',authority:1,team:team('team-test'),directory:members('u0'),bots:[
    {sharedBotId:'bot-0001',name:'First',state:'published',hostOnline:true},
    {sharedBotId:'bot-0002',name:'Second',state:'published',hostOnline:true},
  ]} as unknown as TeamsSnapshot;
  let reads=0;
  const workspace={api:{},getSnapshot:()=>{reads++;return snapshot;},subscribe:(cb:()=>void)=>{listeners.add(cb);return ()=>listeners.delete(cb);}} as unknown as TeamsWorkspace;
  let builds=0,previous:TeamsSnapshot['bots']|undefined;
  function Panel(){
    const names=useBotNames(snapshot.bots);
    if(names!==previous){builds++;previous=names;}
    const presence=useMemberPresence(workspace,snapshot,true);
    return createElement('div',null,...names.map(b=>createElement(MemberStatus,{key:b.sharedBotId,presence,locale:'en',bot:true,uid:b.sharedBotId})));
  }
  let root!:ReturnType<typeof renderer.create>;
  await renderer.act(async()=>{root=renderer.create(createElement(Panel));});
  assert.equal(listeners.size,1);
  reads=0;
  for(let i=0;i<100;i++){snapshot={...snapshot};listeners.forEach(cb=>cb());}
  assert.equal(reads,100);
  const positions=new Map(snapshot.bots.map((bot,i)=>[bot.sharedBotId,i] as const));
  const lookup=positions.get.bind(positions);
  snapshot={...snapshot,botIndex:{positions,version:1,changed:[]}};
  listeners.forEach(cb=>cb());
  const touched:string[]=[];
  positions.get=id=>{touched.push(id);return lookup(id);};
  snapshot={...snapshot,botIndex:{positions,version:2,changed:['bot-0001']},
    bots:snapshot.bots.map((b,i)=>i?b:{...b,hostOnline:false})};
  await renderer.act(async()=>listeners.forEach(cb=>cb()));
  assert.equal(root.root.findAllByProps({'data-presence':'offline'}).length,1);
  assert.deepEqual([...new Set(touched)],['bot-0001']);
  await renderer.act(async()=>root.update(createElement(Panel)));
  assert.equal(builds,1);
  await renderer.act(async()=>root.unmount());
  assert.equal(listeners.size,0);
});

scenario('name projection compares a health-only roster at most once',async t=>{
  withDom(t);
  const {useBotNames}=loadTeamsModule<typeof import('../../../packages/teams/MemberPresence')>('MemberPresence');
  let reads=0;
  const cards=(name:string)=>Array.from({length:200},(_,i)=>({sharedBotId:'bot_'+i,get name(){reads++;return name+i;}})) as unknown as TeamsSnapshot['bots'];
  let bots=cards('old'), result: TeamsSnapshot['bots']|undefined;
  function Panel(){result=useBotNames(bots);return null;}
  let root!:ReturnType<typeof renderer.create>;
  await renderer.act(async()=>{root=renderer.create(createElement(Panel));});
  const original=result;
  bots=cards('old');
  await renderer.act(async()=>root.update(createElement(Panel)));
  assert.equal(result,original);
  const once=reads;
  for(let i=0;i<50;i++)await renderer.act(async()=>root.update(createElement(Panel)));
  assert.equal(reads,once);
  bots=cards('renamed');
  await renderer.act(async()=>root.update(createElement(Panel)));
  assert.equal(result,bots);
  await renderer.act(async()=>root.unmount());
});
