import type { DatasetBindingDraft, DatasetBotScope } from './dataset-run.js';
import { teamInviteOrigin } from '../deep-links/index.js';
import type { AccountTeamOutbox } from './account-outbox.js';
import type { DataProviderCommand, DataProvidersApi } from './data-providers.js';
import type { MessageApi, MessageCommand, MessageScope, TeamMessage } from './messages';
import type { LocalPublishableBot, SelectedSharedFile, PublishLocalBotInput, PublishedKnowledge, SharedHostStatus, OfferSharedBotInput, AcceptSharedBotInput, TriageLogPage, TriageLogRequest, TriageTarget } from './execution';
export * from './execution';
export type TeamRole = 'owner' | 'admin' | 'member';
export const TEAM_DUTIES = ['editProfile', 'manageMembers', 'manageInvites', 'assignChannelDuties'] as const;
export type TeamDuty = typeof TEAM_DUTIES[number];
export const hasTeamDuty = (member: Pick<TeamSummary, 'role' | 'duties'> | undefined, duty: TeamDuty) =>
  member?.role === 'owner' || (member?.role === 'admin' && member.duties?.includes(duty) === true);
export interface TeamSummary { id: string; name: string; memberCount: number; role: TeamRole; generation: number; duties?: TeamDuty[] }
export type PresenceScope = MessageScope & { ids: string[] };
export type PresenceUpdate = { unverified: true } | { rows: { uid: string; online: boolean }[] } | { error: 'denied' | 'temporary' };
export interface TeamMember { uid: string; displayName: string; role: TeamRole; generation: number; duties?: TeamDuty[]; dutyRevision?: number }
export interface InviteLink { id: string; name: string; code: string; expiresAt: string; uses: number; maxUses: number; revoked: boolean }
export interface InviteOptions { name: string; maxUses: number; ttlSeconds: number }
export interface TeamInvite extends InviteLink { role: 'admin' | 'member' }
export interface InvitePage<T extends InviteLink = InviteLink> { invites: T[]; nextInviteId?: string }
/** Team-scoped settings. The avatar is a bounded square PNG thumbnail, encoded as base64. */
export interface TeamProfile { version: number; description: string; avatar: string | null }
export type TeamProfileChanges = Partial<Pick<TeamProfile, 'description' | 'avatar'> & Pick<TeamSummary, 'name'>>;
export interface TeamDetail extends InvitePage<TeamInvite> { team: TeamSummary; members: TeamMember[]; profile?: TeamProfile; rosterRevision?: string; inviteRevision?: string }
export type TeamRosterSnapshot = { revision: string } | { invalidated: true; terminal?: true };
export interface TeamRemovalBot { id: string; name: string; revision: number }
type TeamMemberCommand = { teamId: string; uid: string; generation: number };
export type TeamCommand =
  | { action: 'create'; teamId: string; name: string }
  | { action: 'delete'; teamId: string }
  | ({ action: 'invite'; teamId: string; requestId: string; role: 'admin' | 'member' } & InviteOptions)
  | { action: 'revokeInvite'; teamId: string; inviteId: string }
  | { action: 'listInvites'; teamId: string; afterInviteId: string }
  | { action: 'join'; code: string; requestId: string; expectedTeamId?: string }
  | { action: 'leave'; teamId: string; generation: number }
  | ({ action: 'remove' } & TeamMemberCommand)
  | ({ action: 'removalBlockers' } & TeamMemberCommand)
  | ({ action: 'pauseRemovalBot'; actorGeneration: number; botId: string; revision: number } & TeamMemberCommand)
  | { action: 'updateProfile'; teamId: string; generation: number; version: number; changes: TeamProfileChanges }
  | { action: 'role'; teamId: string; uid: string; generation: number; role: 'admin' | 'member'; duties: TeamDuty[]; expectedDutyRevision: number }
  /** The owner gives the team to a current member and stays as an admin. Bots, Chats and model accounts stay where they are. */
  | { action: 'handOver'; teamId: string; uid: string; generation: number; expectedDutyRevision: number; requestId: string };
