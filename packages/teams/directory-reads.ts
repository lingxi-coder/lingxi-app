import { mergeConversationRead, sameReadState, type ConversationReadState, type MessageApi, type MessageScope, type MessageSnapshot } from './messages.js';

type Directory = Extract<MessageSnapshot, { kind: 'directory' }>;
type ReadResult = ConversationReadState & { id: string; shard: string };
type Load = (scope: MessageScope, conversationIds: string[]) => Promise<{ states: ReadResult[] }>;
interface Observer { directory?: Directory; next: (snapshot: MessageSnapshot) => void }
interface Entry { shard?: string; value?: ConversationReadState; denied?: boolean; dirty: boolean; revision: number }

function currentPersonal(previous: ConversationReadState | undefined, incoming: ConversationReadState) {
  return (incoming.unreadSourceRevision ?? -1) >= (previous?.unreadSourceRevision ?? -1)
    && (incoming.unreadStateRevision ?? -1) >= (previous?.unreadStateRevision ?? -1);
}

/** Share one bounded read request per team/generation. The opaque account signal only invalidates its own shards. */
function teamReads(uid: string, scope: MessageScope, load: Load) {
  const entries = new Map<string, Entry>();
  const shardRevisions = new Map<string, number>();
  const observers = new Set<Observer>();
  let online = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined, loading = false, disabled = false, revoked = false, retry = 75;

  function publish(observer: Observer) {
    const directory = observer.directory;
    if (!directory) return;
    observer.next({ ...directory, conversations: directory.conversations.flatMap(row => {
      const entry = entries.get(row.id);
      if (entry?.denied) return [];
      return [entry?.value ? mergeConversationRead(row, entry.value) : row];
    }) });
  }
  function schedule() {
    if (disabled || loading || timer || ![...online].some(id => entries.get(id)?.dirty)) return;
    timer = setTimeout(() => { timer = undefined; void refresh(); }, retry);
  }
  async function refresh() {
    const request = [...online].filter(id => entries.get(id)?.dirty).slice(0, 51)
      .map(id => ({ id, entry: entries.get(id)!, revision: entries.get(id)!.revision }));
    if (!request.length) return;
    loading = true;
    try {
      const { states } = await load(scope, request.map(item => item.id));
      const result = new Map(states.map(row => [row.id, row]));
      let changed = false;
      for (const { id, entry, revision } of request) {
        if (entry !== entries.get(id)) continue;
        const row = result.get(id);
        if (row) entry.shard = row.shard;
        const invalidated = entry.revision !== revision;
        // A busy shard can change during every request. Publish a newer confirmed counter
        // while its next refresh is pending; an unversioned absence must wait for a stable response.
        if (invalidated && (!row || row.personalMissing)) continue;
        entry.dirty = invalidated;
        if (row && !row.personalMissing && !currentPersonal(entry.value, row)) continue;
        if (!row) {
          // This conversation was removed between the directory query and the authorized batch.
          changed ||= !entry.denied;
          entry.value = undefined;
        } else {
          const { id: _id, shard: _shard, ...read } = row;
          changed ||= !!entry.denied || !entry.value || !sameReadState(entry.value, read);
          entry.value = read;
        }
        entry.denied = !row;
      }
      retry = 75;
      if (changed) for (const observer of observers) publish(observer);
    } catch (error) {
      const detail = error instanceof Error ? error as Error & { code?: string; status?: number } : undefined;
      const code = detail?.code ?? detail?.message;
      if (detail?.status === 401 || detail?.status === 403 ||
        ['INVALID_SESSION','SIGN_IN_REQUIRED','MEMBERSHIP_REQUIRED','STALE_MEMBERSHIP','SOURCE_ACCESS_REQUIRED'].includes(code ?? '')) {
        disabled = revoked = true;
        entries.clear();
        for (const observer of observers) {
          observer.directory = undefined;
          observer.next({ uid, ...scope, kind:'error', fromCache:false, error:code === 'STALE_MEMBERSHIP' ? code : 'MEMBERSHIP_REQUIRED' });
        }
      } else if ([400, 404].includes(detail?.status ?? 0) ||
        ['INVALID_INPUT','INVALID_COMMAND','NOT_FOUND','SERVICE_SCOPE_UNSUPPORTED'].includes(code ?? '')) {
        // During a rollout an older handler can still serve the selected conversation's Firestore receipts.
        disabled = true;
      } else retry = Math.min(Math.max(1000, retry * 2), 30_000);
    } finally {
      loading = false;
      schedule();
    }
  }
  function reconcile(retainWhileConnecting = false) {
    online = new Set();
    const visible = new Set<string>();
    for (const { directory } of observers) for (const row of directory?.conversations ?? []) {
      visible.add(row.id);
      if (!directory?.fromCache) online.add(row.id);
      if (!entries.has(row.id)) entries.set(row.id, { dirty: true, revision: 0 });
    }
    if (!retainWhileConnecting || [...observers].some(observer => observer.directory))
      for (const id of entries.keys()) if (!visible.has(id)) entries.delete(id);
    schedule();
  }
  function invalidate(event: Extract<MessageSnapshot, { kind:'readInvalidation' }>) {
    const changed = new Set<string>();
    for (const shard of event.shards) {
      const revision = event.revisions?.[shard];
      if (revision !== undefined && shardRevisions.get(shard) === revision) continue;
      if (revision !== undefined) shardRevisions.set(shard, revision);
      changed.add(shard);
    }
    if (!changed.size) return;
    for (const entry of entries.values()) if (!entry.shard || changed.has(entry.shard)) {
      entry.dirty = true;
      entry.revision++;
    }
    schedule();
  }
  function receive(observer: Observer, event: MessageSnapshot) {
    if (revoked) return;
    if (event.kind === 'readInvalidation') { invalidate(event); return; }
    if (event.kind === 'directory') {
      observer.directory = event;
      reconcile();
      publish(observer);
      return;
    }
    if (event.kind === 'read' && event.unreadSourceRevision !== undefined) {
      const entry = entries.get(event.conversationId);
      if (entry?.denied || (event.fromCache && entry?.value?.personalMissing)) return;
      if (entry && currentPersonal(entry.value, event)) {
        entry.value = event;
        entry.revision++;
      }
    }
    if (event.kind === 'error' && event.conversationId === undefined) {
      observer.directory = undefined;
      reconcile();
    }
    observer.next(event);
  }
  function dispose() {
    clearTimeout(timer);
    entries.clear();
    online.clear();
  }
  return { observers, receive, reconcile, dispose };
}

/** Join the membership-filtered source directory with personal counts without a per-row Firestore listener. */
export function withDirectoryReads(uid: string, watch: MessageApi['watchMessages'], load: Load): MessageApi['watchMessages'] {
  const teams = new Map<string, ReturnType<typeof teamReads>>();
  return (scope, conversationId, next, postId) => {
    if (postId) return watch(scope, conversationId, next, postId);
    const key = scope.teamId + ':' + scope.generation;
    const team = teams.get(key) ?? teamReads(uid, scope, load);
    teams.set(key, team);
    const observer: Observer = { next };
    team.observers.add(observer);
    function release() {
      team.observers.delete(observer);
      // Switching conversations replaces the source listener synchronously. Keep its personal rows for the new watch.
      queueMicrotask(() => {
        if (team.observers.size) { team.reconcile(true); return; }
        team.dispose();
        if (teams.get(key) === team) teams.delete(key);
      });
    }
    try {
      const stop = watch(scope, conversationId, event => {
        if (team.observers.has(observer) && event.uid === uid && event.teamId === scope.teamId && event.generation === scope.generation)
          team.receive(observer, event);
      });
      return () => { release(); stop(); };
    } catch (error) { release(); throw error; }
  };
}
