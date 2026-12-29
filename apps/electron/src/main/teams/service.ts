import type { DesktopConsent } from '../desktopSafety.js';
import { automaticBots, senderBotRoute } from './botConsent.js';
import { assertDesktopDatasetRequest } from './datasetAvailability.js';
import { readHostSchedulePlan, type HostScheduleFeedUpdate } from './scheduleClock.js';
import { validateHistoryPage } from './historyPage.js';
import { EventEmitter } from 'node:events';
import type { FirebaseOptions } from 'firebase/app';
import type { Firestore } from 'firebase/firestore';
import { TeamsApiError, teamCommandPath, teamsTransport, teamVisualizationPath, type TeamCommand, type TeamDetail, type TeamResult, type PresenceScope, type PresenceUpdate, type TeamRosterSnapshot, type TeamSummary } from '../../../../../packages/teams';
import { watchFirestorePresence, watchFirestoreTeamRoster } from '../../../../../packages/teams/firestore.js';
import type { MessageSignal, MessageSnapshot, MessageCommand, MessageScope, TeamMessage } from '../../../../../packages/teams/messages';
import type { AcceptSharedBotInput, LocalPublishableBot, OfferSharedBotInput, PublishLocalBotInput, PublishedKnowledge, SharedHostStatus, SelectedSharedFile, TriageLogPage, TriageLogRequest, TriageTarget } from '../../../../../packages/teams/execution';
import type { ChatReadRequest, ChatReadResult } from '../../../../../packages/teams/chat-source';
import { createServiceChatReader, isServiceId, isServiceMessageCommand, servicesTransport, type ServiceCommand } from '../../../../../packages/teams/hosted-service';
import type { TeamsFirestoreSession, TeamsFirestoreOptions } from './firestore.js';
import type { TeamDataProof, TeamDatasetOffer } from './process.js';
import type { DatasetBotScope } from '../../../../../packages/teams/dataset-run.js';
import type { DatasetTaskProgram } from './datasetTasks.js';
import { parseVisualizationArtifact } from '../../../../../packages/teams/visualization.js';
import { uploadVisualizationParts, type VisualizationUpload } from '../../../../../packages/teams/visualization-transfer.js';
import type { OpenBotVisualization } from './privateStore.js';

const indexRetryMinMs = 1_000, indexRetryMaxMs = 30_000;

// The index carries membership metadata, not the display name. Compare the first
// server snapshot with the HTTP list, then react to actual document changes.
function membershipIndex(teams: Pick<TeamSummary, 'id' | 'generation' | 'role' | 'duties'>[]) {
  return new Map(teams.map(team => [team.id, JSON.stringify([team.generation, team.role,
    team.role === 'admin' ? [...(team.duties ?? [])].sort() : []])]));
}

export interface Account {
  snapshot(): { user: { uid: string } | null };
  sessionEpoch?(): number;
  getIdToken(forceRefresh?: boolean): Promise<string>;
  onChanged(callback: () => void): () => void;
}
export interface TeamAccountContext { uid: string; epoch: number }
export interface LocalTeamHost {
  localBots(uid: string): Promise<LocalPublishableBot[]>;
  selectSharedFiles(uid: string, instanceId: string): Promise<SelectedSharedFile[]>;
  publishedKnowledge(uid: string, teamId: string, sharedBotId: string): Promise<PublishedKnowledge>;
  triageTargets(uid: string, instanceId: string): Promise<TriageTarget[]>;
  triageLog(uid: string, request: TriageLogRequest): Promise<TriageLogPage>;
  datasetBotProgram?(uid: string, scope: DatasetBotScope): Promise<DatasetTaskProgram>;
  publishLocalBot(uid: string, input: PublishLocalBotInput): Promise<{ sharedBotId: string; revision: number }>;
  offerSharedBot(uid: string, input: OfferSharedBotInput): Promise<void>;
  acceptSharedBot(uid: string, input: AcceptSharedBotInput): Promise<{ sharedBotId: string; revision: number }>;
  status(uid: string): Promise<SharedHostStatus>;
  revoke(): void;
  stopBinding(teamId: string, sharedBotId: string): void;
  close(): void;
}
export function watchSharedBotScheduleFeed(sdk: Pick<typeof import('firebase/firestore'), 'collection' | 'onSnapshot' | 'query' | 'where'>,
  db: Firestore, ownerUid: string,
  bot: { teamId: string; sharedBotId: string; generation: number; ownerSince: number }, next: (update: HostScheduleFeedUpdate) => void,
  failed: (error: unknown) => void, current: () => boolean, watchSnapshot?: typeof import('firebase/firestore').onSnapshot): () => void {
  const { collection, onSnapshot, query, where } = sdk;
  const plans = query(collection(db, 'teams', bot.teamId, 'sharedBots', bot.sharedBotId, 'chatScheduleFeed'),
    where('ownerUid', '==', ownerUid), where('ownerGeneration', '==', bot.generation), where('ownerSince', '==', bot.ownerSince));
  let synchronized = false;
  return (watchSnapshot ?? onSnapshot)(plans, { includeMetadataChanges: true }, snapshot => {
    if (!current()) return;
    try {
      if (snapshot.metadata.fromCache) {
        if (synchronized) next({ kind: 'unavailable' });
        synchronized = false;
        return;
      }
      const readPlan = (doc: (typeof snapshot.docs)[number]) => {
        const plan = readHostSchedulePlan(doc.data());
        if (plan.id !== doc.id) throw new Error('INVALID_CHAT_SCHEDULE_FEED');
        return plan;
      };
      if (!synchronized) {
        next({ kind: 'reset', plans: snapshot.docs.map(readPlan) });
        synchronized = true;
        return;
      }
      const changed = snapshot.docChanges();
      if (changed.length) {
        const plans = [], removed = [];
        for (const change of changed) {
          const plan = readPlan(change.doc);
          if (change.type === 'removed') removed.push({ id: plan.id, clockVersion: plan.clockVersion });
          else plans.push(plan);
        }
        next({ kind: 'changes', plans, removed });
      }
    } catch (error) { failed(error); }
  }, failed);
}