export interface TeamResult extends Partial<InvitePage<TeamInvite>> { teamId?: string; code?: string; generation?: number; alreadyMember?: boolean; ok?: boolean; blockingBots?: TeamRemovalBot[] }
export function teamCommandPath(command: TeamCommand): string {
  return command.action === 'updateProfile' ? `/${encodeURIComponent(command.teamId)}/profile` : '';
}
export type VoiceAdmission = {action:'capabilities'} | {action:'joinRoom';teamId:string;conversationId:string;generation:number;channelGeneration?:number};
export type RoomMedia = {handle:string;channel:string;action:'open'|'send'|'close';data?:string|ArrayBuffer};
export type RoomFrame = {channel:string;type:'open'|'close'}|{channel:string;type:'data';data:string|ArrayBuffer};
export type VoiceResponse = {rooms:boolean}|{ticket:string;url:string};
export interface TeamsApi extends MessageApi {
  teamVoice?(request:VoiceAdmission):Promise<VoiceResponse>;
  roomSocket?(handle:string):import('./team-call').TeamSocket;
  readonly inviteProjectId?: string;
  outbox?: AccountTeamOutbox;
  channelNotification?(scope: MessageScope, conversationId: string, mode?: import('../inbox/contracts').NotificationMode): Promise<import('../inbox/contracts').NotificationMode>;
  datasets?<T>(request: Record<string, unknown>, signal?: AbortSignal): Promise<T>;
  approveDatasetTask?(draft: DatasetBindingDraft): Promise<{ permit: string; planDigest: string }>;
  revokeBotDatasetTask?(scope: DatasetBotScope): Promise<void>;

  /** The Data providers on this computer (Desktop only): databases and folders behind live datasets. */
  providers?: DataProvidersApi;
  openBotMarket?(): Promise<void>;
  localBots?(): Promise<LocalPublishableBot[]>;
  selectSharedFiles?(instanceId: string): Promise<SelectedSharedFile[]>;
  /** The role and files of a Bot this Desktop publishes; absent off Desktop. */
  publishedKnowledge?(teamId: string, sharedBotId: string): Promise<PublishedKnowledge>;
  publishLocalBot?(input: PublishLocalBotInput): Promise<{ sharedBotId: string; revision: number }>;
  /** Offer a Bot this Desktop publishes to another member; absent off Desktop, where its role and files are not held. */
  offerSharedBot?(input: OfferSharedBotInput): Promise<void>;
  /** Take over a Bot offered to this person, hosted by one of this Desktop's Bots; absent off Desktop. */
  acceptSharedBot?(input: AcceptSharedBotInput): Promise<{ sharedBotId: string; revision: number }>;
  /** How this Desktop serves the Bots it publishes; absent off Desktop. */
  hostStatus?(): Promise<SharedHostStatus>;
  /** Change what keeps this Desktop serving while its owner is away. The system may still ask the owner to allow opening at login. */
  setHostBackground?(change: { openAtLogin?: boolean; keepAwake?: boolean }): Promise<void>;
  /** Show where the system lets the owner allow the app to open at login. */
  openLoginItems?(): Promise<void>;
  /** Hosted Bot services (Bots offered outside Teams): a command about a service, and a session or task command in a service's scope. */
  services?<T>(command: import('./hosted-service.js').ServiceCommand): Promise<T>;
  serviceMessages?<T>(command: Record<string, unknown> & { serviceId: string; generation: number; action: string }): Promise<T>;
  list(): Promise<{ teams: TeamSummary[] }>;
  heartbeat?(): Promise<{ now: number; renewAfterMs?: number }>;
  watchPresence?(scope: PresenceScope, next: (update: PresenceUpdate) => void): () => void;
  detail(teamId: string): Promise<TeamDetail>;
  watchTeamRoster?(scope: MessageScope, next: (snapshot: TeamRosterSnapshot) => void): () => void;
  execute(command: TeamCommand): Promise<TeamResult>;
  /** An invalidated selection must be hidden immediately, before refetching. */
  onChanged(callback: (event: { invalidated?: boolean }) => void): () => void;
}
export interface DesktopTeamsApi {
  teamVoice(uid:string,request:VoiceAdmission):Promise<VoiceResponse>;
  roomMedia(uid:string,command:RoomMedia):Promise<void>;
  onRoomFrame(callback:(data:RoomFrame)=>void):()=>void;
  readonly inviteProjectId?: string;
  datasets<T>(uid: string, request: Record<string, unknown>, readId?: string): Promise<T>;
  cancelVisualizationRead?(uid: string, readId: string): Promise<void>;
  approveDatasetTask(uid: string, draft: DatasetBindingDraft): Promise<{ permit: string; planDigest: string }>;
  revokeScheduledDatasetTask(uid: string, task: string): Promise<void>;
  revokeBotDatasetTask(uid: string, scope: DatasetBotScope): Promise<void>;

