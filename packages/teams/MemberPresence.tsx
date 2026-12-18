import { PRESENCE_BATCH_SIZE } from './presence-contract.js';
import { memo, useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { PresenceScope, PresenceUpdate, TeamsApi } from './index';
import type { Identity, TeamsSnapshot, TeamsWorkspace } from './workspace';
import { useTeamsText } from './i18n';

type State = 'online' | 'offline' | undefined;
export interface Presence {
  subscribeHost?(id: string, notify: () => void): () => void;
  hostState(id: string): State;
  get(uid: string): 'online' | 'offline' | undefined;
  subscribe(uid: string, notify: () => void): () => void;
}
const heartbeatMs = 30000;
const hiddenGraceMs = 5000;
// Never join a renewal from a previous authenticated session.
const pending = new WeakMap<TeamsApi, { scope: string; job: Promise<{ renewAfterMs?: number; now: number }> }>();

function renew(api: TeamsApi, scope: string) {
  const previous = pending.get(api);
  if (previous?.scope === scope) return previous.job;
  const job = api.heartbeat!().finally(() => {
    if (pending.get(api)?.job === job) pending.delete(api);
  });
  pending.set(api, { scope, job });
  return job;
}

function retryDelay(failures: number) {
  return Math.min(60000, 1000 * 2 ** Math.min(failures, 6)) * (0.75 + Math.random() / 4);
}

// One visible window renews per origin, Firebase project and account. Closing
// or hiding the leader releases its Web Lock to the next waiting window.
// Browsers without Web Locks retain per-window renewal and server deduplication.
export function useHeartbeat(api?: TeamsApi, uid?: string, authority?: number) {
  useEffect(() => {
    if (!api?.heartbeat) return;
    const scope = JSON.stringify([uid, authority]);
    const key = uid && JSON.stringify(['teams-heartbeat', api.inviteProjectId, uid]);
    let closed = false, leader = false, denied = false, locked = false;
    let safeUntil = 0;
    let failures = 0, due = 0, timer: ReturnType<typeof setTimeout>;
    let ticket: AbortController | undefined;
    let flight: Promise<void> | undefined;

    // Only a departing lock owner writes a short-lived scheduling hint. Never
    // use storage as proof of presence, authority or a successful request.
    function handoff(write: boolean) {
      if (!key) return;
      try {
        const storage = window.localStorage;
        if (write) {
          if (due > Date.now()) storage.setItem(key, String(due));
          return;
        }
        const next = Number(storage.getItem(key));
        storage.removeItem(key);
        if (next > Date.now() && next <= Date.now() + 61000) due = Math.max(due, next);
      } catch { /* Storage may be unavailable. Web Locks still serialize owners. */ }
    }
    function release() {
      clearTimeout(timer);
      leader = false;
      ticket?.abort();
      ticket = undefined;
    }
    function schedule() {
      if (closed || !leader || flight || document.hidden || denied) return;
      clearTimeout(timer);
      const remaining = due - Date.now();
      if (remaining > 0) timer = setTimeout(beat, remaining);
      else beat();
    }
    function beat() {
      if (closed || !leader || document.hidden || flight) return;
      let yieldLock = false, cooling = false;
      const started = performance.now();
      flight = renew(api!, scope).then(result => {
        if (failures && !closed) console.info('Teams heartbeat recovered');
        failures = 0;
        const delay = result?.renewAfterMs;
        const interval = delay && delay >= 1000 && delay <= 45000 ? delay : heartbeatMs;
        const elapsed = delay ? Math.ceil(performance.now() - started) : 0;
        safeUntil = started + interval + 50000;
        due = Date.now() + Math.max(1000, interval - elapsed + Math.round((Math.random() - 0.5) * 6000));
      }, (error: unknown) => {
        const code = error instanceof Error ? error.message : '';
        const { status, retryAfterMs } = (error ?? {}) as { status?: number; retryAfterMs?: number };
        denied = /INVALID_SESSION|UNAUTHENTICATED|MEMBERSHIP_REQUIRED|PERMISSION_DENIED|INVALID_INPUT/.test(code)
          || status === 401 || status === 403;
        if (!failures && !closed) console.warn('Teams heartbeat unavailable', denied ? 'denied' : 'temporary');
        if (denied) return;
        if (status === 429 || code === 'RATE_LIMITED') {
          const wait = retryAfterMs && Number.isFinite(retryAfterMs) && retryAfterMs > 0
            ? Math.min(retryAfterMs, 60000) : heartbeatMs;
          due = Date.now() + wait + Math.floor(Math.random() * 1000);
          cooling = true;
          failures++;
          yieldLock = locked && failures >= 2;
          return;
        }
        due = Date.now() + retryDelay(failures++);
        // Reserve a full request and handover margin for the next leader.
        yieldLock = locked && (failures >= 2 || (safeUntil > 0 && safeUntil - performance.now() < 45000));
      }).finally(() => {
        flight = undefined;
        if (closed) return;
        if (denied) return release();
        if (yieldLock && leader) {
          // Give another visible window priority. A lone window rejoins
          // after backoff; repeated failures never monopolize the lock.
          const handOver = () => {
            release();
            if (!document.hidden) timer = setTimeout(visibility, Math.max(1, due - Date.now()));
          };
          // Storage can be disabled. In that case also respect the cooldown
          // before voluntarily letting the next window send its first beat.
          if (cooling && due > Date.now()) timer = setTimeout(handOver, due - Date.now());
          else handOver();
        } else schedule();
      });
    }
    function visibility() {
      if (document.hidden || denied || closed) return release();
      if (ticket) return;
      ticket = new AbortController();
      const { signal } = ticket;
      function lead(shared: boolean) {
        if (signal.aborted) return;
        locked = shared;
        leader = true;
        if (shared) handoff(false);
        schedule();
      }
      async function acquire() {
        if (!key || typeof navigator === 'undefined' || !navigator.locks) return lead(false);
        await navigator.locks.request(key, { signal }, () => new Promise<void>(resolve => {
          if (signal.aborted) return resolve();
          signal.addEventListener('abort', () => {
            let settled = false, timeout: ReturnType<typeof setTimeout>;
            function finish() {
              if (settled) return;
              settled = true;
              clearTimeout(timeout);
              handoff(true);
              resolve();
            }
            if (!flight) return finish();
            // A slow or suspended tab must not block the successor forever.
            timeout = setTimeout(finish, 1200);
            void flight.then(finish, finish);
          }, { once: true });
          lead(true);
        }));
      }
      void acquire().catch(() => lead(false));
    }
    document.addEventListener('visibilitychange', visibility);
    visibility();
    return () => {
      closed = true;
      document.removeEventListener('visibilitychange', visibility);
      release();
    };
  }, [api, uid, authority]);
}

type Row = { uid: string; online: boolean };
type Publish = (uid: string, state: State) => void;
type Batch = { ids: string[]; stop(): void; rows: Row[]; expiry?: ReturnType<typeof setTimeout> };
const feeds = new WeakMap<TeamsApi, Map<string, ReturnType<typeof createFeed>>>();

function listen(api: TeamsApi, scope: PresenceScope, receive: (rows: Row[]) => void) {
  let stop: (() => void) | undefined, timer: ReturnType<typeof setTimeout>, failures = 0, revision = 0;
  function release() {
    const unsubscribe = stop;
    stop = undefined;
    unsubscribe?.();
  }
  function start() {
    const token = ++revision;
    const next = (update: PresenceUpdate) => {
      if (token !== revision) return;
      // A cache event clears stale UI without confirming recovery.
      if ('unverified' in update) { receive([]); return; }
      if ('rows' in update) {
        if (failures) console.info('Teams presence subscription recovered');
        failures = 0;
        receive(update.rows);
        return;
      }
      ++revision;
      release();
      receive([]);
      if (!failures) console.warn('Teams presence subscription unavailable', update.error);
      if (update.error === 'temporary') timer = setTimeout(start, retryDelay(failures++));
    };
    try {
      stop = api.watchPresence!(scope, next);
      if (token !== revision) release();
    } catch (error) {
      next({ error: error instanceof Error && /INVALID_SESSION|INVALID_INPUT/.test(error.message) ? 'denied' : 'temporary' });
    }
  }
  start();
  return () => { ++revision; clearTimeout(timer); release(); };
}

// One feed per account, membership generation and authority. Reconcile subscribers
// in a microtask so simultaneous panels don't start competing Firestore queries.
function createFeed(api: TeamsApi, teamId: string, generation: number, dispose: () => void) {
  const consumers = new Set<Publish>();
  const byId = new Map<string, Set<Publish>>();
  const batches = new Set<Batch>();
  const pendingBatches = new Set<Batch>();
  const states = new Map<string, State>();
  let queued = false, dirty = false;
  let grace: ReturnType<typeof setTimeout> | undefined;

  function publish(id: string, state: State) {
    if (states.get(id) === state) return;
    if (state) states.set(id, state);
    else states.delete(id);
    byId.get(id)?.forEach(notify => notify(id, state));
  }

  function reconcile() {
    const remaining = new Set(document.hidden ? [] : byId.keys());
    // Preserve every unaffected batch. Allow one sparse batch to avoid
    // repeatedly re-reading its neighbours for single-member additions.
    const limit = Math.ceil(remaining.size / PRESENCE_BATCH_SIZE) + 1;
    const keep = new Set<Batch>();
    for (const batch of batches) {
      if (batch.ids.every(id => remaining.has(id))) {
        keep.add(batch);
        for (const id of batch.ids) remaining.delete(id);
      }
    }
    if (keep.size + Math.ceil(remaining.size / PRESENCE_BATCH_SIZE) > limit) {
      for (const batch of [...keep].sort((a, b) => a.ids.length - b.ids.length)) {
        keep.delete(batch);
        for (const id of batch.ids) remaining.add(id);
        if (keep.size + Math.ceil(remaining.size / PRESENCE_BATCH_SIZE) <= limit) break;
      }
    }
    for (const batch of batches) {
      if (!keep.has(batch)) {
        clearTimeout(batch.expiry);
        batch.stop();
        batches.delete(batch);
        pendingBatches.delete(batch);
        for (const id of batch.ids) if (!remaining.has(id)) publish(id, undefined);
      }
    }
    const added = [...remaining].sort();
    for (let i = 0; i < added.length; i += PRESENCE_BATCH_SIZE) {
      const ids = added.slice(i, i + PRESENCE_BATCH_SIZE);
      const batch: Batch = { ids, stop() {}, rows: [] };
      batches.add(batch);
      // A replacement batch may briefly retain verified peers, never across
      // scopes. Cache-only/error events clear them immediately, silence after 2s.
      if (ids.some(id => states.has(id))) batch.expiry = setTimeout(() => {
        pendingBatches.add(batch);
        schedule();
      }, 2000);
      batch.stop = listen(api, { teamId, generation, ids }, rows => {
        clearTimeout(batch.expiry);
        batch.rows = rows;
        pendingBatches.add(batch);
        schedule();
      });
    }
  }

  function flush() {
    queued = false;
    if (!consumers.size) return;
    if (dirty && !grace) {
      dirty = false;
      reconcile();
    }
    if (document.hidden) return;
    for (const batch of pendingBatches) {
      const next = new Map<string, State>();
      for (const { uid, online } of batch.rows) {
        if (typeof online === 'boolean') next.set(uid, online ? 'online' : 'offline');
      }
      for (const id of batch.ids) publish(id, next.get(id));
    }
    pendingBatches.clear();
  }
  function schedule() {
    if (!queued) { queued = true; queueMicrotask(flush); }
  }
  function visibilityChanged() {
    clearTimeout(grace);
    if (document.hidden) {
      for (const id of states.keys()) publish(id, undefined);
      for (const batch of batches) pendingBatches.add(batch);
    }
    grace = document.hidden && batches.size
      ? setTimeout(() => { grace = undefined; schedule(); }, hiddenGraceMs)
      : undefined;
    dirty = true;
    schedule();
  }
  document.addEventListener('visibilitychange', visibilityChanged);
  return (notify: Publish) => {
    consumers.add(notify);
    let current = new Set<string>();
    function update(ids: Set<string>) {
      let changed = false;
      for (const id of current) if (!ids.has(id)) {
        const group = byId.get(id)!;
        group.delete(notify);
        if (!group.size) { byId.delete(id); changed = true; }
        notify(id, undefined);
      }
      for (const id of ids) if (!current.has(id)) {
        let group = byId.get(id);
        if (!group) { group = new Set(); byId.set(id, group); changed = true; }
        group.add(notify);
        notify(id, states.get(id));
      }
      current = ids;
      if (changed) { dirty = true; schedule(); }
    }
    return { update, close() {
      consumers.delete(notify);
      update(new Set());
      if (consumers.size) return;
      // React cleans up the old panel before connecting its replacement.
      // Only the exact same account/authority/team/generation can reuse this feed.
      queueMicrotask(() => {
        if (consumers.size) return;
        document.removeEventListener('visibilitychange', visibilityChanged);
        clearTimeout(grace);
        for (const batch of batches) { clearTimeout(batch.expiry); batch.stop(); }
        batches.clear();
        pendingBatches.clear();
        dispose();
      });
    } };
  };
}

// The roster helpers consume only identity and display name. Health and
// quota changes must not cause another pass over all human participants.
export function useBotNames(bots: TeamsSnapshot['bots']) {
  const cache = useRef({ input: bots, names: bots });
  if (cache.current.input !== bots) {
    const prior = cache.current.names;
    const same = prior.length === bots.length && bots.every((bot, i) =>
      bot.sharedBotId === prior[i]?.sharedBotId && bot.name === prior[i]?.name);
    cache.current = { input: bots, names: same ? prior : bots };
  }
  return cache.current.names;
}

const hostIndexes = new WeakMap<TeamsSnapshot['bots'], Map<string, TeamsSnapshot['bots'][number]>>();
function hostState(snapshot: TeamsSnapshot, id: string): State {
  if (snapshot.offline || snapshot.botsUnverified || !snapshot.bots) return;
  const positions = snapshot.botIndex?.positions;
  let bot: TeamsSnapshot['bots'][number] | undefined;
  if (positions) bot = snapshot.bots[positions.get(id) ?? -1];
  else {
    let index = hostIndexes.get(snapshot.bots);
    if (!index) {
      index = new Map(snapshot.bots.map(card => [card.sharedBotId, card]));
      hostIndexes.set(snapshot.bots, index);
    }
    bot = index.get(id);
  }
  if (!bot || (snapshot.botChannelsDown ?? 0) & (bot.usePolicy?.mode === 'listed' ? 2 : 1)) return;
  if (bot.state === 'published' && typeof bot.hostOnline === 'boolean') return bot.hostOnline ? 'online' : 'offline';
}

type HostGroup = { rows: Map<string, Set<() => void>>; stop: () => void };
const hostGroups = new WeakMap<TeamsWorkspace, HostGroup>();
function watchHost(workspace: TeamsWorkspace, id: string, notify: () => void) {
  let group = hostGroups.get(workspace);
  if (!group) {
    const rows: HostGroup['rows'] = new Map();
    let prior = workspace.getSnapshot();
    const stop = workspace.subscribe(() => {
      const prev = prior, next = prior = workspace.getSnapshot();
      const switched = prev.team?.id !== next.team?.id || prev.team?.generation !== next.team?.generation;
      const local = !switched && prev.botChannelsDown === next.botChannelsDown
        && prev.offline === next.offline && prev.botsUnverified === next.botsUnverified;
      if (local && prev.bots === next.bots) return;
      const index = next.botIndex;
      const keys = local && index && prev.botIndex?.positions === index.positions && prev.botIndex.version + 1 === index.version
        ? index.changed : rows.keys();
      for (const key of keys) {
        const listeners = rows.get(key);
        if (listeners && (switched || hostState(prev, key) !== hostState(next, key)))
          listeners.forEach(listener => listener());
      }
    });
    group = { rows, stop };
    hostGroups.set(workspace, group);
  }
  const listeners = group.rows.get(id) ?? new Set<() => void>();
  listeners.add(notify);
  group.rows.set(id, listeners);
  return () => {
    if (!listeners.delete(notify)) return;
    if (!listeners.size) group.rows.delete(id);
    if (!group.rows.size) { hostGroups.delete(workspace); group.stop(); }
  };
}

export function useMemberPresence(workspace: TeamsWorkspace | undefined, snapshot: TeamsSnapshot, visible: boolean, people?: readonly Identity[], showHosts = visible) {
  const teamId = snapshot.team?.id, generation = snapshot.team?.generation;
  const api = visible && !snapshot.offline ? workspace?.api : undefined;
  const { uid, authority, directory } = snapshot;
  const ids = useMemo(() => new Set(!api ? [] : people
    ? people.filter(p => p.kind === 'user').map(p => p.id) : directory.map(member => member.uid)),
  [api, people, directory]);
  const store = useMemo(() => {
    const key = JSON.stringify([uid, authority, teamId, generation]);
    const listeners = new Map<string, Set<() => void>>();
    const value = new Map<string, State>();
    let subscription: ReturnType<ReturnType<typeof createFeed>> | undefined;
    return {
      get: (id: string) => value.get(id),
      subscribe(id: string, notify: () => void) {
        const callbacks = listeners.get(id) ?? new Set<() => void>();
        listeners.set(id, callbacks);
        callbacks.add(notify);
        return () => {
          callbacks.delete(notify);
          if (!callbacks.size) listeners.delete(id);
        };
      },
      update(ids: Set<string>) { subscription?.update(ids); },
      connect() {
        if (!api?.watchPresence || !teamId || !generation) return;
        const group = feeds.get(api) ?? new Map<string, ReturnType<typeof createFeed>>();
        feeds.set(api, group);
        const subscribe = group.get(key) ?? createFeed(api, teamId, generation, () => group.delete(key));
        group.set(key, subscribe);
        subscription = subscribe((id, state) => {
          if (value.get(id) === state) return;
          if (state) value.set(id, state);
          else value.delete(id);
          listeners.get(id)?.forEach(notify => notify());
        });
        return () => { value.clear(); subscription?.close(); subscription = undefined; };
      },
    };
  }, [api, uid, authority, teamId, generation]);
  useEffect(() => store.connect(), [store]);
  useEffect(() => store.update(ids), [store, ids]);
  const getSnapshot = workspace?.getSnapshot;
  const fallback = getSnapshot ? undefined : snapshot;
  const subscribeHost = useMemo(() => showHosts && workspace && getSnapshot
    ? (id: string, notify: () => void) => watchHost(workspace, id, notify)
    : undefined, [workspace, showHosts, getSnapshot]);
  return useMemo(() => ({ ...store, subscribeHost, hostState: (id: string) => {
    const current = getSnapshot?.() ?? fallback;
    if (showHosts && current && current.team?.id === teamId && current.team?.generation === generation)
      return hostState(current, id);
    return undefined;
  } }), [store, getSnapshot, fallback, subscribeHost, showHosts, teamId, generation]);
}

export function useMemberState(presence: Presence | undefined, uid: string) {
  const listen = presence?.subscribe;
  const subscribe = useCallback((notify: () => void) => listen?.(uid, notify) ?? (() => {}), [listen, uid]);
  const read = () => presence?.get(uid);
  return useSyncExternalStore(subscribe, read, read);
}

type StatusProps = { presence?: Presence; uid: string; locale: string; bot?: boolean };
export const MemberStatus = memo(function MemberStatus({ presence, uid, locale, bot = false }: StatusProps) {
  const t = useTeamsText(locale);
  const member = useMemberState(bot ? undefined : presence, uid);
  const listen = useCallback((notify: () => void) => bot && presence?.subscribeHost
    ? presence.subscribeHost(uid, notify) : () => {}, [bot, presence, uid]);
  const read = () => bot ? presence?.hostState(uid) : undefined;
  const host = useSyncExternalStore(listen, read, read);
  const state = (bot ? host : member) ?? 'unknown';
  return <span className="tw-member-status" data-presence={state}>
    {t(state === 'online' ? 'remote_online' : state === 'offline' ? 'remote_offline' : 'chat_status_unknown')}
  </span>;
}, (a, b) => {
  if (a.uid !== b.uid || a.locale !== b.locale || a.bot !== b.bot) return false;
  // Human rows are driven by their own external-store subscription.
  return a.bot ? a.presence === b.presence
    : a.presence?.get === b.presence?.get && a.presence?.subscribe === b.presence?.subscribe;
});
