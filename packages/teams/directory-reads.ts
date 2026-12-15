import { mergeConversationRead, sameReadState, type ConversationReadState, type MessageApi, type MessageScope, type MessageSnapshot } from './messages.js';

type Directory = Extract<MessageSnapshot, { kind: 'directory' }>;
type ReadResult = ConversationReadState & { id: string; shard: string };
type Load = (scope: MessageScope, conversationIds: string[]) => Promise<{ states: ReadResult[] }>;
interface Observer { directory?: Directory; next: (snapshot: MessageSnapshot) => void }
interface Entry { admission?: number; shard?: string; value?: ConversationReadState; denied?: boolean; dirty: boolean; revision: number }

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
  let signalRevision = 0, reportedError = false;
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
    const startedAt = signalRevision;
    let waitForSignal = false;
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
      if (changed || reportedError) for (const observer of observers) publish(observer);
      reportedError = false;
    } catch (error) {
      const detail = error instanceof Error ? error as Error & { code?: string; status?: number } : undefined;
      const code = detail?.code ?? detail?.message;
      if (code === 'SERVICE_SCOPE_UNSUPPORTED') {
        // Hosted services have no readStates action, even when the gate returns HTTP 403.
        disabled = true;
      } else if (detail?.status === 401 || detail?.status === 403 ||
        ['INVALID_SESSION','SIGN_IN_REQUIRED','MEMBERSHIP_REQUIRED','STALE_MEMBERSHIP','SOURCE_ACCESS_REQUIRED'].includes(code ?? '')) {
        disabled = revoked = true;
        entries.clear();
        // Lock the view immediately. Only an explicit membership verdict may discard this team's journal.
        const reason = code === 'MEMBERSHIP_REQUIRED' || code === 'STALE_MEMBERSHIP' || code === 'SIGN_IN_REQUIRED'
          ? code : 'INVALID_SESSION';
        for (const observer of observers) {
          observer.directory = undefined;
          observer.next({ uid, ...scope, kind:'error', fromCache:false, error: reason });
        }
      } else if ([400, 404].includes(detail?.status ?? 0) ||
        ['INVALID_INPUT','INVALID_COMMAND','NOT_FOUND'].includes(code ?? '')) {
        // Keep the last verified counts. Retry only on fresh input, including a signal received in flight.
        waitForSignal = true;
        retry = 75;
        reportedError = true;
        for (const observer of observers)
          observer.next({ uid, ...scope, kind: 'error', fromCache: false, error: code || 'INVALID_INPUT' });
      } else retry = Math.min(Math.max(1000, retry * 2), 30_000);
    } finally {
      loading = false;
      if (!waitForSignal || startedAt !== signalRevision) schedule();
    }
  }
  function reconcile(retainWhileConnecting = false) {
    online = new Set();
    const visible = new Set<string>();
    for (const { directory } of observers) for (const row of directory?.conversations ?? []) {
      visible.add(row.id);
      if (!directory?.fromCache) online.add(row.id);
      const admission = row.channelMemberGenerations?.['user:' + uid];
      if (!entries.has(row.id) || entries.get(row.id)?.admission !== admission)
        entries.set(row.id, { dirty: true, revision: 0, admission });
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
    signalRevision++;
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
      if (!event.fromCache) signalRevision++;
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