export async function completeBotVisualization<T>(command: Record<string, unknown>,
  openVisualization: OpenBotVisualization | undefined,
  call: <V>(path: string, body: Record<string, unknown>, signal?: AbortSignal) => Promise<V>): Promise<T> {
  if (!command.payload || typeof command.payload !== 'object' || !('visualization' in command.payload)) return call<T>('/messages', command);
  const { visualization, ...payload } = command.payload;
  const artifact = typeof (payload as Record<string, unknown>).taskId === 'string'
    ? parseVisualizationArtifact(visualization, (payload as { taskId: string }).taskId) : undefined;
  const completion = { ...command, payload };
  const file = artifact && await openVisualization?.(artifact).catch(() => undefined);
  if (!artifact || !file) return call<T>('/messages', completion);
  try {
    const { bindings } = artifact.parts[0].data;
    const parts = [{ mediaType: 'application/json', data: { version: 2, package: file.transfer.package, bindings } }];
    const body = { action: 'completeBot', completion, artifact: { artifactId: artifact.artifactId, name: artifact.name, parts } };
    const response = await call<VisualizationUpload | { status: 'completed'; result: T }>('/visualizations', { ...body, stage: 'prepare' });
    if (response.status === 'completed') return response.result;
    const { teamId, conversationId, generation } = response;
    try {
      await uploadVisualizationParts(<V>(part: Record<string, unknown>, signal?: AbortSignal) =>
        call<V>('/visualizations', { ...part, teamId, conversationId, generation }, signal), file.transfer, response);
    } catch (error) {
      // The commit path can settle this task as text if the channel limit was lowered.
      if (!(error instanceof TeamsApiError) || error.code !== 'VISUALIZATION_TOO_LARGE') throw error;
    }
    const finished = await call<{ status: 'completed'; result: T }>('/visualizations', { ...body, stage: 'commit' });
    if (finished.status !== 'completed') throw new Error('INVALID_DATA');
    return finished.result;
  } finally { await file.close(); }
}

/** Main owns the credential and SDK; IPC carries only typed membership data. */
export class TeamsService {
  private readonly events = new EventEmitter();
  private uid?: string;
  private epoch = 0;
  private authenticationEpoch: number;
  private session?: TeamsFirestoreSession;
  private opening?: Promise<TeamsFirestoreSession>;
  private listRequest?: Promise<{ teams: TeamSummary[] }>;
  private listedMembership?: Map<string, string>;
  private indexWatch?: { stop?: () => void };
  private indexRetry?: ReturnType<typeof setTimeout>;
  private indexDelay = indexRetryMinMs;
  private dataSession?: import('./messageWindow.js').TeamsMessageSession;
  private memoryOnlyMessages = false;
  /** Sessions of hosted Bot services this account's host follows; a new account starts with none. */
  private serviceChat?: { epoch: number; reader: ReturnType<typeof createServiceChatReader> };
  private dataOperation: Promise<void> = Promise.resolve();
  private dataOpening?: Promise<import('./messageWindow.js').TeamsMessageSession>;
  private sdk?: typeof import('./firestore.js');
  private readonly messageLeases = new Map<string, { uid: string; teamId: string; generation: number; conversationId: string; prefetch: boolean; postId?: string }>();
  private readonly rosterLeases = new Map<string, { stop(): void }>();
  private stops = new Map<string, () => void>();
  private failed = new Map<string, number>();
  private hostSignalKeys = new Set<string>();
  private readonly hostSignalRetries = new Map<string, number>();
  private readonly stopAccount: () => void;
  private host?: LocalTeamHost;
  private consent?: DesktopConsent;
  private readonly botDirectories = new Map<string, ReturnType<typeof automaticBots>>();
  attachConsent(consent: DesktopConsent) { this.consent = consent; }
  private hostStatusRequest?: { context: TeamAccountContext; status: Promise<SharedHostStatus> };
  constructor(private readonly account: Account, private readonly config: FirebaseOptions, private readonly base = 'https://lingxios.net',
    private readonly emulator?: TeamsFirestoreOptions['emulator'], private readonly watchSnapshot?: typeof import('firebase/firestore').onSnapshot) {
    this.uid = account.snapshot().user?.uid;
    this.authenticationEpoch = account.sessionEpoch?.() ?? 0;
    this.stopAccount = account.onChanged(() => {
      this.syncAccount();
    });
  }
  private syncAccount(): void {
    const uid = this.account.snapshot().user?.uid, authenticationEpoch = this.account.sessionEpoch?.() ?? 0;
    if (uid === this.uid && authenticationEpoch === this.authenticationEpoch) return;
    const hadAccount = !!this.uid;
    this.uid = uid; this.authenticationEpoch = authenticationEpoch; this.reset();
    // Initial restore has no old workspace to invalidate. The signed-in window opens its own list.
    if (hadAccount) this.events.emit('change', { invalidated: true });
  }
  onChanged(callback: (event: { invalidated?: boolean }) => void): () => void {
    this.events.on('change', callback); return () => { this.events.off('change', callback); };
  }
  onHostWake(callback: (team: string, generation: number, ids: string[]) => void): () => void {
    this.events.on('hostWake', callback);
    return () => { this.events.off('hostWake', callback); };
  }
  onMessagesChanged(callback: (signal?: MessageSignal) => void): () => void { this.events.on('messages', callback); return () => { this.events.off('messages', callback); }; }
  private reset(clearAuthentication = true): void {
    this.epoch++;
    this.botDirectories.clear();
    this.listRequest = undefined;
    this.serviceChat = undefined;
    this.hostStatusRequest = undefined;
    this.listedMembership = undefined;
    clearTimeout(this.indexRetry);
    this.indexRetry = undefined;
    this.indexDelay = indexRetryMinMs;
    this.indexWatch?.stop?.(); this.indexWatch = undefined;
    for (const [leaseId, lease] of this.messageLeases) this.events.emit('snapshot', { leaseId, snapshot: {
      uid: lease.uid, teamId: lease.teamId, generation: lease.generation, kind: 'error', fromCache: true, error: 'INVALID_SESSION',
    } });
    this.host?.revoke();
    for (const stop of this.stops.values()) stop();
    this.releaseRosterWatches('');
    this.stops.clear();
    this.failed.clear(); this.hostSignalKeys.clear(); this.hostSignalRetries.clear(); this.messageLeases.clear();
    const previousData = this.dataSession;
    this.dataSession = undefined; this.dataOpening = undefined;
    this.memoryOnlyMessages = false;
    this.dataOperation = this.dataOperation.then(async () => { await previousData?.close(clearAuthentication); }).catch(() => undefined);
    const previous = this.session; this.session = undefined; this.opening = undefined;
    void previous?.close().catch(() => undefined);
  }