  dataProviders(uid: string, command: DataProviderCommand): Promise<unknown>;
  openBotMarket(uid: string): Promise<void>;
  localBots(uid: string): Promise<LocalPublishableBot[]>;
  selectSharedFiles(uid: string, instanceId: string): Promise<SelectedSharedFile[]>;
  publishedKnowledge(uid: string, teamId: string, sharedBotId: string): Promise<PublishedKnowledge>;
  /** The Teams a local Bot of this Desktop is published to, and one page of the auto-reply log of one of them. */
  triageTargets(uid: string, instanceId: string): Promise<TriageTarget[]>;
  triageLog(uid: string, request: TriageLogRequest): Promise<TriageLogPage>;
  publishLocalBot(uid: string, input: PublishLocalBotInput): Promise<{ sharedBotId: string; revision: number }>;
  hostStatus(uid: string): Promise<SharedHostStatus>;
  offerSharedBot(uid: string, input: OfferSharedBotInput): Promise<void>;
  acceptSharedBot(uid: string, input: AcceptSharedBotInput): Promise<{ sharedBotId: string; revision: number }>;
  list(uid: string): Promise<{ teams: TeamSummary[] }>;
  heartbeat?(uid: string): Promise<{ now: number } | { retryAfterMs: number }>;
  watchPresence?(uid: string, scope: PresenceScope, next: (update: PresenceUpdate) => void): () => void;
  detail(uid: string, teamId: string): Promise<TeamDetail>;
  watchTeamRoster?(uid: string, scope: MessageScope, next: (snapshot: TeamRosterSnapshot) => void): () => void;
  execute(uid: string, command: TeamCommand): Promise<TeamResult>;
  onChanged: TeamsApi['onChanged'];
  messages<T>(uid: string, command: MessageCommand, readId?: string): Promise<T>;
  cancelBotRead?(uid: string, readId: string): Promise<void>;
  historyPage?(uid:string,scope:MessageScope,conversationId:string,beforeSeq:number):Promise<TeamMessage[]>;
  services<T>(uid: string, command: import('./hosted-service.js').ServiceCommand): Promise<T>;
  serviceMessages<T>(uid: string, command: Record<string, unknown> & { serviceId: string; generation: number; action: string }): Promise<T>;
  onMessagesChanged: MessageApi['onMessagesChanged'];
  watchMessages(uid: string, scope: import('./messages').MessageScope, conversationId: string, next: (snapshot: import('./messages').MessageSnapshot) => void, postId?: string): () => void;
  prefetchMessages?(uid: string, scope: MessageScope, conversationId: string): () => void;
}
export class TeamsApiError extends Error {
  constructor(public readonly code: string, public readonly status: number, public readonly retryAfterMs?: number) { super(code); }
}
const visualizationWatchPath = '/visualization-watch';
/** A waiting `changes` check is held open by the server, so it has its own route and function. */
export function teamVisualizationPath(body: unknown): string {
  const request = (body as { action?: unknown; request?: { action?: unknown; wait?: unknown } | null } | null);
  return request?.action === 'data' && request.request?.action === 'changes' && request.request.wait === true
    ? visualizationWatchPath : '/visualizations';
}
const visualizationPartType = 'application/octet-stream';
export function teamsTransport(base: string, token: () => Promise<string>, fetcher: typeof fetch = fetch,
  { binaryVisualizationParts = false } = {}) {
  return async <T>(path = '', body?: unknown, signal?: AbortSignal): Promise<T> => {
    signal?.throwIfAborted();
    const action = path === '/messages' && body && typeof body === 'object' && 'action' in body ? body.action : undefined;
    // A waiting check can take its first check (10 s), the wait (20 s) and one more check (4 s).
    const timeout = AbortSignal.timeout(action === 'putUploadParts' || action === 'readAttachmentParts' || action === 'finalizeUpload' ? 90_000
      : path === visualizationWatchPath ? 45_000 : 20_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    requestSignal.throwIfAborted();
    let abortCredential!: () => void;
    const credential = await new Promise<string>((resolve, reject) => {
      // Account restoration can delay a token provider that does not take an abort signal.
      abortCredential = () => reject(requestSignal.reason);
      requestSignal.addEventListener('abort', abortCredential, { once: true });
      token().then(resolve, reject);
    }).finally(() => requestSignal.removeEventListener('abort', abortCredential));
    requestSignal.throwIfAborted();
    const visualization = binaryVisualizationParts && path === '/visualizations'
      ? body as { action?: unknown; data?: unknown } | undefined : undefined;
    const headers: Record<string, string> = { Authorization: `Bearer ${credential}` };
    let payload: BodyInit | undefined;
    if (visualization?.action === 'putPart' && visualization.data instanceof ArrayBuffer) {
      const { data, ...locator } = visualization;
      headers['Content-Type'] = visualizationPartType;
      headers['X-Lingxi-Visualization-Part'] = JSON.stringify(locator);
      payload = data;
    } else if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      if (visualization?.action === 'readPart') headers.Accept = visualizationPartType + ', application/json';
      payload = JSON.stringify(body);
    }
    const response = await fetcher(`${base}/v1/teams${path}`, { method: body === undefined ? 'GET' : 'POST',
      headers, body: payload, cache: 'no-store', redirect: 'error', signal: requestSignal });
    if (visualization?.action === 'readPart' && response.ok && response.headers.get('Content-Type') === visualizationPartType) {
      return { data: await response.arrayBuffer() } as T;
    }
    const value = await response.json();
    if (!response.ok) throw new TeamsApiError(value?.error?.code ?? 'SERVICE_UNAVAILABLE', response.status,
      Number.isFinite(value?.error?.retryAfterMs) ? value.error.retryAfterMs : undefined);
    if (visualization?.action === 'publish' && value?.status === 'uploading'
        && response.headers.get('Accept-Post')?.split(',').some(type => type.trim() === visualizationPartType)) {
      return { ...value, binaryParts: true } as T;
    }
    return value as T;
  };
}
export function inviteCode(input: string, projectId?: string): string | null {
  const value = input.trim();
  if (/^[A-Za-z0-9_-]{32}$/u.test(value)) return value;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.port || url.hash) return null;
    if (!(url.protocol === 'lingxi:' && url.hostname === 'team' && url.pathname === '/join')
      && !(url.origin === teamInviteOrigin(projectId) && ['/open/team/join', '/teams/join'].includes(url.pathname))) return null;
    const entries = [...url.searchParams];
    return entries.length === 1 && entries[0]![0] === 'code' && /^[A-Za-z0-9_-]{32}$/u.test(entries[0]![1]) ? entries[0]![1] : null;
  } catch { return null; }
}
export function inviteLink(code: string, projectId?: string): string {
  if (!/^[A-Za-z0-9_-]{32}$/u.test(code)) throw new Error('Invalid invite');
  return `${teamInviteOrigin(projectId)}/open/team/join?code=${code}`;
}
