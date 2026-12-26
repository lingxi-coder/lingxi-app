import { allowDatasetRequest } from './release';
import { channelNotification } from '../../../../packages/teams/inbox-preferences';
import { botMarketLink } from './market-link';
import * as firestore from './firestore-reads.js';
import { collection, onSnapshot, type Firestore } from 'firebase/firestore';
import { teamCommandPath, teamsTransport, teamVisualizationPath, type TeamsApi, type TeamCommand, type TeamDetail, type TeamResult, type TeamSummary } from '../../../../packages/teams';
import { InboxController } from '../../../../packages/inbox/controller';
import { AccountTeamOutbox } from '../../../../packages/teams/account-outbox';
import { withDirectoryReads } from '../../../../packages/teams/directory-reads.js';
import { createInboxRequest } from '../../../../packages/inbox/client';
import { releaseIdleBotSignals, watchFirestorePresence, prefetchFirestoreMessages, readFirestoreMessagePage, watchFirestoreMessages, watchFirestoreTeamRoster } from '../../../../packages/teams/firestore.js';
import type { MessageSignal, MessageCommand } from '../../../../packages/teams/messages';
import { getAuth, type User } from 'firebase/auth';

const indexRetryMinMs = 1_000, indexRetryMaxMs = 30_000;

export function webTeamsApi(user: User, db: Firestore, currentUid: () => string | undefined = () => getAuth(db.app).currentUser?.uid,
  listenToIndex = onSnapshot): TeamsApi & { close(): void } {
  let closed = false;
  const request = teamsTransport('', async () => {
    if (currentUid() !== user.uid) throw new Error('INVALID_SESSION');
    const token = await user.getIdToken();
    if (closed || currentUid() !== user.uid) throw new Error('INVALID_SESSION');
    return token;
  }, fetch, { binaryVisualizationParts: true });
  const inboxRequest=createInboxRequest('/v1/inbox',async()=>{
    if(closed || currentUid()!==user.uid) throw new Error('INVALID_SESSION');
    const token=await user.getIdToken();if(closed || currentUid()!==user.uid) throw new Error('INVALID_SESSION');
    return token;
  });
  const inbox = new InboxController({uid:user.uid,request:inboxRequest});
  inbox.startOutbox();
  const callbacks = new Set<(event: { invalidated?: boolean }) => void>();
  const forwarded = new WeakSet<object>();
  const messageCallbacks = new Set<(signal?: MessageSignal) => void>();
  const messageStops = new Map<string, () => void>();
  const stops = new Map<string, () => void>();
  let indexWatch: { stop?: () => void } | undefined;
  let indexRetry: ReturnType<typeof setTimeout> | undefined;
  let indexDelay = indexRetryMinMs;
  const emit = (invalidated = false) => { if (!closed) for (const callback of callbacks) callback({ invalidated }); };
  const watchIndex = () => {
    if (closed || currentUid() !== user.uid || indexWatch || indexRetry !== undefined) return;
    const watch: { stop?: () => void } = {};
    indexWatch = watch;
    const current = () => !closed && currentUid() === user.uid && indexWatch === watch;
    const failed = () => {
      if (!current()) return;
      indexWatch = undefined;
      watch.stop?.();
      const delay = indexDelay;
      indexDelay = Math.min(delay * 2, indexRetryMaxMs);
      indexRetry = setTimeout(() => { indexRetry = undefined; watchIndex(); }, delay);
      // Report the loss once. Cache-only snapshots from a retry have not restored the watch.
      if (delay === indexRetryMinMs) emit(true);
    };
    try {
      const stop = listenToIndex(collection(db, 'users', user.uid, 'teams'), { includeMetadataChanges: true }, snapshot => {
        if (!current()) return;
        const cached = snapshot.metadata.fromCache;
        if (cached && indexDelay > indexRetryMinMs) return;
        if (!cached) indexDelay = indexRetryMinMs;
        emit(cached);
      }, failed);
      if (indexWatch === watch) watch.stop = stop;
      else stop();
    } catch { failed(); }
  };
  const checked = async <T>(path = '', body?: unknown, signal?: AbortSignal): Promise<T> => {
    if (closed || currentUid() !== user.uid) throw new Error('INVALID_SESSION');
    const result = await request<T>(path, body, signal);
    if (closed || currentUid() !== user.uid) throw new Error('INVALID_SESSION');
    return result;
  };
  const watchDirectory = withDirectoryReads(user.uid, (scope, id, next, postId) =>
    watchFirestoreMessages(firestore, db, user.uid, scope, id, next, () => !closed && currentUid() === user.uid, postId),
    (scope, conversationIds) => checked('/messages', { ...scope, action: 'readStates', conversationIds }));
  const api: TeamsApi & { close(): void } = {
    inviteProjectId: db.app?.options?.projectId,
    teamVoice: request => checked('/voice',request),
    channelNotification: (scope, id, mode) => channelNotification(inboxRequest, scope, id, mode),
    async openBotMarket() {
      if (closed || currentUid() !== user.uid) throw new Error('INVALID_SESSION');
      window.open(botMarketLink(), '_blank', 'noopener,noreferrer');
    },
    async list() { watchIndex(); return checked<{ teams: TeamSummary[] }>(); },
    heartbeat: () => checked<{ now: number }>('/presence', {}),
    watchPresence(scope, next) {
      if (closed || currentUid() !== user.uid) throw new Error('INVALID_SESSION');
      const key = crypto.randomUUID();
      const stop = watchFirestorePresence(firestore, db, scope, update => {
        if (!closed && currentUid() === user.uid && stops.has(key)) next(update);
      });
      stops.set(key, stop);
      return () => { if (stops.delete(key)) stop(); };
    },
    async detail(teamId: string) {
      if (!/^[A-Za-z0-9_-]{8,64}$/u.test(teamId)) throw new Error('INVALID_INPUT');
      return checked<TeamDetail>(`/${teamId}`);
    },
    watchTeamRoster(scope, next) {
      if (closed || currentUid() !== user.uid) throw new Error('INVALID_SESSION');
      const key = `roster:${crypto.randomUUID()}`;
      const stop = watchFirestoreTeamRoster(firestore, db, scope.teamId, snapshot => {
        if (stops.has(key) && !closed && currentUid() === user.uid) next(snapshot);
      });
      stops.set(key, stop);
      return () => { if (stops.delete(key)) stop(); };
    },
    execute: (command: TeamCommand) => checked<TeamResult>(teamCommandPath(command), command),
    datasets: <T>(request: Record<string, unknown>, signal?: AbortSignal) => !allowDatasetRequest(request) ? Promise.reject(new Error('DATA_ACCESS_REQUIRED'))
      : request.action === 'page' ? checked<T>('/dataset-pages', request.request, signal)
      : request.action === 'teamVisualization' ? checked<T>(teamVisualizationPath(request.request), request.request, signal) : checked<T>('/datasets', request, signal),
    messages: <T>(command: MessageCommand, signal?: AbortSignal) => checked<T>('/messages', command, signal),
    async historyPage(scope,conversationId,beforeSeq) {
      if(closed || currentUid()!==user.uid) throw new Error('INVALID_SESSION');
      const rows=await readFirestoreMessagePage(firestore,db,scope,conversationId,beforeSeq,user.uid);
      if(closed || currentUid()!==user.uid) throw new Error('INVALID_SESSION');
      return rows;
    },
    peerReceipt:(scope,id)=>inboxRequest({action:'peerReceipt',key:'team:'+scope.teamId+':'+id,generation:scope.generation}),
    readVisible:(scope,id,through,manualUnreadRevision,observedPendingActionRevision,observedFailureRevision)=>inbox.mutate({action:'markRead',key:'team:'+scope.teamId+':'+id,generation:scope.generation,through,manualUnreadRevision,...(observedPendingActionRevision===undefined?{}:{observedPendingActionRevision}),...(observedFailureRevision===undefined?{}:{observedFailureRevision})}),
    prefetchMessages(scope, id) {
      if (closed || currentUid() !== user.uid) return () => {};
      const key = crypto.randomUUID(), stop = prefetchFirestoreMessages(firestore, db, scope, id);
      messageStops.set(key, stop);
      return () => { stop(); messageStops.delete(key); };
    },
    watchMessages(scope, conversationId, next, postId) {
      if (closed || currentUid() !== user.uid) throw new Error('INVALID_SESSION');
      const key = crypto.randomUUID();
      const stop = watchDirectory(scope, conversationId, snapshot => {
        if (closed) return;
        if (snapshot.kind === 'signal' && snapshot.signal?.botTeam) {
          if (forwarded.has(snapshot.signal)) return;
          forwarded.add(snapshot.signal);
        }
        next(snapshot);
        if (snapshot.kind === 'signal' || snapshot.kind === 'error') for (const callback of messageCallbacks) callback(snapshot.kind === 'signal' ? snapshot.signal : undefined);
      }, postId);
      messageStops.set(key, stop);
      return () => { stop(); messageStops.delete(key); };
    },
    onMessagesChanged(callback) { messageCallbacks.add(callback); return () => { messageCallbacks.delete(callback); if (!messageCallbacks.size) { for (const stop of messageStops.values()) stop(); messageStops.clear(); } }; },
    onChanged(callback) { callbacks.add(callback); return () => { callbacks.delete(callback); }; },
    close() {
      closed = true;
      api.outbox?.close();
      clearTimeout(indexRetry); indexRetry = undefined; indexWatch?.stop?.(); indexWatch = undefined;
      inbox.close(); for (const stop of stops.values()) stop(); stops.clear(); callbacks.clear();
      for (const stop of messageStops.values()) stop(); messageStops.clear(); messageCallbacks.clear(); releaseIdleBotSignals(db);
    },
  };
  api.outbox = new AccountTeamOutbox(api, user.uid, undefined, typeof window === 'undefined' ? undefined : window);
  return api;
}