  private watchTeamIndex(session: TeamsFirestoreSession, uid: string): void {
    if (this.indexWatch || this.indexRetry !== undefined) return;
    const epoch = this.epoch, authEpoch = this.authenticationEpoch;
    const accountCurrent = () => this.epoch === epoch && this.session === session && this.uid === uid
      && this.account.snapshot().user?.uid === uid && (this.account.sessionEpoch?.() ?? 0) === authEpoch;
    if (!accountCurrent()) return;
    const { collection, onSnapshot } = this.sdk!;
    const watch: { stop?: () => void } = {};
    let serverRevision = 0;
    let lastServerIndex: Map<string, string> | undefined;
    this.indexWatch = watch;
    const current = () => this.indexWatch === watch && accountCurrent();
    const failed = () => {
      if (!current()) return;
      this.listRequest = undefined;
      this.listedMembership = undefined;
      this.indexWatch = undefined;
      watch.stop?.();
      const delay = this.indexDelay;
      this.indexDelay = Math.min(delay * 2, indexRetryMaxMs);
      const retry = setTimeout(() => {
        if (this.indexRetry !== retry) return;
        this.indexRetry = undefined;
        if (accountCurrent()) this.watchTeamIndex(session, uid);
      }, delay);
      this.indexRetry = retry;
      retry.unref?.();
      if (delay === indexRetryMinMs) this.events.emit('change', { invalidated: true });
    };
    try {
      const stop = onSnapshot(collection(session.db, 'users', uid, 'teams'), { includeMetadataChanges: true }, snapshot => {
        if (!current() || snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites) return;
        const recovering = this.indexDelay > indexRetryMinMs;
        this.indexDelay = indexRetryMinMs;
        const index = membershipIndex(snapshot.docs.map(doc => {
          const { generation, role, duties } = doc.data();
          return { id: doc.id, generation, role, duties: Array.isArray(duties) ? duties : [] };
        }));
        // After a cache transition docChanges can be empty even if the last
        // *server* membership differs from what the SDK put in its cache.
        if (lastServerIndex && !snapshot.docChanges().length && lastServerIndex.size === index.size
          && [...lastServerIndex].every(([id, value]) => index.get(id) === value)) return;
        lastServerIndex = index;
        const revision = ++serverRevision;
        const notify = () => {
          if (!current() || revision !== serverRevision) return;
          const listed = this.listedMembership;
          // An addition can refresh in place. Removed or changed grants must
          // invalidate a previously authorized view before starting a refetch.
          const invalidated = !!listed && [...listed].some(([id, value]) => index.get(id) !== value);
          if (revision === 1 && !recovering && !invalidated && listed?.size === index.size) return;
          this.listRequest = undefined;
          this.events.emit('change', { invalidated });
        };
        // An initial snapshot is a baseline, not a second refresh. If a change
        // raced the initial read, compare after it finishes so we don't miss it.
        if (revision === 1 && !recovering && this.listRequest) void this.listRequest.then(notify, notify);
        else notify();
      }, failed);
      if (this.indexWatch === watch) watch.stop = stop;
      else stop();
    } catch { failed(); }
  }

  private async connect(expectedUid: string): Promise<TeamsFirestoreSession> {
    this.syncAccount();
    const startedEpoch = this.epoch, restoring = !this.uid;
    await this.account.getIdToken(); // Also waits for the saved account to restore.
    this.syncAccount();
    if (!restoring && startedEpoch !== this.epoch) throw new Error('INVALID_SESSION');
    const currentUid = this.account.snapshot().user?.uid;
    if (currentUid !== expectedUid) throw new Error('INVALID_SESSION');
    if (!this.uid) throw new Error('SIGN_IN_REQUIRED');
    const sdk = this.sdk ??= await import('./firestore.js');
    if (this.uid !== expectedUid || startedEpoch !== this.epoch && !restoring) throw new Error('INVALID_SESSION');
    const { openTeamsFirestoreSession } = sdk;
    if (this.session) {
      this.watchTeamIndex(this.session, expectedUid);
      return this.session;
    }
    if (this.opening) return this.opening;
    const uid = this.uid, epoch = this.epoch;
    const opening = (async () => {
      const credential = await this.request<{ uid: string; customToken: string }>('/session', {});
      if (epoch !== this.epoch || credential.uid !== uid) throw new Error('INVALID_SESSION');
      const session = this.session ?? await openTeamsFirestoreSession({ config: this.config, uid, customToken: credential.customToken, emulator: this.emulator });
      if (epoch !== this.epoch) { await session.close(); throw new Error('INVALID_SESSION'); }
      this.session = session;
      this.watchTeamIndex(session, uid);
      return session;
    })();
    this.opening = opening;
    try { return await opening; } finally { if (this.opening === opening) this.opening = undefined; }
  }
  private async connectMessages(uid: string): Promise<import('./messageWindow.js').TeamsMessageSession> {
    this.syncAccount();
    if (this.uid !== uid) throw new Error('INVALID_SESSION');
    if (this.dataSession) return this.dataSession;
    if (this.dataOpening) return this.dataOpening;
    const epoch = this.epoch, previousOperation = this.dataOperation;
    let release!: () => void;
    this.dataOperation = new Promise<void>(resolve => { release = resolve; });
    const opening = (async () => {
      await previousOperation;
      if (epoch !== this.epoch) throw new Error('INVALID_SESSION');
      const { openTeamsMessageSession } = await import('./messageWindow.js');
      if (epoch !== this.epoch) throw new Error('INVALID_SESSION');
      const session = await openTeamsMessageSession({ config: this.config, uid, emulator: this.emulator, memoryOnly: this.memoryOnlyMessages }, () => {
        if (epoch !== this.epoch) return;
        this.dataSession = undefined;
        for (const [key, stop] of this.stops) if (key.startsWith('ui:')) { stop(); this.stops.delete(key); }
      }, async () => {
        // The isolated renderer asks only if its persisted Firebase identity cannot be restored.
        if (epoch !== this.epoch || uid !== this.uid) throw new Error('INVALID_SESSION');
        const credential = await this.request<{ uid: string; customToken: string }>('/session', {});
        if (epoch !== this.epoch || credential.uid !== uid) throw new Error('INVALID_SESSION');
        return credential.customToken;
      });
      if (epoch !== this.epoch) { await session.close(true); throw new Error('INVALID_SESSION'); }
      this.dataSession = session; return session;
    })().finally(release);
    this.dataOpening = opening;
    try { return await opening; } finally { if (this.dataOpening === opening) this.dataOpening = undefined; }
  }
  /** `keepAfterReset` is only for a request whose answer is spent authority that cannot be asked for again (a start permit): the caller already holds the sending account's context and keeps the answer under that account. */
  private async request<T>(path = '', body?: unknown, keepAfterReset = false, signal?: AbortSignal, beforeSend?: () => void): Promise<T> {
    this.syncAccount();
    if (!this.uid) throw new Error('SIGN_IN_REQUIRED');
    const uid = this.uid, epoch = this.epoch;
    const transport = teamsTransport(this.base, async () => {
      this.syncAccount();
      if (epoch !== this.epoch) throw new Error('INVALID_SESSION');
      const token = await this.account.getIdToken();
      this.syncAccount();
      if (epoch !== this.epoch || this.account.snapshot().user?.uid !== uid) throw new Error('INVALID_SESSION');
      return token;
    }, beforeSend ? (url, options) => {
      beforeSend();
      return fetch(url, options);
    } : undefined);
    const result = await transport<T>(path, body, signal);
    this.syncAccount();
    if (!keepAfterReset && (epoch !== this.epoch || this.account.snapshot().user?.uid !== uid)) throw new Error('INVALID_SESSION');
    return result;
  }
  private async checked<T>(expectedUid: string, path = '', body?: unknown, signal?: AbortSignal, beforeSend?: () => void): Promise<T> {
    this.syncAccount();
    const currentUid = this.account.snapshot().user?.uid;
    if (currentUid !== expectedUid) throw new Error('INVALID_SESSION');
    const epoch = this.epoch;
    if (!this.uid) throw new Error('SIGN_IN_REQUIRED');
    const result = await this.request<T>(path, body, false, signal, beforeSend);
    if (epoch !== this.epoch) throw new Error('INVALID_SESSION');
    return result;
  }
  /** The gateway route of dataset commands: the URL the provider host and `live-query` call as the signed-in account. */
  get datasetsUrl(): string { return `${this.base}/v1/teams/datasets`; }
  voiceSession(uid:string) {
    this.syncAccount();
    const epoch=this.epoch;
    return ()=>this.uid===uid && this.epoch===epoch && this.account.snapshot().user?.uid===uid &&
      this.authenticationEpoch===(this.account.sessionEpoch?.()??0);
  }
  async voiceSeat<T>(uid: string, command: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    return this.checked<T>(uid, '/voice', command, signal);
  }

  async datasets<T>(expectedUid: string, request: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    assertDesktopDatasetRequest(request);
    if (request.action === 'teamVisualization') return this.checked<T>(expectedUid, teamVisualizationPath(request.request), request.request, signal);
    if (request.action === 'page') return this.checked<T>(expectedUid, '/dataset-pages', request.request);
    // A signed report is larger than a dataset command, so it has its own route.
    const command = request.command as { action?: unknown } | undefined;
    return this.checked<T>(expectedUid, command?.action === 'publishCapture' ? '/dataset-captures' : '/datasets', request, signal);
  }
  async list(expectedUid: string): Promise<{ teams: TeamSummary[] }> {
    this.syncAccount();
    if (!this.uid) { await this.account.getIdToken(); this.syncAccount(); }
    if (expectedUid !== this.uid) throw new Error('INVALID_SESSION');
    if (this.listRequest) return this.listRequest;
    // HTTP uses the account token directly. Don't serialize it behind the separate
    // Firebase sign-in for the live index, or let a listener outage block a list.
    this.startIndex(expectedUid);
    const request = this.checked<{ teams: TeamSummary[] }>(expectedUid);
    this.listRequest = request;
    try {
      const result = await request;
      if (this.listRequest === request) this.listedMembership = membershipIndex(result.teams);
      return result;
    } finally {
      if (this.listRequest === request) this.listRequest = undefined;
    }
  }
  private startIndex(uid: string): void {
    if (this.indexWatch || this.indexRetry) return;
    const epoch = this.epoch;
    void this.connect(uid).catch(() => {
      if (epoch !== this.epoch || this.indexWatch || this.indexRetry) return;
      const delay = this.indexDelay;
      this.indexDelay = Math.min(delay * 2, indexRetryMaxMs);
      this.indexRetry = setTimeout(() => {
        this.indexRetry = undefined;
        if (epoch === this.epoch) this.startIndex(uid);
      }, delay);
      this.indexRetry.unref?.();
    });
  }
  heartbeat(expectedUid: string) {
    return this.checked<{ now: number }>(expectedUid, '/presence', {});
  }
  async detail(teamId: string, expectedUid: string): Promise<TeamDetail> {
    if (!/^[A-Za-z0-9_-]{8,64}$/u.test(teamId)) throw new Error('INVALID_INPUT');
    return this.checked<TeamDetail>(expectedUid, `/${teamId}`);
  }
  async watchTeamRoster(leaseId: string, uid: string, scope: MessageScope, presence = false): Promise<void> {
    if (typeof scope.teamId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/u.test(scope.teamId)
      || !Number.isSafeInteger(scope.generation) || scope.generation < 1) throw new Error('INVALID_INPUT');
    this.syncAccount();
    if (uid !== this.uid) throw new Error('INVALID_SESSION');
    this.rosterLeases.get(leaseId)?.stop();
    const lease = { stop: () => {} };
    this.rosterLeases.set(leaseId, lease);
    try {
      const session = await this.connect(uid);
      if (this.rosterLeases.get(leaseId) !== lease) return;
      if (presence) {
        lease.stop = watchFirestorePresence(this.sdk!, session.db, scope as PresenceScope, snapshot => {
          if (this.rosterLeases.get(leaseId) === lease) this.events.emit('roster', { leaseId, snapshot, presence: true });
        });
        return;
      }
      lease.stop = watchFirestoreTeamRoster(this.sdk!, session.db, scope.teamId, snapshot => {
        if (this.rosterLeases.get(leaseId) === lease) this.events.emit('roster', { leaseId, snapshot });
      });
    } catch (error) {
      if (this.rosterLeases.get(leaseId) === lease) this.rosterLeases.delete(leaseId);
      throw error;
    }
  }
  releaseRosterWatches(prefix: string): void {
    for (const [key, lease] of this.rosterLeases) if (key.startsWith(prefix)) {
      this.rosterLeases.delete(key);
      lease.stop();
    }
  }
  onRosterSnapshot(callback: (event: { leaseId: string; snapshot: TeamRosterSnapshot | PresenceUpdate; presence?: true }) => void): () => void {
    this.events.on('roster', callback); return () => { this.events.off('roster', callback); };
  }
  /** The account's Firestore session with the SDK that opened it: Friends' owner-only listeners run in it, and nothing else here is exposed. */
  async firestore(expectedUid: string): Promise<{ db: Firestore; sdk: typeof import('./firestore.js') }> {
    const session = await this.connect(expectedUid);
    return { db: session.db, sdk: this.sdk! };
  }
  private async senderConsent(command: Parameters<typeof senderBotRoute>[0]) {
    const consent = this.consent;
    if (!consent) return;
    this.syncAccount();
    const resolve = () => senderBotRoute(command, this.botDirectories.get(command.teamId + '/' + command.generation));
    const route = resolve();
    if (!route && command.action !== 'mutate' && command.action !== 'submit') return;
    try {
      const owner = route ? consent.captureOwner() : undefined;
      if (route) await consent.request(route);
      return {
        recipients: route?.remote?.targets,
        beforeSend: () => {
          try {
            owner?.();
            const current = resolve();
            if (JSON.stringify(route?.remote) !== JSON.stringify(current?.remote)) throw new Error();
            if (current) consent.assert(current);
          } catch { throw new Error('AI_CONSENT_REQUIRED'); }
        },
      };
    } catch {
      // A permanent refusal keeps the outbox from auto-retrying a declined message.
      throw new Error('AI_CONSENT_REQUIRED');
    }
  }
  async messages<T>(command: MessageCommand, expectedUid: string, signal?: AbortSignal): Promise<T> {
    if (this.account.snapshot().user?.uid !== expectedUid) throw new Error('INVALID_SESSION');
    if (!command || !/^[A-Za-z0-9_-]{8,64}$/u.test(command.teamId) || !Number.isSafeInteger(command.generation) || command.generation < 1) throw new Error('INVALID_INPUT');
    if ('schemaVersion' in command) {
      if (command.schemaVersion !== 1 || !['listSharedBots', 'createConversation', 'submit', 'pauseSharedBot', 'deleteSharedBot', 'answerWait', 'cancelTask', 'getTask', 'listTasks', 'listChatSchedules', 'changeChatSchedule', 'listTriage', 'listHeldReplies', 'approveReply', 'rejectReply', 'readArtifact', 'listArtifactRevisions', 'reviseArtifact', 'listOperations', 'resolveOperation', 'readList', 'writeList', 'listHistory', 'decideWait', 'setConversationPolicy', 'setConversationAutoReply', 'setConversationBotScope', 'endTransfer',
        'createUpload', 'putUploadParts', 'finalizeUpload', 'cancelUpload', 'readAttachmentParts', 'revokeAttachment', 'retryReplyVoice'].includes(command.action)) throw new Error('INVALID_INPUT');
      if (command.action === 'pauseSharedBot') this.host?.stopBinding(command.teamId, command.payload.sharedBotId);
    } else if (!['create', 'read', 'readStates', 'mutate', 'channelSettings', 'history', 'noticeMessage', 'postHistory', 'postInteraction'].includes(command.action)) throw new Error('INVALID_INPUT');
    // Only the main process can stamp a human post with its approved implicit recipients.
    // Reject a renderer-supplied stamp, even on a retry with a previously approved command ID.
    if ('approvedAutoReplyBotIds' in command || (command.action === 'submit' && command.payload && 'approvedAutoReplyBotIds' in command.payload))
      throw new Error('INVALID_INPUT');
    const authorization = this.consent ? await this.senderConsent(command) : undefined;
    const autoPost = command.action === 'mutate' && command.operation === 'create' ? command
      : command.action === 'submit' && !command.payload.targets.length ? command.payload : undefined;
    const recipients = this.consent ? authorization?.recipients
      : autoPost && this.botDirectories.get(command.teamId + '/' + command.generation)?.get(autoPost.conversationId);
    const body = autoPost && recipients?.length
      ? command.action === 'submit'
        ? { ...command, payload: { ...command.payload, approvedAutoReplyBotIds: [...recipients] } }
        : { ...command, approvedAutoReplyBotIds: [...recipients] }
      : command;
    await this.connect(expectedUid);
    signal?.throwIfAborted();
    const result = await this.checked<T>(expectedUid, '/messages', body, signal, authorization?.beforeSend);
    if (command.action === 'deleteSharedBot') this.host?.stopBinding(command.teamId, command.payload.sharedBotId);
    if (['create','mutate','createConversation','submit','pauseSharedBot', 'deleteSharedBot','answerWait','cancelTask','approveReply','rejectReply','setConversationPolicy','setConversationAutoReply','setConversationBotScope','endTransfer','revokeAttachment','changeChatSchedule'].includes(command.action)) this.events.emit('messages');
    return result;
  }
  async historyPage(uid:string,scope:MessageScope,conversationId:string,beforeSeq:number):Promise<TeamMessage[]> {
    validateHistoryPage(scope,conversationId,beforeSeq);
    const context=this.hostContext();
    if(!context || context.uid!==uid)throw new Error('INVALID_SESSION');
    const session=await this.connectMessages(uid);
    this.assertHostContext(context);
    const result=await session.historyPage(scope,conversationId,beforeSeq);
    this.assertHostContext(context);
    return result;
  }
  async watchMessages(leaseId: string, uid: string, scope: { teamId: string; generation: number }, conversationId: string, prefetch = false, postId?: unknown): Promise<void> {
    if (postId !== undefined && (typeof postId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/u.test(postId) || !conversationId || prefetch)) throw new Error('INVALID_INPUT');
    if (!/^[A-Za-z0-9_-]{8,64}$/u.test(scope.teamId) || !Number.isSafeInteger(scope.generation) || scope.generation < 1
      || (prefetch && !conversationId)
      || conversationId !== '' && !/^[A-Za-z0-9_-]{8,64}$/u.test(conversationId)) throw new Error('INVALID_INPUT');
    this.syncAccount();
    if (uid !== this.uid) throw new Error('INVALID_SESSION');
    const lease = { uid, ...scope, conversationId, prefetch, ...(typeof postId === 'string' ? { postId } : {}) };
    this.messageLeases.set(leaseId, lease);
    try {
      await this.connectMessages(uid);
      if (this.messageLeases.get(leaseId) === lease) this.syncMessageWatches();
    } catch (error) { if (this.messageLeases.get(leaseId) === lease) this.messageLeases.delete(leaseId); throw error; }
  }
  watchesBotTeam(prefix: string, team: string, generation?: number) {
    for (const [key, lease] of this.messageLeases)
      if (key.startsWith(prefix) && lease.uid === this.uid && lease.teamId === team && lease.generation === generation) return true;
    return false;
  }
  releaseMessageWatches(prefix: string): void {
    for (const key of this.messageLeases.keys()) if (key.startsWith(prefix)) this.messageLeases.delete(key);
    this.syncMessageWatches();
  }
  private syncMessageWatches(): void {
    const data = this.dataSession;
    if (!data) return;
    const wanted = new Map([...this.messageLeases].filter(([, lease]) => lease.uid === this.uid).map(([id, lease]) => [`ui:${id}`, lease]));
    for (const [key, stop] of this.stops) if (key.startsWith('ui:') && !wanted.has(key)) { stop(); this.stops.delete(key); }
    const epoch = this.epoch;
    for (const [key, lease] of wanted) if (!this.stops.has(key)) this.stops.set(key, data.watch(key, lease, lease.conversationId, snapshot => {
      const leaseId = key.slice(3);
      if (epoch !== this.epoch || this.dataSession !== data || this.messageLeases.get(leaseId) !== lease) return;
      if (snapshot.kind === 'error' && snapshot.error === 'STALE_MEMBERSHIP' && snapshot.initialMemberMissing && !snapshot.fromCache) {
        void this.verifyMissingMember(leaseId, snapshot);
        return;
      }
      if (snapshot.kind === 'directory')
        this.botDirectories.set(lease.teamId + '/' + lease.generation, automaticBots(snapshot.conversations));
      this.events.emit('snapshot', { leaseId, snapshot });
      if (snapshot.kind === 'signal' || snapshot.kind === 'error') this.events.emit('messages', snapshot.kind === 'signal' ? snapshot.signal : undefined);
    }, lease.prefetch, lease.postId));
  }
  /** A persisted Firestore no-document can mask an older, still-valid membership even on a server snapshot.
   * Check it in main's independent memory cache before a stale verdict can discard the UI's pending sends. */
  private async verifyMissingMember(leaseId: string, snapshot: Extract<MessageSnapshot, { kind: 'error' }>): Promise<void> {
    const data = this.dataSession, lease = this.messageLeases.get(leaseId), epoch = this.epoch;
    if (!data || !lease) return;
    const current = () => this.epoch === epoch && this.dataSession === data && this.messageLeases.get(leaseId) === lease;
    const reject = (error: string, retryable = false) => {
      if (current()) this.events.emit('snapshot', { leaseId, snapshot: { ...snapshot, error, retryable } });
    };
    try {
      const { db, sdk } = await this.firestore(lease.uid);
      if (!current()) return;
      const member = await sdk.getDoc(sdk.doc(db, 'teams', lease.teamId, 'members', lease.uid));
      this.syncAccount();
      if (!current()) return;
      if (member.metadata.fromCache) return reject('MESSAGE_LISTENER_FAILED', true);
      if (member.data()?.generation !== lease.generation) return reject('STALE_MEMBERSHIP');
    } catch (error) {
      if ((error as { code?: string })?.code === 'permission-denied') return reject('MEMBERSHIP_REQUIRED');
      return reject('MESSAGE_LISTENER_FAILED', true);
    }
    if (this.memoryOnlyMessages) return reject('MESSAGE_LISTENER_FAILED');
    // Keep disk data intact. Reopen once per account session and subscribe again under the same UID.
    this.memoryOnlyMessages = true;
    this.dataSession = undefined;
    for (const [key, stop] of this.stops) if (key.startsWith('ui:')) { stop(); this.stops.delete(key); }
    this.dataOperation = this.dataOperation.then(() => data.close()).catch(() => undefined);
    try {
      await this.connectMessages(lease.uid);
      if (epoch === this.epoch) this.syncMessageWatches();
    } catch {
      if (epoch !== this.epoch) return;
      for (const [id, pending] of this.messageLeases) this.events.emit('snapshot', { leaseId: id, snapshot: {
        uid: pending.uid, teamId: pending.teamId, generation: pending.generation,
        kind: 'error', fromCache: true, error: 'MESSAGE_LISTENER_FAILED', retryable: true,
      } });
    }
  }
  onMessageSnapshot(callback: (event: { leaseId: string; snapshot: MessageSnapshot }) => void): () => void {
    this.events.on('snapshot', callback); return () => { this.events.off('snapshot', callback); };
  }
  attachHost(host: LocalTeamHost): void { if (this.host) throw new Error('TEAM_HOST_ALREADY_ATTACHED'); this.host = host; }
  localBots(uid: string): Promise<LocalPublishableBot[]> { this.assertHostContext({ uid, epoch: this.epoch }); if (!this.host) throw new Error('TEAM_HOST_UNAVAILABLE'); return this.host.localBots(uid); }
  selectSharedFiles(uid: string, instanceId: string): Promise<SelectedSharedFile[]> { this.assertHostContext({ uid, epoch: this.epoch }); if (!this.host) throw new Error('TEAM_HOST_UNAVAILABLE'); return this.host.selectSharedFiles(uid, instanceId); }
  hostStatus(uid: string): Promise<SharedHostStatus> {
    const context = { uid, epoch: this.epoch };
    this.assertHostContext(context);
    if (!this.host) throw new Error('TEAM_HOST_UNAVAILABLE');
    const running = this.hostStatusRequest;
    if (running?.context.uid === uid && running.context.epoch === context.epoch) return running.status;
    const status = this.host.status(uid).then(value => {
      this.assertHostContext(context);
      return value;
    }).finally(() => {
      if (this.hostStatusRequest?.status === status) this.hostStatusRequest = undefined;
    });
    this.hostStatusRequest = { context, status };
    return status;
  }
  publishedKnowledge(uid: string, teamId: string, sharedBotId: string): Promise<PublishedKnowledge> { this.assertHostContext({ uid, epoch: this.epoch }); if (!this.host) throw new Error('TEAM_HOST_UNAVAILABLE'); return this.host.publishedKnowledge(uid, teamId, sharedBotId); }
  triageTargets(uid: string, instanceId: string): Promise<TriageTarget[]> { this.assertHostContext({ uid, epoch: this.epoch }); if (!this.host) throw new Error('TEAM_HOST_UNAVAILABLE'); return this.host.triageTargets(uid, instanceId); }
  triageLog(uid: string, request: TriageLogRequest): Promise<TriageLogPage> { this.assertHostContext({ uid, epoch: this.epoch }); if (!this.host) throw new Error('TEAM_HOST_UNAVAILABLE'); return this.host.triageLog(uid, request); }
  datasetBotProgram(uid: string, scope: DatasetBotScope): Promise<DatasetTaskProgram> {
    this.assertHostContext({ uid, epoch: this.epoch });
    if (!this.host?.datasetBotProgram) throw new Error('TEAM_HOST_UNAVAILABLE');
    return this.host.datasetBotProgram(uid, scope);
  }
  publishLocalBot(uid: string, input: PublishLocalBotInput): Promise<{ sharedBotId: string; revision: number }> {
    this.assertHostContext({ uid, epoch: this.epoch }); if (!this.host) throw new Error('TEAM_HOST_UNAVAILABLE'); return this.host.publishLocalBot(uid, input);
  }
  /** A handover changes what every Bot list shows, so the pages are told as after any other change. */
  async offerSharedBot(uid: string, input: OfferSharedBotInput): Promise<void> {
    this.assertHostContext({ uid, epoch: this.epoch }); if (!this.host) throw new Error('TEAM_HOST_UNAVAILABLE');
    try { await this.host.offerSharedBot(uid, input); } finally { this.events.emit('messages'); }
  }
  async acceptSharedBot(uid: string, input: AcceptSharedBotInput): Promise<{ sharedBotId: string; revision: number }> {
    this.assertHostContext({ uid, epoch: this.epoch }); if (!this.host) throw new Error('TEAM_HOST_UNAVAILABLE');
    try { return await this.host.acceptSharedBot(uid, input); } finally { this.events.emit('messages'); }
  }
  /** Main-only capabilities; no IPC branch exposes these methods or commands. */
  hostContext(): TeamAccountContext | undefined { this.syncAccount(); return this.uid && this.account.snapshot().user?.uid === this.uid ? { uid: this.uid, epoch: this.epoch } : undefined; }
  assertHostContext(context: TeamAccountContext): void {
    this.syncAccount();
    if (!this.uid || context.uid !== this.uid || context.epoch !== this.epoch || this.account.snapshot().user?.uid !== context.uid) throw new Error('INVALID_SESSION');
  }
  async hostBotDataset(context: TeamAccountContext, proof: TeamDataProof,
    operation: Record<string, unknown>, logicalStepId?: string): Promise<Record<string, unknown>> {
    this.assertHostContext(context);
    const result = await this.checked<Record<string, unknown>>(context.uid, '/datasets',
      { action: 'botDataset', ...proof, operation, ...(logicalStepId ? { logicalStepId } : {}) });
    this.assertHostContext(context);
    return result;
  }

  async hostDataOffers(context: TeamAccountContext, proof: TeamDataProof): Promise<TeamDatasetOffer[]> {
    if (process.env.LINGXI_DATA_BOT_TOOLS !== '1') return [];
    this.assertHostContext(context);
    const result = await this.checked<{ datasets: TeamDatasetOffer[] }>(context.uid, '/datasets', { action: 'botDataOffers', ...proof });
    this.assertHostContext(context);
    const values = result.datasets;
    if (!Array.isArray(values) || values.length > 32
      || new Set(values.map(value => value?.dataset)).size !== values.length
      || values.some(value => !value || !/^[A-Za-z0-9_-]{1,64}$/u.test(value.dataset)
        || !Number.isSafeInteger(value.version) || value.version < 1 || typeof value.write !== 'boolean')) throw new Error('TEAM_HOST_PROTOCOL');
    return values;
  }

  async hostDataOperation(context: TeamAccountContext, proof: TeamDataProof, accessVersion: number,
    operation: Record<string, unknown>, stepId?: string): Promise<Record<string, unknown>> {
    this.assertHostContext(context);
    const result = await this.checked<Record<string, unknown>>(context.uid, '/datasets',
      { action: 'botDataOperation', ...proof, accessVersion, operation, ...(stepId ? { stepId } : {}) });
    this.assertHostContext(context);
    return result;
  }

  async watchHostChatSchedules(context: TeamAccountContext, bot: { teamId: string; sharedBotId: string; generation: number; ownerSince: number },
    next: (update: HostScheduleFeedUpdate) => void, failed: (error: unknown) => void): Promise<() => void> {
    this.assertHostContext(context);
    const session = await this.connect(context.uid); this.assertHostContext(context);
    return watchSharedBotScheduleFeed(this.sdk!, session.db, context.uid, bot, next, failed,
      () => context.epoch === this.epoch, this.watchSnapshot);
  }

  reconcileHostSignals(bindings: Iterable<{ teamId: string; generation: number }>): void {
    const wanted = new Set(Array.from(bindings, b => "host:signals:" + b.teamId + ":" + b.generation));
    this.hostSignalKeys = wanted;
    for (const [key, stop] of this.stops) {
      if (!key.startsWith('host:signals:') || wanted.has(key)) continue;
      this.stops.delete(key);
      stop();
    }
    for (const key of this.hostSignalRetries.keys()) if (!wanted.has(key)) this.hostSignalRetries.delete(key);
  }

  async hostMessages<T>(context: TeamAccountContext, command: Record<string, unknown>, openVisualization?: OpenBotVisualization, signal?: AbortSignal, view?: 'scope'): Promise<T> {
    this.assertHostContext(context);
    if (command.schemaVersion !== 1 || ![
      'listSharedBots', 'publishSharedBot', 'heartbeatDeployment', 'activateDeployment', 'listHostTasks', 'publishChannelMessage',
      'claimChatSchedule', 'failScheduledPreparation', 'prepareTask', 'validateTask', 'checkTask', 'startTask', 'completeTask', 'holdReply', 'pauseTask', 'continueTask', 'getHostTask',
      'readTaskList', 'hostChatSchedule', 'recordOperation', 'writeTaskList', 'readAttachmentParts', 'claimReplyVoice', 'finishReplyVoice',
      'putTransferPart', 'offerTransfer', 'acceptTransfer', 'readTransferPart', 'completeTransfer', 'declineTask', 'recordTriage', 'listTriage', 'bidReply', 'delegateTask', 'detachDelegation',
    ].includes(command.action as string)) throw new Error('INVALID_INPUT');
    const session = await this.connect(context.uid); this.assertHostContext(context);
    const { collection, onSnapshot } = this.sdk!;
    if (command.action === 'listHostTasks' && typeof command.teamId === 'string') {
      const key = `host:signals:${command.teamId}:${command.generation}`;
      if (this.hostSignalKeys.has(key) && !this.stops.has(key) && (this.hostSignalRetries.get(key) ?? 0) <= Date.now()) {
        this.hostSignalRetries.delete(key);
        let detach: (() => void) | undefined;
        const stop = () => detach?.();
        const current = () => context.epoch === this.epoch && this.stops.get(key) === stop;
        this.stops.set(key, stop);
        try {
          detach = (this.watchSnapshot ?? onSnapshot)(collection(session.db, 'teams', command.teamId, 'signals'), { includeMetadataChanges: true }, snapshot => {
            if (!current() || snapshot.metadata.fromCache) return;
            const ids = snapshot.docChanges().flatMap(change =>
              change.type === 'removed' || change.doc.data().presenceOnly ? [] : [change.doc.id]);
            if (ids.length) this.events.emit('hostWake', command.teamId, command.generation, ids);
          }, () => {
            if (!current()) return;
            this.stops.delete(key);
            this.hostSignalRetries.set(key, Date.now() + 30_000);
            stop();
            this.events.emit('change', { invalidated: true });
          });
          if (!current()) stop();
        } catch (error) {
          if (current()) this.stops.delete(key);
          throw error;
        }
      }
    }
    // The server grants a model permit (first start or continue) once and answers a replay with `execute: false`: an account reset while the request is in flight must
    // still hand the permit to the connector, which saves it under the sending account and ends the task. Every other answer is discarded once the account moved on.
    // The context was asserted just above with no await since, so the request is sent under it.
    if (command.action === 'startTask' || command.action === 'continueTask') return this.request<T>('/messages', command, true);
    if (command.action === 'completeTask' && command.payload && typeof command.payload === 'object' && 'visualization' in command.payload) {
      return completeBotVisualization<T>(command, openVisualization, <V>(path: string, body: Record<string, unknown>, signal?: AbortSignal) => {
        this.assertHostContext(context);
        return this.checked<V>(context.uid, path, body, signal);
      });
    }
    // An older backend ignores the query and returns the complete validated context.
    const path = command.action === 'validateTask' && view === 'scope' ? '/messages?view=scope' : '/messages';
    const result = await this.checked<T>(context.uid, path, command, signal); this.assertHostContext(context); return result;
  }
  /** UI and every Bot read through the same UID/project message service and SDK cache. */
  async hostReadChat(context: TeamAccountContext, request: ChatReadRequest): Promise<ChatReadResult> {
    this.assertHostContext(context);
    // A hosted Bot service's sessions are read through the API: its records are not readable directly.
    if (isServiceId(request.teamId)) {
      if (this.serviceChat?.epoch !== context.epoch) this.serviceChat = { epoch: context.epoch, reader: createServiceChatReader(async command => {
        this.assertHostContext(context);
        const page = await this.checked(context.uid, '/messages', command);
        this.assertHostContext(context);
        return page;
      }) };
      const result = await this.serviceChat.reader.read(request); this.assertHostContext(context); return result;
    }
    const session = await this.connectMessages(context.uid); this.assertHostContext(context);
    const result = await session.read(request); this.assertHostContext(context); return result;
  }
  async execute(command: TeamCommand, expectedUid: string): Promise<TeamResult> {
    const result = await this.checked<TeamResult>(expectedUid, teamCommandPath(command), command);
    // A read started before a successful mutation cannot satisfy its follow-up refresh.
    this.listRequest = undefined;
    return result;
  }
  /** A caller's session or task command in a hosted Bot service's scope. Only what a caller may send there leaves this computer. */
  async serviceMessages<T>(command: unknown, expectedUid: string): Promise<T> {
    if (this.account.snapshot().user?.uid !== expectedUid) throw new Error('INVALID_SESSION');
    if (!isServiceMessageCommand(command)) throw new Error('INVALID_INPUT');
    const authorization = this.consent ? await this.senderConsent(command) : undefined;
    return this.checked<T>(expectedUid, '/messages', command, undefined, authorization?.beforeSend);
  }
  /** A command about a hosted Bot service itself (`/v1/services`). */
  async services<T>(command: ServiceCommand, expectedUid: string): Promise<T> {
    if (!['createService', 'updateService', 'setServiceOnline', 'withdrawService', 'getService', 'enterService', 'leaveService', 'reportService', 'listServices'].includes(command?.action)) throw new Error('INVALID_INPUT');
    this.syncAccount(); if (this.account.snapshot().user?.uid !== expectedUid || !this.uid) throw new Error('INVALID_SESSION');
    const uid = this.uid, epoch = this.epoch;
    const result = await servicesTransport(this.base, async () => {
      this.syncAccount(); if (epoch !== this.epoch) throw new Error('INVALID_SESSION');
      const token = await this.account.getIdToken();
      this.syncAccount(); if (epoch !== this.epoch || this.account.snapshot().user?.uid !== uid) throw new Error('INVALID_SESSION');
      return token;
    })<T>(command);
    this.syncAccount(); if (epoch !== this.epoch || this.account.snapshot().user?.uid !== uid) throw new Error('INVALID_SESSION');
    return result;
  }
  close(): void { this.stopAccount(); this.host?.close(); this.host = undefined; this.reset(false); this.events.removeAllListeners(); }
}
