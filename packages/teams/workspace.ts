import type { MessageFormat } from './message-format.js';
import type { TeamListCache, TeamListPreview } from './team-list-cache.js';
import { shiftMentionEntities, type MentionEntity } from './mentions.js';
import { onTeamDraft, readTeamDraft, saveTeamDraft, teamDraftKey, type TeamDraft } from './drafts.js';
import { executionCommand, sharedBotUsable, type SharedBotCard } from './execution.js';
import { botDmHandedOver } from './compose.js';
import { indexedDbCommandStorage } from './command-storage.js';
import { inviteLink, type InviteOptions, type TeamCommand, type TeamDetail, type TeamInvite, type TeamMember, type TeamSummary, type TeamsApi } from './index.js';
import { channelWriteScope, mergeConversation, mergeConversationRead, TeamMessaging, type CommandStorage, type MessageScope, type PendingCommands, type TeamConversation, type TeamMessage, type VisiblePendingMessage } from './messages.js';
import { ATTACHMENT_FILE_BYTES, ATTACHMENT_MESSAGE_BYTES, admitFiles, isFinalUploadError, uploadAttachment, type AttachmentType, type DraftFile, type FileRefusal } from './attachments.js';
import { teamsText } from './i18n.js';

// ─── Pure helpers ───────────────────────────────────────────────────────────

/** A person or Bot, in the shape avatars take. */
export interface Identity { kind: 'user' | 'bot' | 'task'; id: string; name: string }

/** Prefer the projected incoming count. Older conversation rows fall back to their stored read mark. */
export const unreadCount = (conversation: Pick<TeamConversation, 'lastSeq' | 'lastReadSeq' | 'unreadCount'>): number => conversation.unreadCount ?? Math.max(0, conversation.lastSeq - conversation.lastReadSeq);
function totalUnreadOf(conversations: Iterable<TeamConversation>): number {
  let total = 0;
  for (const conversation of conversations) total += unreadCount(conversation);
  return total;
}

const activity = (conversation: TeamConversation): number | undefined => {
  const ms = conversation.lastMessage?.at ? Date.parse(conversation.lastMessage.at) : Number.NaN;
  return Number.isNaN(ms) ? undefined : ms;
};
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
/** Newest `lastMessage.at` first. Rows without a time follow, by `lastSeq` (newest first), then title. */
export function compareConversations(a: TeamConversation, b: TeamConversation): number {
  const x = activity(a), y = activity(b);
  if (x !== undefined && y !== undefined && x !== y) return y - x;
  if ((x === undefined) !== (y === undefined)) return x === undefined ? 1 : -1;
  return b.lastSeq - a.lastSeq || collator.compare(a.title, b.title) || a.id.localeCompare(b.id, 'en');
}

export interface ConversationGroups { channels: TeamConversation[]; direct: TeamConversation[]; botDirect: TeamConversation[] }
/**
 * Team sidebar sections: channels, groups and Bot chats. A Bot's maintainer can read other
 * members' chats with that Bot; those follow the viewer's own Bot chats.
 */
export function groupConversations(conversations: readonly TeamConversation[], uid: string): ConversationGroups {
  const channels: TeamConversation[] = [], direct: TeamConversation[] = [], botDirect: TeamConversation[] = [];
  for (const conversation of conversations) {
    if (conversation.kind === 'channel') channels.push(conversation);
    else if (conversation.kind === 'bot_dm') botDirect.push(conversation);
    else if (conversation.kind === 'group') direct.push(conversation);
  }
  const mine = (conversation: TeamConversation) => !conversation.participants.length || conversation.participants.includes(`user:${uid}`);
  channels.sort(compareConversations); direct.sort(compareConversations);
  botDirect.sort((a, b) => Number(mine(b)) - Number(mine(a)) || compareConversations(a, b));
  return { channels, direct, botDirect };
}

const userIds = (conversation: TeamConversation): string[] => conversation.participants.filter(value => value.startsWith('user:')).map(value => value.slice(5));
const sharedBotIdOf = (conversation: TeamConversation): string | undefined => conversation.participants.find(value => value.startsWith('shared_bot:'))?.slice(11);
type Roster<T> = readonly T[] | ReadonlyMap<string, T>;
function cardFor(key: string | undefined, bots: Roster<SharedBotCard>): SharedBotCard | undefined {
  if (!key) return undefined;
  return 'get' in bots ? bots.get(key) : bots.find(bot => bot.sharedBotId === key);
}

export interface LabelOptions {
  bots?: readonly SharedBotCard[];
  locale?: string;
  memberNames?: ReadonlyMap<string, string>;
  botNames?: ReadonlyMap<string, string>;
}
/** A person's display name, falling back to "You" / "Member" for people the directory does not list. */
function memberName(id: string, members: Roster<TeamMember>, uid: string, locale: string, names?: ReadonlyMap<string, string>): string {
  const name = names ? names.get(id) : ('get' in members ? members.get(id) : members.find(member => member.uid === id))?.displayName;
  return name || teamsText(locale)(id === uid ? 'teams_you' : 'teams_member');
}
/** Titles made of the participants' own names are generated defaults, not names a person chose. */
function isGeneratedTitle(title: string, names: string[]): boolean {
  const parts = title.split(/[,、]/u).map(part => part.trim()).filter(Boolean);
  if (!parts.length || parts.length !== names.length) return false;
  const remaining = new Map<string, number>();
  for (const name of names) remaining.set(name, (remaining.get(name) ?? 0) + 1);
  for (const part of parts) {
    const count = remaining.get(part);
    if (count === undefined) return false;
    if (count === 1) remaining.delete(part); else remaining.set(part, count - 1);
  }
  return true;
}
/**
 * What to call a conversation. A channel is its title. A dm or group without a chosen title (empty,
 * or just the participants' names) is named after the other participants. A Bot DM is the Bot's name,
 * followed by the person for the Bot's owner reading someone else's DM.
 */
export function conversationLabel(conversation: TeamConversation, members: readonly TeamMember[], uid: string, options: LabelOptions = {}): string {
  const locale = options.locale ?? 'en', t = teamsText(locale), title = conversation.title.trim();
  if (conversation.kind === 'channel') return title || (t('teams_conversation_channel'));
  const people = userIds(conversation);
  const nameOf = (id: string) => memberName(id, members, uid, locale, options.memberNames);
  if (conversation.kind === 'bot_dm') {
    const botId = sharedBotIdOf(conversation);
    const botName = options.botNames && botId ? options.botNames.get(botId) : cardFor(botId, options.bots ?? [])?.name;
    const bot = botName || title || t('teams_bot_tag');
    const others = people.filter(id => id !== uid);
    return people.includes(uid) || !others.length ? bot : `${bot} · ${others.map(nameOf).join(t('tw_list_separator'))}`;
  }
  const names = people.map(nameOf);
  if (title && !isGeneratedTitle(title, names)) return title;
  const others = names.filter((_, index) => people[index] !== uid);
  return others.join(t('tw_list_separator')) || title || (conversation.kind === 'dm' ? (t('teams_label_direct')) : (t('teams_conversation_group')));
}

export function firstById<T>(rows: readonly T[], idOf: (row: T) => string): Map<string, T> {
  const index = new Map<string, T>();
  for (const row of rows) {
    const id = idOf(row);
    if (!index.has(id)) index.set(id, row);
  }
  return index;
}

/** Everyone in a conversation as avatar identities: other people, then Bots, then the viewer. */
export function conversationParticipants(conversation: TeamConversation, members: Roster<TeamMember>, bots: Roster<SharedBotCard>, uid: string, locale = 'en'): (Identity & { self: boolean })[] {
  const people = userIds(conversation).map(id => ({ kind: 'user' as const, id, name: memberName(id, members, uid, locale), self: id === uid }));
  const robots = conversation.participants.filter(value => value.startsWith('shared_bot:')).map(principal => {
    const key = principal.slice(11);
    const card = cardFor(key, bots);
    return { kind: 'bot' as const, id: card?.sharedBotId ?? key, name: card?.name || teamsText(locale)('teams_bot_tag'), self: false };
  });
  return [...people.filter(person => !person.self), ...robots, ...people.filter(person => person.self)];
}

export function panelParticipants(conversation: TeamConversation, snapshot: Pick<TeamsSnapshot, 'directory' | 'bots' | 'uid'>, locale: string) {
  const { directory, bots, uid } = snapshot;
  if (conversation.kind !== 'channel' || conversation.participants.length) return conversationParticipants(conversation, directory, bots, uid, locale);
  return directory.map(member => ({
    kind: 'user' as const, id: member.uid, name: member.displayName || teamsText(locale)('teams_member'), self: member.uid === uid,
  }));
}

/** The viewer's own Bot DM with a Bot, if there is one. (A Bot's owner also sees other people's.) With `bots`, a DM from before the Bot changed maintainer does not count: the Bot answers in a new one. */
export function findBotDm(conversations: readonly TeamConversation[], uid: string, sharedBotId: string, bots: readonly SharedBotCard[] = []): TeamConversation | undefined {
  return conversations.find(conversation => conversation.kind === 'bot_dm' && conversation.participants.includes(`shared_bot:${sharedBotId}`) && conversation.participants.includes(`user:${uid}`)
    && !botDmHandedOver(conversation, bots));
}

/** The viewer's existing two-person DM with someone. */
export function findDm(conversations: readonly TeamConversation[], uid: string, peerUid: string): TeamConversation | undefined {
  return conversations.find(conversation => conversation.kind === 'dm' && conversation.participants.length === 2
    && conversation.participants.includes(`user:${uid}`) && conversation.participants.includes(`user:${peerUid}`));
}

/**
 * The stored title for a dm or group made without one: every participant's name, the creator first.
 * `conversationLabel` recognizes it and shows only the other people. Cut at `limit` characters.
 */
export function defaultConversationTitle(uids: readonly string[], members: readonly TeamMember[], uid: string, limit = 120): string {
  const names = [uid, ...uids.filter(id => id !== uid)].map(id => memberName(id, members, uid, 'en'));
  let title = '';
  for (const name of names) {
    const next = title ? `${title}, ${name}` : name;
    if (Array.from(next).length > limit) return title || Array.from(name).slice(0, limit).join('');
    title = next;
  }
  return title;
}

/**
 * One line of a conversation's newest message. `lastMessage` absent: no messages yet. Recalled and non-text
 * messages get a label. "You: " prefixes the viewer's own message; `author` names the sender in groups and channels.
 */
export function conversationPreview(conversation: TeamConversation, uid: string, locale: string, author?: (message: NonNullable<TeamConversation['lastMessage']>) => string): string {
  return formatPreview(conversationPreviewParts(conversation, uid, locale, author), locale);
}

export interface MessagePreview { byline?: string; preview: string }

export function formatPreview(parts: MessagePreview, locale: string): string {
  return parts.byline ? teamsText(locale)('tw_preview_fmt', parts.byline, parts.preview) : parts.preview;
}

export function conversationPreviewParts(conversation: TeamConversation, uid: string, locale: string, author?: (message: NonNullable<TeamConversation['lastMessage']>) => string): MessagePreview {
  return pointerPreviewParts(conversation.lastMessage, uid, locale, conversation.kind === 'group' || conversation.kind === 'channel' ? author : undefined);
}

export function pointerPreview(last: NonNullable<TeamConversation['lastMessage']>, uid: string, locale: string, author?: (message: NonNullable<TeamConversation['lastMessage']>) => string): string {
  return formatPreview(pointerPreviewParts(last, uid, locale, author), locale);
}

/** Keep the sender separate from message text, which can itself contain colons in any language. */
export function pointerPreviewParts(last: TeamConversation['lastMessage'], uid: string, locale: string, author?: (message: NonNullable<TeamConversation['lastMessage']>) => string): MessagePreview {
  const t = teamsText(locale);
  if (!last) return { preview: t('teams_preview_none') };
  const byline = last.author.kind === 'user' && last.author.uid === uid ? t('teams_you') : author?.(last);
  if (last.recalled) return { byline, preview: t('teams_message_recalled') };
  const text = last.author.kind === 'shared_bot' ? markdownPlainText(last.preview) : last.preview;
  return { byline, preview: text || t('teams_preview_non_text') };
}

/** Markdown reduced to one plain line for a sidebar row: block markers and emphasis marks dropped, links and images kept as their text. */
export function markdownPlainText(markdown: string): string {
  const lines = markdown.replace(/\r\n?/gu, '\n').split('\n');
  const out: string[] = [];
  let fence = '';
  let inTable = false;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    const opening = /^\s*(`{3,}|~{3,})/u.exec(line);
    if (fence) {
      if (opening && opening[1]!.startsWith(fence)) fence = '';
      else out.push(line);
      continue;
    }
    if (opening) { fence = opening[1]!.slice(0, 3); continue; }
    const separator = (row: string | undefined): boolean => row !== undefined && row.includes('|') && row.includes('-') && /^[\s|:-]+$/u.test(row);
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/u.test(line) || separator(line)) { inTable = false; continue; }
    line = line.replace(/^\s*(?:>\s*)+/u, '');
    if (/^\s{0,3}#{1,6}\s/u.test(line)) line = line.replace(/^\s*#{1,6}\s+/u, '').replace(/\s+#+\s*$/u, '');
    else line = line.replace(/^\s*(?:[-*+]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?/u, '');
    if (line.includes('|') && (inTable || /^\s*\||\|\s*$/u.test(line) || separator(lines[i + 1]))) {
      inTable = true;
      line = line.replace(/\\\||\|/gu, pipe => pipe === '|' ? ' ' : '|');
    } else inTable = false;
    out.push(line
      .replace(/!\[([^\]]*)\]\(\s*(?:[^\s()]|\([^\s()]*\))+(?:\s+"[^"]*")?\s*\)/gu, '$1')
      .replace(/\[([^\]]+)\]\(\s*(?:[^\s()]|\([^\s()]*\))+(?:\s+"[^"]*")?\s*\)/gu, '$1')
      .replace(/\*\*|__|~~|`/gu, '')
      .replace(/(^|[^\w*])\*(?=[^\s*])([^*]*?[^\s*])\*(?![\w*])/gu, '$1$2')
      .replace(/(^|\W)_(?=[^\s_])([^_]*?[^\s_])_(?!\w)/gu, '$1$2'));
  }
  return out.join(' ').replace(/\s+/gu, ' ').trim();
}

// ─── Workspace ──────────────────────────────────────────────────────────────

export interface TeamsSnapshot {
  readonly uid: string;
  /** Increments whenever the visible account/membership view is invalidated. Views drop open confirmations when it changes. */
  readonly authority: number;
  /** The team list has not been fetched yet (or is being fetched again after an invalidation). */
  readonly loading: boolean;
  /** A team command (create, join, invite, role, remove, leave, delete) is in flight. */
  readonly busy: boolean;
  /** A messaging action (create conversation, send, recall, mark read, Bot directory) is in flight. */
  readonly messageBusy: boolean;
  /** Team-level error code (a failed command or refetch); translate with `teamsErrorText`. Empty when none. */
  readonly error: string;
  /** Code of the last failed refetch of the team list or detail; empty after a successful one. */
  readonly loadError: string;
  /** Code of the last failed messaging action; translate with `messageErrorText`. */
  readonly actionError: string;
  readonly teams: TeamSummary[];
  /** Cached switcher labels, kept separate from the verified list used by links and commands. */
  readonly teamPreview?: TeamListPreview;
  /** Desktop directory access is guarded by the live member listener independently of the team index. */
  readonly directoryDuringRefresh?: boolean;
  readonly selectedTeamId: string;
  /** The selected team. Survives an invalidation while its conversations stay open. */
  readonly team: TeamSummary | undefined;
  /** Members and invites of the selected team. Hidden (null) from an invalidation until refetched. */
  readonly detail: TeamDetail | null;
  readonly detailLoading: boolean;
  /** People of the selected team for display names; kept across an invalidation, unlike `detail`. */
  readonly directory: TeamMember[];
  /** Invitation link created by the last successful invite command. */
  readonly inviteLink: string;
  /** The live controller, for embedded Bot cards that read its pending-command state. */
  readonly messaging: TeamMessaging | undefined;
  readonly conversations: TeamConversation[];
  readonly selectedConversationId: string;
  readonly conversation: TeamConversation | undefined;
  readonly messages: TeamMessage[];
  /** Pending (unconfirmed) mutations of the selected conversation. */
  readonly pending: VisiblePendingMessage[];
  /** A conversation creation that has not been confirmed yet. */
  readonly creation: PendingCommands['creation'];
  /** Showing this device's saved data; sending waits for a connection. */
  readonly offline: boolean;
  /** Waiting for the initial server snapshot; cached data alone is not an offline verdict. */
  readonly messagingConnecting: boolean;
  /** `TeamMessaging.error`: the controller's own failure code. */
  readonly messagingError: string;
  /** Files of the open conversation's unsent message, in the order they were added. */
  readonly draftFiles: DraftFile[];
  readonly draftText: string;
  /** Each explicit example fill is observable even when its text matches the previous snapshot. */
  readonly draftFillRevision: number;
  readonly bots: SharedBotCard[];
  readonly botIndex?: { positions: ReadonlyMap<string, number>; version: number; changed: readonly string[] };
  /** A known refusal stays blocked through status expiry/network failure until a fresh Ready projection. */
  readonly blockedBotIds: readonly string[];
  /** The Bot list has been fetched at least once for this team. */
  readonly botsLoaded: boolean;
  /** The Bot list could not be fetched, so Bot availability is unknown. */
  readonly botChannelsDown?: number;
  readonly botsUnverified: boolean;
  /** Code of the failed Bot list read behind `botsUnverified`; empty otherwise. A friend chat reads an ended friendship from it (D25). */
  readonly botsError: string;
  /** Unread messages per team. The selected team uses its directory. Inactive directories contribute only when requested. */
  readonly unreadByTeam: Readonly<Record<string, number>>;
  readonly totalUnread: number;
}

export interface TeamsWorkspaceOptions {
  listCache?: TeamListCache;
  /** Pending-command storage for each team's controller. IndexedDB by default. */
  storage?: () => CommandStorage;
  /** Where `online` and `focus` come from. `window` by default; none when there is no window. */
  environment?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
  /** Team to open first when it is in the list. */
  initialTeamId?: string;
  initialConversationId?: string;
  /** Membership generation associated with a saved initial conversation. */
  initialTeamGeneration?: number;
  /** Delay between a change notification and the refetch it causes. */
  refreshDelay?: number;
  /** Teams (other than the selected one) that get a directory-only unread listener. */
  maxWatchedTeams?: number;
  /**
   * A friend chat (D9): the workspace is pinned to this pair team and its `conversationId`, opened directly. It never
   * lists teams or loads team detail; `team` and the two-person `members` stand in for them. It does fetch Bot cards (D21).
   */
  pair?: { team: TeamSummary; members: TeamMember[]; conversationId: string };
}

const EMPTY_MEMBERS: TeamMember[] = [], EMPTY_BOTS: SharedBotCard[] = [], EMPTY_CONVERSATIONS: TeamConversation[] = [], EMPTY_MESSAGES: TeamMessage[] = [];
const EMPTY_FILES: DraftFile[] = [];
/** A chosen file, as the browser's `File` is. */
export interface PickedFile { name: string; type: string; size: number; arrayBuffer(): Promise<ArrayBuffer> }
type UploadSource = { voiceMessage?: true; uploadId: string; file: PickedFile; name: string; mime: AttachmentType; channelGeneration?: number };
type ActiveUpload = { controller: AbortController; created: boolean; retry: boolean; done?: Promise<void> };
const EMPTY_OUTBOX: PendingCommands['outbox'] = [];

const codeOf = (error: unknown, fallback = 'SERVICE_UNAVAILABLE'): string => error instanceof Error ? error.message : fallback;
/** A server verdict (an explicit error code) rather than a connectivity failure. */
const isVerdict = (error: unknown): boolean => error instanceof Error && /^[A-Z][A-Z_]{2,59}$/u.test(error.message) && error.message !== 'SERVICE_UNAVAILABLE';

/** Loads a team's Bot cards and reloads them when presence expires. */
class BotCards {
  private closed = false;
  private running = false;
  private queued: Set<string> | 'all' | undefined;
  private retry?: ReturnType<typeof setTimeout>;
  private failures = 0;
  private loaded = false;
  private confirmFeed?: () => void;
  revalidateFeed(confirm: () => void) {
    this.confirmFeed = confirm;
    void this.refresh();
  }
  // Deadlines for calibrated responses never use the device wall clock.
  private readonly deadlines = new WeakMap<SharedBotCard, number>();
  private readonly buckets = new Map<number, { ids: Set<string>; at: number; timer: ReturnType<typeof setTimeout> }>();
  private readonly slots = new Map<string, number>();
  private cards: SharedBotCard[] = [];
  private readonly blocked = new Set<string>();
  private remaining(bot: SharedBotCard) {
    const deadline = this.deadlines.get(bot);
    return deadline === undefined ? (bot.statusExpiresAt ?? Infinity) - Date.now() : deadline - performance.now();
  }
  private readonly lifetime = new AbortController();
  private positions = new Map<string, number>();
  indexInfo: NonNullable<TeamsSnapshot['botIndex']> = { positions: this.positions, version: 0, changed: [] };
  private noteChanges(changed: readonly string[]) {
    this.indexInfo = { positions: this.positions, version: this.indexInfo.version + 1, changed };
  }
  private readonly retryIds = new Set<string>();
  private coveredThrough = 0;
  private initialPending = 0;

  private index() {
    this.positions = new Map();
    this.cards.forEach((card, i) => this.positions.set(card.sharedBotId, i));
    this.noteChanges([]);
  }
  private unschedule(id: string) {
    const key = this.slots.get(id);
    if (key === undefined) return;
    this.slots.delete(id);
    const bucket = this.buckets.get(key);
    if (bucket && bucket.ids.delete(id) && !bucket.ids.size) {
      clearTimeout(bucket.timer);
      this.buckets.delete(key);
    }
  }
  private clearDeadlines() {
    for (const bucket of this.buckets.values()) clearTimeout(bucket.timer);
    this.buckets.clear();
    this.slots.clear();
  }
  // Only inspect the affected second. Timers always fire at the earliest
  // deadline in a bucket; a slow read cannot extend another card's lease.
  private schedule(rows: SharedBotCard[]) {
    for (const row of rows) {
      const id = row.sharedBotId;
      this.unschedule(id);
      const left = this.remaining(row);
      if (!Number.isFinite(left) || this.retryIds.has(id)) continue;
      const at = performance.now() + left;
      const key = Math.floor(at / 1000);
      const old = this.buckets.get(key);
      const ids = old?.ids ?? new Set<string>();
      ids.add(id);
      this.slots.set(id, key);
      if (old && old.at <= at) continue;
      if (old) clearTimeout(old.timer);
      const timer = setTimeout(() => this.expire(key), Math.max(1, Math.ceil(left)));
      this.buckets.set(key, { ids, at, timer });
    }
  }
  private expire(key?: number) {
    if (this.closed) return;
    const ids = key === undefined ? [...this.slots.keys()] : [...(this.buckets.get(key)?.ids ?? [])];
    let changed: SharedBotCard[] | undefined;
    const due: string[] = [], later: SharedBotCard[] = [];
    for (const id of ids) {
      this.unschedule(id);
      const i = this.positions.get(id);
      if (i === undefined) continue;
      const bot = this.cards[i]!;
      const left = this.remaining(bot);
      if (left <= 1000) due.push(id);
      if (left > 0) later.push(bot);
      else {
        changed ??= this.cards.slice();
        changed[i] = this.unknown(bot);
      }
    }
    if (changed) {
      this.cards = changed;
      this.noteChanges(due);
      this.apply(this.cards, '', [...this.blocked]);
    }
    this.schedule(later);
    if (due.length) this.invalidate(due);
  }
  private unknown(bot: SharedBotCard): SharedBotCard {
    return { ...bot, statusExpiresAt: undefined, hostOnline: undefined, ready: false, availability: 'unverified' };
  }
  recover() {
    if (this.retry) void this.refresh();
    else if (this.cards.some(bot => this.remaining(bot) <= 0)) this.expire();
  }
  private readonly queuedHints = new Map<string, import('./messages').BotHostHint>();
  private readonly stamps = new Map<string, number>();
  private clockOffset?: number;
  // A routed host transition carries no permissions or execution authority.
  // Only patch an already authorized card of the exact publication revision.
  private project(ids: string[], hints: import('./messages').BotHostHint[]) {
    const now = performance.now();
    const clock = now + (this.clockOffset ?? 0);
    const pending = new Set(ids);
    const rows: SharedBotCard[] = [];
    for (const hint of hints) {
      const id = hint.id, bot = this.cards[this.positions.get(id) ?? -1];
      if (hint.stamp < Math.max(this.coveredThrough, this.stamps.get(id) ?? 0)) { pending.delete(id); continue; }
      if (!pending.has(id) || !bot || bot.state !== 'published' || bot.revision !== hint.revision
        || ![hint.stamp, hint.hostUntil, hint.readyUntil].every(Number.isFinite)
        || hint.stamp <= Math.max(this.coveredThrough, this.stamps.get(id) ?? 0)
        || this.clockOffset === undefined || this.retryIds.has(id)) continue;
      const serverNow = Math.max(clock, hint.stamp);
      if (hint.hostUntil && hint.hostUntil <= serverNow) continue;
      const hostOnline = hint.hostUntil > serverNow;
      const maintenance = hostOnline && hint.health === 'maintenance';
      if (hostOnline && (!hint.health && !hint.readyUntil || hint.health === 'unverified'
        || (maintenance || hint.health === 'ready') && !(hint.healthUntil! > serverNow))) continue;
      const ready = hostOnline && hint.readyUntil > serverNow && (!hint.health || hint.health === 'ready');
      if (ready && (bot.dailyRemaining === undefined || !bot.quotaResetsAt || bot.quotaResetsAt <= serverNow)) continue;
      const statusExpiresAt = !hostOnline ? undefined : Math.min(hint.hostUntil,
        ready || maintenance ? hint.healthUntil ?? Infinity : Infinity,
        ready ? hint.readyUntil : Infinity, ready ? bot.quotaResetsAt! : Infinity);
      const row: SharedBotCard = { ...bot, ...(hint.computer ? { computer: hint.computer } : {}), hostOnline, ready, onlineUntil: ready ? hint.readyUntil : 0,
        availability: maintenance ? 'maintenance' : !ready ? 'offline' : bot.dailyRemaining === 0 ? 'quota_exhausted' : 'ready', statusExpiresAt };
      if (statusExpiresAt) this.deadlines.set(row, now + statusExpiresAt - serverNow);
      rows.push(row);
      this.stamps.set(id, hint.stamp);
      pending.delete(id);
    }
    if (rows.length) this.merge(rows, new Set(rows.map(row => row.sharedBotId)));
    return [...pending];
  }
  invalidate(ids?: string[], initialStamp?: number, hints?: import('./messages').BotHostHint[]) {
    if (initialStamp) {
      if (initialStamp < this.coveredThrough) return;
      if (this.running && !this.loaded) {
        this.initialPending = Math.max(this.initialPending, initialStamp);
        return;
      }
    }
    if (this.retry && !this.loaded) {
      // The scheduled full revalidation covers all incoming signals.
      return;
    }
    if (this.running && ids?.length && this.queued !== 'all') {
      const byId = new Map(hints?.map(h => [h.id, h]));
      for (const id of ids) {
        const hint = byId.get(id), previous = this.queuedHints.get(id);
        if (!hint) this.queuedHints.delete(id);
        else if (!this.queued?.has(id) || previous && hint.stamp > previous.stamp) this.queuedHints.set(id, hint);
      }
    }
    if (ids?.length && this.loaded && !this.running && hints?.length) {
      ids = this.project(ids, hints);
      if (!ids.length) return;
    }
    if (ids?.length && this.retry) {
      ids = ids.filter(id => !this.retryIds.has(id));
      if (!ids.length) return;
    }
    void this.refresh(ids);
  }
  private sameCard(left: SharedBotCard, right: SharedBotCard) {
    const same = (a: unknown, b: unknown): boolean => {
      if (a === b) return true;
      if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
      const keys = Object.keys(a);
      return keys.length === Object.keys(b).length && keys.every(k =>
        Object.prototype.hasOwnProperty.call(b, k) && same(Reflect.get(a, k), Reflect.get(b, k)));
    };
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    keys.delete('onlineUntil');
    keys.delete('statusExpiresAt');
    for (const key of keys) if (!same(Reflect.get(left, key), Reflect.get(right, key))) return false;
    return true;
  }
  private merge(rows: SharedBotCard[], selected?: Set<string>) {
    const incoming = new Map(rows.map(bot => [bot.sharedBotId, bot]));
    const remove = new Set<string>();
    if (!selected) {
      for (const id of this.blocked) if (!incoming.has(id)) this.blocked.delete(id);
      for (const id of this.positions.keys()) if (!incoming.has(id)) remove.add(id);
    } else {
      for (const id of selected) if (!incoming.has(id)) {
        this.blocked.delete(id);
        if (this.positions.has(id)) remove.add(id);
      }
    }
    let changed: SharedBotCard[] | undefined;
    let added = false;
    for (const [id, row] of incoming) {
      const expired = this.remaining(row) <= 0;
      if (expired) this.retryIds.add(id);
      const bot = expired ? this.unknown(row) : row;
      if (row.state === 'paused' || ['paused', 'offline', 'maintenance', 'quota_exhausted'].includes(row.availability ?? '')) this.blocked.add(id);
      else if (!expired && row.availability === 'ready' && row.ready && sharedBotUsable(row)) this.blocked.delete(id);
      const at = this.positions.get(id);
      if (at === undefined) {
        (changed ??= this.cards.slice()).push(bot);
        added = true;
      } else {
        const previous = this.cards[at]!;
        if (this.sameCard(previous, bot) && (this.deadlines.has(bot) || previous.statusExpiresAt === bot.statusExpiresAt)) {
          const deadline = this.deadlines.get(bot);
          if (deadline !== undefined) this.deadlines.set(previous, deadline);
          else this.deadlines.delete(previous);
        } else (changed ??= this.cards.slice())[at] = bot;
      }
    }
    for (const id of remove) { this.unschedule(id); this.stamps.delete(id); }
    if (remove.size) changed = (changed ?? this.cards).filter(card => !remove.has(card.sharedBotId));
    if (changed) {
      if (added && selected) changed.sort((a, b) => a.sharedBotId < b.sharedBotId ? -1 : 1);
      this.cards = changed;
      if (added || remove.size) this.index();
      else this.noteChanges([...incoming.keys()]);
    }
    if (changed || !this.loaded || (this.confirmFeed && !selected)) this.apply(this.cards, '', [...this.blocked]);
    this.schedule(rows);
  }
  constructor(private readonly api: TeamsApi, private readonly scope: MessageScope, private readonly apply: (bots: SharedBotCard[] | undefined, error?: string, blocked?: readonly string[]) => void) {}
  readonly refresh = async (ids?: string[]): Promise<void> => {
    if (this.closed) return;
    if (this.running) {
      if (!ids) this.queued = 'all';
      else if (this.queued !== 'all') {
        this.queued ??= new Set();
        for (const id of ids) this.queued.add(id);
      }
      return;
    }
    const selected = this.loaded && ids?.length ? new Set(ids) : undefined;
    const confirmation = selected ? undefined : this.confirmFeed;
    if (!selected) {
      clearTimeout(this.retry);
      this.retry = undefined;
      this.retryIds.clear();
    } else for (const id of selected) this.retryIds.delete(id);
    this.running = true;
    try {
      const pending = selected ? [...selected] : [];
      const cards: SharedBotCard[] = [];
      let watermark = Infinity;
      const readAt = new Map<string, number>();
      let after: string | undefined;
      let offset = 0;
      do {
        const batch = selected ? pending.slice(offset, offset + 50) : undefined;
        if (batch) offset += batch.length;
        const started = performance.now();
        const page: { bots: SharedBotCard[]; nextCursor?: string; serverNow?: number; readThrough?: number } = await this.api.messages(
          executionCommand(this.scope, 'listSharedBots', batch ? { sharedBotIds: batch } : after ? { after } : {}), this.lifetime.signal);
        if (this.closed) return;
        watermark = Math.min(watermark, page.readThrough ?? 0);
        if (typeof page.serverNow === 'number' && Number.isFinite(page.serverNow)) this.clockOffset = page.serverNow - started;
        if (!Array.isArray(page.bots) || page.bots.length > 100 || (page.nextCursor !== undefined
          && (page.nextCursor !== page.bots.at(-1)?.sharedBotId || (after !== undefined && page.nextCursor <= after)))) throw new Error('INVALID_DATA');
        if (batch && page.nextCursor) throw new Error('INVALID_DATA');
        for (const bot of page.bots) {
          if (batch && !batch.includes(bot.sharedBotId)) continue;
          if (typeof page.serverNow === 'number' && Number.isFinite(page.serverNow) && bot.statusExpiresAt !== undefined) {
            this.deadlines.set(bot, started + (bot.statusExpiresAt - page.serverNow));
          }
          readAt.set(bot.sharedBotId, page.readThrough ?? 0);
          cards.push(bot);
        }
        after = page.nextCursor;
      } while ((after || offset < pending.length) && !this.closed);
      if (!this.closed) {
        if (!selected) this.coveredThrough = watermark;
        for (const [id, stamp] of readAt) if (stamp) this.stamps.set(id, stamp);
        if (confirmation && confirmation === this.confirmFeed) confirmation();
        this.merge(cards, selected);
        if (confirmation === this.confirmFeed) this.confirmFeed = undefined;
        this.loaded = true;
        if (this.initialPending && this.initialPending >= this.coveredThrough) this.queued = 'all';
        this.initialPending = 0;
        if (this.retryIds.size) this.retryLater();
        else this.failures = 0;
      }
    } catch (error) {
      if (!this.closed) {
        // Keep only previously blocked cards on a transient read failure. Their status is unknown,
        // but forgetting the known refusal would enable new submissions. Authorization verdicts purge cards.
        clearTimeout(this.retry); this.retry = undefined; this.retryIds.clear();
        this.loaded = false;
        this.initialPending = this.coveredThrough = 0;
        this.clearDeadlines();
        this.queued = undefined;
        if (isVerdict(error) && !['RATE_LIMITED', 'UNAVAILABLE', 'DEADLINE_EXCEEDED', 'NETWORK_ERROR'].includes(codeOf(error))) {
          this.cards = []; this.blocked.clear();
        } else {
          this.retryLater();
          this.cards = this.cards.filter(bot => this.blocked.has(bot.sharedBotId)).map(bot => this.unknown(bot));
        }
        this.index();
        this.apply(this.cards.length ? this.cards : undefined, codeOf(error), [...this.blocked]);
      }
    }
    finally {
      this.running = false;
      const queued = this.queued;
      this.queued = undefined;
      const hints = [...this.queuedHints.values()];
      this.queuedHints.clear();
      if (queued && !this.closed) {
        if (queued === 'all') void this.refresh();
        else this.invalidate([...queued], undefined, hints);
      }
    }
  };
  private retryLater() {
    if (this.retry) return;
    const delay = Math.min(30000, 1000 * 2 ** Math.min(5, this.failures++));
    this.retry = setTimeout(() => { this.retry = undefined; void this.refresh([...this.retryIds]); }, delay * (0.8 + Math.random() * 0.2));
  }
  close(): void { this.closed = true; this.lifetime.abort(); this.clearDeadlines(); clearTimeout(this.retry); }
}

/**
 * Everything a Slack-style Teams UI needs from one signed-in account: the team list, the selected
 * team's detail, that team's {@link TeamMessaging} controller, its Bot cards, and unread counts for
 * the other teams. No React: `useSyncExternalStore(workspace.subscribe, workspace.getSnapshot)`.
 *
 * Responses are applied only if no newer request or invalidation superseded them (epoch and authority
 * guards). There is one controller per team and membership generation, refreshed on `online` and `focus`.
 * Errors are kept as codes; views translate them.
 */
export class TeamsWorkspace {
  readonly subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  readonly getSnapshot = (): TeamsSnapshot => this.current;

  private current: TeamsSnapshot;
  private readonly listeners = new Set<() => void>();
  private readonly storage: () => CommandStorage;
  private readonly accountOutbox: TeamsApi['outbox'];
  private readonly environment: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> | undefined;
  private readonly refreshDelay: number;
  private readonly maxWatchedTeams: number;
  private readonly pair: TeamsWorkspaceOptions['pair'];
  private readonly listCache?: TeamListCache;
  private teamPreview?: TeamListPreview;
  private previewExpiry?: ReturnType<typeof setTimeout>;
  private initialTeamId: string;
  private readonly stops: (() => void)[] = [];
  private closed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private detailTimer: ReturnType<typeof setTimeout> | undefined;
  // Switching the selected Team supersedes its detail independently of the membership index.
  private epoch = 0;
  private detailEpoch = 0;
  private authority = 0;
  private selection = '';
  private listed = false;
  private refreshing = 0;
  private busy = false;
  private readonly pendingInvites = new Map<string, { payload: string; id: string; sending: boolean }>();
  private submitting = false;
  private messageBusy = false;
  private error = '';
  private loadError = '';
  private listError = '';
  private actionError = '';
  private teams: TeamSummary[] = [];
  private detail: TeamDetail | null = null;
  private roster: (MessageScope & { stop(): void }) | undefined;
  private rosterRetry?: ReturnType<typeof setTimeout>;
  private rosterRetryDelay = 1000;
  private readonly directories = new Map<string, TeamMember[]>();
  private link = '';
  // The selected team's controller and Bot cards.
  private messaging: TeamMessaging | undefined;
  private messagingTeam: TeamSummary | undefined;
  private releaseMessaging: (() => void) | undefined;
  private botCards: BotCards | undefined;
  private bots: SharedBotCard[] = EMPTY_BOTS;
  private blockedBotIds: readonly string[] = [];
  private botsLoaded = false;
  private botChannelsDown = 0;
  private botTransportDown = 0;
  private botFeedDown = false;
  private botsUnverified = false;
  private botsError = '';
  // A cached preview can outlive a membership. Keep its generation through listener replacement.
  private readonly conversationByTeam = new Map<string, { id: string; generation?: number }>();
  private readonly confirmedAdmissions = new Map<string, { id: string; generation?: number }>();
  private readonly drafts = new Map<string, TeamDraft>();
  private writingDraft = false;
  private draftFillRevision = 0;
  // Files of unsent messages, kept like the text drafts. Each upload is for one conversation of one membership and ends there.
  private readonly draftFileLists = new Map<string, DraftFile[]>();
  private readonly uploads = new Map<string, ActiveUpload>();
  private readonly waitingUploads = new Map<string, () => void>();
  private runningUploads = 0;
  private readonly uploadSources = new Map<string, UploadSource>();
  // Unread of the other teams: one directory-only listener each (`watchMessages` with no conversation).
  private readonly watchers = new Map<string, { generation: number; stop(): void }>();
  private readonly unread = new Map<string, number>();

  constructor(readonly api: TeamsApi, readonly uid: string, options: TeamsWorkspaceOptions = {}) {
    this.storage = options.storage ?? indexedDbCommandStorage;
    this.accountOutbox = options.storage ? undefined : api.outbox;
    this.environment = options.environment ?? (typeof window === 'undefined' ? undefined : window);
    this.refreshDelay = options.refreshDelay ?? 80;
    this.maxWatchedTeams = options.maxWatchedTeams ?? 0;
    this.initialTeamId = options.initialTeamId ?? '';
    if (this.initialTeamId && options.initialConversationId) {
      this.conversationByTeam.set(this.initialTeamId, { id: options.initialConversationId, generation: options.initialTeamGeneration });
    }
    this.pair = options.pair;
    if (!this.pair) {
      this.listCache = options.listCache;
      const saved = this.listCache?.read();
      if (saved) {
        this.initialTeamId ||= saved.selectedTeamId;
        if (saved.teams.some(team => team.id === this.initialTeamId)) {
          this.openPreview(saved.teams, this.initialTeamId);
          if (saved.expiresAt) this.previewExpiry = setTimeout(() => {
            this.stopPreview();
            this.publish();
          }, Math.max(0, saved.expiresAt - Date.now()));
        }
      }
    }
    if (this.pair) {
      const { team, members, conversationId } = this.pair;
      this.teams = [team]; this.selection = team.id; this.listed = true;
      this.directories.set(team.id, members); this.conversationByTeam.set(team.id, { id: conversationId, generation: team.generation });
      this.openMessaging(team);
    }
    this.current = this.build();
    this.stops.push(onTeamDraft(key => {
      if (this.writingDraft) return;
      if (!key) this.drafts.clear();
      else if (key.startsWith(this.uid + ':')) this.drafts.delete(key);
      if (!key || key === this.draftKey(this.messaging?.selected ?? '')) this.publish();
    }));
    if (!this.pair) this.stops.push(api.onChanged(event => this.changed(event)));
    // Held for the workspace's whole life: the Web adapter stops every message listener when its last callback leaves.
    this.stops.push(api.onMessagesChanged(signal => {
      if (signal?.botTeam && (signal.botTeam !== this.messagingTeam?.id || signal.botGeneration !== this.messagingTeam?.generation)) return;
      if (signal?.botFeedDown !== undefined) {
        const previous = this.botTransportDown;
        const down = signal.botChannelsDown ?? (signal.botFeedDown ? 3 : 0);
        this.botTransportDown = down;
        const restored = (previous & ~down) || (signal.botRecovered ? 3 & ~down : 0);
        const mask = this.botChannelsDown;
        this.botChannelsDown |= down | restored;
        this.botFeedDown = this.botChannelsDown === 3;
        if (restored) this.botCards?.revalidateFeed(() => {
          this.botChannelsDown = this.botTransportDown;
          this.botFeedDown = this.botChannelsDown === 3;
        });
        if (mask !== this.botChannelsDown) this.publish();
        return;
      }
      if (!signal || signal.bots) this.botCards?.invalidate(signal?.botIds, signal?.initialBotStamp, signal?.botHints);
    }));
    void this.refresh();
  }

  /** A friend chat's two-person directory changed (a name was refreshed). */
  readonly setPairMembers = (members: TeamMember[]): void => {
    if (!this.pair || this.closed) return;
    this.directories.set(this.pair.team.id, members);
    this.publish();
  };

  // ── Reading ──

  /** Drafts are scoped by account and source membership, outside disposable transcript caches. */
  draft = (conversationId: string): string => this.readDraft(conversationId).text;
  draftMentions = (conversationId: string): MentionEntity[] => this.readDraft(conversationId).entities;

  draftFormats = (conversationId: string): MessageFormat[] => this.readDraft(conversationId).formats;

  readDraft(conversationId: string): TeamDraft {
    const key = this.draftKey(conversationId);
    const cached = this.drafts.get(key);
    if (cached) return cached;
    try {
      const draft = readTeamDraft(key);
      this.drafts.set(key, draft);
      return draft;
    } catch { /* Storage may be unavailable. */ }
    return { text: '', entities: [], formats: [] };
  }

  setDraft = (conversationId: string, text: string, entities?: MentionEntity[], formats?: MessageFormat[]): void => {
    const key = this.draftKey(conversationId);
    const current = this.readDraft(conversationId);
    const value = { text, entities: entities ?? shiftMentionEntities(current.text, text, current.entities),
      formats: formats ?? (text.startsWith(current.text) ? current.formats : []) };
    this.drafts.set(key, text ? value : { text: '', entities: [], formats: [] });
    this.writingDraft = true;
    try { saveTeamDraft(key, value); }
    catch { this.actionError = 'STORAGE_FAILED'; this.publish(); }
    finally { this.writingDraft = false; }
  };
  private draftKey(conversationId: string): string { return teamDraftKey(this.uid, this.selection, this.messaging?.scope.generation ?? 0, conversationId); }

  /** A delayed export or draft fill must still belong to this live membership. */
  isCurrentScope = (scope: MessageScope, authority: number): boolean => !this.closed && this.authority === authority
    && this.selection === scope.teamId && this.messagingTeam?.generation === scope.generation;

  /** Adds an example to the existing draft; never submits a message or overwrites unsent work. */
  fillExample = (conversationId: string, example: string): void => {
    if (this.closed || this.messaging?.selected !== conversationId || !example.trim()) return;
    const old = this.draft(conversationId);
    this.setDraft(conversationId, old ? `${old}\n\n${example}` : example);
    this.draftFillRevision++;
    this.publish();
  };

  /**
   * Add chosen files to a conversation's unsent message and start uploading them. Resolves with the files that were not taken and why.
   * An upload keeps the conversation it was started for: choosing another conversation while it runs changes nothing about where it goes.
   */
  addFiles = (conversationId: string, files: readonly PickedFile[], allowMedia = true, source?: 'voice_message'): { name: string; code: FileRefusal; byteLength?: number }[] => {
    const model = this.messaging;
    if (!model || this.closed || !files.length) return [];
    const conversation = model.state.conversations.find(row => row.id === conversationId);
    if (!conversation) return [];
    let authority: ReturnType<typeof channelWriteScope>;
    try { authority = channelWriteScope(conversation, this.uid); }
    catch (error) { this.actionError = codeOf(error, 'STALE_CHANNEL_MEMBERSHIP'); this.publish(); return []; }
    const key = this.draftKey(conversationId), scope = model.scope, old = this.draftFileLists.get(key) ?? EMPTY_FILES;
    const { accepted, refused } = admitFiles(old, files, allowMedia);
    const started = accepted.map(item => ({ ...item, ...authority, uploadId: crypto.randomUUID(),
      ...(source === 'voice_message' && item.mime === 'audio/wav' ? { voiceMessage: true as const } : {}) }));
    if (started.length) {
      this.draftFileLists.set(key, [...old, ...started.map(item => ({ uploadId: item.uploadId, name: item.name, mime: item.mime, byteLength: item.file.size, state: 'uploading' as const, sent: 0,
        ...(item.mime === 'audio/wav' && item.file instanceof Blob ? { voicePreview: item.file } : {}) }))]);
      for (const item of started) this.uploadSources.set(item.uploadId, item);
      this.publish();
      for (const item of started) this.startUpload(key, scope, conversationId, item);
    }
    return refused;
  };
  /** Take a file out of an unsent message. An upload in progress stops, and what the service already has of it is given up. */
  removeFile = (conversationId: string, uploadId: string): void => {
    const key = this.draftKey(conversationId), old = this.draftFileLists.get(key);
    if (!old?.some(file => file.uploadId === uploadId)) return;
    this.setDraftFiles(key, old.filter(file => file.uploadId !== uploadId));
    this.uploadSources.delete(uploadId);
    const running = this.uploads.get(uploadId);
    running?.controller.abort();
    if (this.waitingUploads.delete(uploadId)) {
      this.uploads.delete(uploadId);
      // A queued retry may have a partially created remote upload.
      if (!running?.retry) return;
    }
    const scope = this.messaging?.scope;
    // Wait only if the server might still be creating the upload. Part writes are
    // serialized against cancellation by its upload record.
    if (scope) void Promise.resolve(running?.created ? undefined : running?.done)
      .then(() => this.api.messages(executionCommand(scope, 'cancelUpload', { uploadId }))).catch(() => {});
  };
  retryFile = (conversationId: string, uploadId: string): void => {
    const key = this.draftKey(conversationId), scope = this.messaging?.scope, item = this.uploadSources.get(uploadId);
    const files = this.draftFileLists.get(key);
    if (!scope || !item || !files?.some(file => file.uploadId === uploadId && file.retryable) || this.uploads.has(uploadId)) return;
    this.setDraftFiles(key, files.map(file => file.uploadId === uploadId
      ? { ...file, state: 'uploading', error: undefined, retryable: false } : file));
    this.startUpload(key, scope, conversationId, item, true);
  };
  /** The files went out with a message: they leave the draft and stay with the service. */
  sentFiles = (conversationId: string, uploadIds: readonly string[]): void => {
    const key = this.draftKey(conversationId), old = this.draftFileLists.get(key);
    if (old && uploadIds.length) this.setDraftFiles(key, old.filter(file => !uploadIds.includes(file.uploadId)));
  };
  private setDraftFiles(key: string, files: DraftFile[]): void {
    if (files.length) this.draftFileLists.set(key, files); else this.draftFileLists.delete(key);
    this.publish();
  }
  private startUpload(key: string, scope: MessageScope, conversationId: string, item: UploadSource, retry = false): void {
    if (this.closed || !this.uploadSources.has(item.uploadId)) return;
    const job: ActiveUpload = { controller: new AbortController(), created: false, retry };
    this.uploads.set(item.uploadId, job);
    this.waitingUploads.set(item.uploadId, () => {
      this.runningUploads++;
      job.done = this.upload(key, scope, conversationId, item, job).finally(() => {
        this.runningUploads--;
        this.pumpUploads();
      });
    });
    this.pumpUploads();
  }
  private pumpUploads(): void {
    // Reserve a full picker limit per job across all drafts, including
    // retries. A removed job keeps its slot until its last read completes.
    for (const [id, start] of this.waitingUploads) {
      if (this.closed || (this.runningUploads + 1) * ATTACHMENT_FILE_BYTES > ATTACHMENT_MESSAGE_BYTES) break;
      this.waitingUploads.delete(id);
      start();
    }
  }
  private async upload(key: string, scope: MessageScope, conversationId: string, item: UploadSource, job: ActiveUpload): Promise<void> {
    const { uploadId } = item, { signal } = job.controller;
    // The file may have been taken out of the draft meanwhile; then there is nothing to report.
    const patch = (change: Partial<DraftFile>) => {
      const old = this.draftFileLists.get(key);
      if (old?.some(file => file.uploadId === uploadId) && !this.closed) this.setDraftFiles(key, old.map(file => file.uploadId === uploadId ? { ...file, ...change } : file));
    };
    try {
      const content = item.file instanceof Blob ? { blob: item.file } : { bytes: new Uint8Array(await item.file.arrayBuffer()) };
      await uploadAttachment(this.api, scope, conversationId, uploadId, { name: item.name, mime: item.mime, ...content },
        { signal, voiceMessage: item.voiceMessage, channelGeneration: item.channelGeneration, onCreated: () => { job.created = true; }, onProgress: sent => patch({ sent }) });
      this.uploadSources.delete(uploadId);
      patch({ state: 'ready', sent: item.file.size });
    } catch (error) {
      if (signal.aborted) return;
      const retryable = !isFinalUploadError(error);
      if (!retryable) this.uploadSources.delete(uploadId);
      patch({ state: 'failed', error: codeOf(error, 'UPLOAD_FAILED'), retryable });
    } finally { this.uploads.delete(uploadId); }
  }

  // ── Team list and selection ──

  /** Refetch the team list and the selected team's detail. The newest request for each wins. */
  readonly refresh = (): Promise<void> => this.refreshTeams();

  private async refreshTeams(retainSelectedDetail = false): Promise<void> {
    if (this.closed || this.pair) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    const previewing = !!this.teamPreview;
    const request = ++this.epoch, teamId = previewing ? '' : this.selection;
    const detailRequest = retainSelectedDetail ? this.detailEpoch : ++this.detailEpoch;
    if (!retainSelectedDetail) clearTimeout(this.detailTimer);
    this.refreshing++;
    try {
      const [list, current] = await Promise.allSettled([
        this.api.list(),
        teamId && !retainSelectedDetail ? this.api.detail(teamId) : Promise.resolve(null),
      ]);
      if (request !== this.epoch || this.closed) return;
      if (list.status === 'rejected') throw list.reason;
      this.teams = list.value.teams; this.listed = true;
      clearTimeout(this.previewExpiry);
      this.teamPreview = undefined;
      if (this.listError && this.loadError === this.listError) this.error = this.loadError = '';
      this.listError = '';
      const previousSelection = previewing ? '' : this.selection;
      const previousGeneration = this.messagingTeam?.generation;
      this.syncSelection();
      this.listCache?.save(this.teams, this.selection);
      if (this.selection && (this.selection !== previousSelection
        || (retainSelectedDetail && previousGeneration !== this.messagingTeam?.generation))) await this.refreshSelectedDetail();
      else if (!retainSelectedDetail) this.applyDetail(teamId, detailRequest, current);
    } catch (error) {
      if (request !== this.epoch || this.closed) return;
      this.listed = true; this.error = this.loadError = this.listError = codeOf(error);
      // Only a verdict hides what is shown; a connectivity failure keeps the last list and the open conversations.
      if (isVerdict(error)) {
        this.clearPreview();
        this.setSelection('');
        this.closeMessaging();
        this.directories.clear();
        this.detail = null; this.teams = []; this.link = '';
        this.reconcileWatchers();
      }
    } finally {
      this.refreshing--;
      this.publish();
    }
  }

  private async refreshSelectedDetail(): Promise<void> {
    const teamId = this.selection;
    if (this.closed || this.pair || !teamId) return;
    const request = ++this.detailEpoch;
    this.refreshing++;
    this.publish();
    try {
      this.applyDetail(teamId, request, { status: 'fulfilled', value: await this.api.detail(teamId) }, true);
    } catch (reason) {
      this.applyDetail(teamId, request, { status: 'rejected', reason }, true);
    } finally {
      this.refreshing--;
      this.publish();
    }
  }

  private applyDetail(teamId: string, request: number, current: PromiseSettledResult<TeamDetail | null>, verifyIndex = false): void {
    if (this.closed || request !== this.detailEpoch || teamId !== this.selection) return;
    if (current.status === 'rejected') {
      const code = codeOf(current.reason);
      this.error = this.loadError = this.listError || code;
      if (isVerdict(current.reason)) {
        this.clearPreview();
        this.detail = null;
        this.link = '';
        this.directories.delete(teamId);
      }
      if (verifyIndex && ['MEMBERSHIP_REQUIRED', 'STALE_MEMBERSHIP', 'SIGN_IN_REQUIRED', 'INVALID_SESSION'].includes(code)) {
        this.changed({ invalidated: true });
      }
      return;
    }
    const detail = current.value;
    if (detail && (detail.team.id !== teamId || this.messagingTeam?.generation !== detail.team.generation)) {
      this.clearPreview();
      this.detail = null;
      this.link = '';
      this.directories.delete(teamId);
      this.error = this.loadError = this.listError || 'STALE_MEMBERSHIP';
      if (verifyIndex) this.changed({ invalidated: true });
      return;
    }
    this.error = this.loadError = this.listError;
    this.detail = detail;
    if (detail) {
      this.teams = this.teams.map(team => team.id === teamId ? detail.team : team);
      this.messagingTeam = detail.team;
      this.directories.set(teamId, detail.members);
      this.watchSelectedRoster(detail.team);
    }
  }

  selectTeam = (id: string): void => {
    if (this.closed || id === this.selection) return;
    if (this.teamPreview?.teams.some(team => team.id === id)) {
      this.initialTeamId = id;
      this.openPreview(this.teamPreview.teams, id);
      this.listCache?.select(id);
      this.publish();
      return;
    }
    const summary = this.teams.find(team => team.id === id);
    if (!summary) return;
    this.setSelection(id); this.error = '';
    this.listCache?.select(id);
    this.openMessaging(summary);
    this.reconcileWatchers();
    void this.refreshSelectedDetail();
  };

  /** A lost response leaves the invite attempt available across panel navigation. */
  submitInvite = async (scope: MessageScope, options: InviteOptions & { conversationId?: string; role?: TeamInvite['role'] },
    submit: (requestId: string) => Promise<boolean>): Promise<boolean> => {
    if (this.closed) return false;
    const key = JSON.stringify([scope.teamId, scope.generation, options.conversationId]);
    const payload = JSON.stringify([options.name, options.maxUses, options.ttlSeconds, options.role]);
    let attempt = this.pendingInvites.get(key);
    if (attempt?.sending) return false;
    if (attempt?.payload !== payload) {
      attempt = { payload, id: crypto.randomUUID(), sending: false };
      this.pendingInvites.set(key, attempt);
    }
    attempt.sending = true;
    try {
      const saved = await submit(attempt.id);
      if (saved) this.pendingInvites.delete(key);
      return saved;
    } finally { attempt.sending = false; }
  };

  /** Run a team command: one at a time; ignored after an invalidation; refetches afterwards. Resolves `true` when applied. */
  execute = async (command: TeamCommand): Promise<boolean> => {
    if (this.busy || this.closed) return false;
    const authorized = this.authority;
    this.busy = true; this.error = ''; this.publish();
    try {
      const result = await this.api.execute(command);
      if (this.closed) return false;
      if (command.action === 'join') {
        if (!result.teamId || typeof result.generation !== 'number' || !Number.isSafeInteger(result.generation) || result.generation <= 0) throw new Error('STALE_MEMBERSHIP');
        // Account-scoped HTTP detail verifies current membership, independently of cached invalidations during join.
        const current = await this.api.detail(result.teamId);
        if (this.closed) return false;
        const self = current.members.find(member => member.uid === this.uid);
        if (current.team.id !== result.teamId || current.team.generation !== result.generation || self?.generation !== result.generation) throw new Error('STALE_MEMBERSHIP');
        this.clearPreview();
        this.setSelection(result.teamId);
        this.teams = [...this.teams.filter(team => team.id !== result.teamId), current.team];
        this.syncSelection();
        this.applyDetail(result.teamId, this.detailEpoch, { status: 'fulfilled', value: current });
        // The proof resolves confirmation; remaining refresh errors belong to the workspace load state.
        void this.refreshTeams(true);
        return true;
      }
      if (command.action === 'delete' || command.action === 'leave') {
        this.clearPreview();
        this.teams = this.teams.filter(team => team.id !== command.teamId);
        this.setSelection(''); this.closeMessaging();
        this.directories.delete(command.teamId);
        this.conversationByTeam.delete(command.teamId);
        this.reconcileWatchers();
        this.publish();
      }
      if (authorized !== this.authority) { await this.refresh(); return false; }
      if (result.code) this.link = inviteLink(result.code, this.api.inviteProjectId);
      if (result.teamId && command.action === 'create') this.setSelection(result.teamId);
      await this.refresh();
      return true;
    } catch (error) {
      this.error = codeOf(error);
      return false;
    } finally {
      this.busy = false;
      this.publish();
    }
  };

  // ── Conversations and messaging ──

  selectConversation = (id: string): void => {
    const model = this.messaging;
    if (model && (id !== model.selected || model.error)) model.select(id);
  };
  prefetchConversation = (id: string): void => { this.messaging?.prefetchConversation(id); };
  cancelConversationPrefetch = (id: string): void => { this.messaging?.cancelPrefetch(id); };
  /**
   * Open one conversation of one team, from a link or a list outside the workspace: the team is selected now when it is
   * listed, or once the list arrives. A team the viewer is not in is never replaced by another one; `loading` false with
   * `teamId` missing from `teams` means the viewer has no access, unless `loadError` says the list itself failed to load.
   */
  openConversation = (teamId: string, conversationId: string, options?: { joined?: boolean; channelGeneration?: number }): void => {
    if (this.closed || this.pair) return;
    this.conversationByTeam.set(teamId, { id: conversationId });
    if (options?.joined) this.confirmedAdmissions.set(teamId, { id: conversationId, generation: options.channelGeneration });
    if (this.selection === teamId && this.messaging) {
      if (options?.joined) {
        this.confirmedAdmissions.delete(teamId);
        this.messaging.select(conversationId, true, options.channelGeneration);
      } else this.selectConversation(conversationId);
      return;
    }
    if (this.teams.some(team => team.id === teamId)) { this.selectTeam(teamId); return; }
    if (this.teamPreview?.teams.some(team => team.id === teamId)) this.selectTeam(teamId);
    else if (!this.listed || this.teamPreview) {
      if (this.teamPreview) this.stopPreview();
      this.initialTeamId = teamId;
      this.publish();
    }
  };
  /** Reconnect the selected team's listeners and retry pending commands. */
  reconnect = (): void => {
    if (this.closed) return;
    const model = this.messaging;
    if (!model?.isClosed) { model?.reconnect(); return; }
    if (!this.pair) { void this.refresh(); return; }
    // A pair workspace is scoped by the signed-in friend's card and has no Team index.
    if (model.error === 'INVALID_SESSION' || model.error === 'SIGN_IN_REQUIRED') this.openMessaging(this.pair.team);
  };
  refreshBots = (): Promise<void> => this.botCards?.refresh() ?? Promise.resolve();

  /**
   * Run a messaging action with the panel's lock: one at a time, failures kept as `actionError`.
   * Resolves `true` when it ran to completion. A second call while one runs resolves `false` and does nothing.
   */
  run = async (action: () => Promise<unknown>): Promise<boolean> => {
    if (this.submitting || this.closed) return false;
    this.submitting = true; this.messageBusy = true; this.actionError = ''; this.publish();
    try { await action(); return true; }
    catch (error) { this.actionError = codeOf(error, 'UNKNOWN'); return false; }
    finally { this.submitting = false; this.messageBusy = false; this.publish(); }
  };
  /** `run` for components that take an action and report nothing back. */
  attempt = async (action: () => Promise<unknown>): Promise<void> => { await this.run(action); };

  /** Create a dm, group or channel with people and Bots. Selects it. Bots must be usable now. */
  createConversation = (kind: 'group' | 'channel', title: string, parties: string[], botParties: string[] = []): Promise<boolean> => this.run(async () => {
    const model = this.messaging;
    if (!model) return;
    if (botParties.some(key => !this.bots.some(bot => bot.sharedBotId === key && sharedBotUsable(bot)))) throw new Error('BOT_USE_REQUIRED');
    await model.create(kind, title.trim(), [this.uid, ...parties], botParties);
  });
  selectBotDm = async (bot: SharedBotCard, fresh = false): Promise<string | undefined> => {
    const model = this.messaging;
    if (!model) return;
    if (!sharedBotUsable(bot)) throw new Error('BOT_USE_REQUIRED');
    const existing = fresh ? undefined : findBotDm(model.state.conversations, this.uid, bot.sharedBotId, this.bots);
    if (existing) { model.select(existing.id); return existing.id; }
    return model.create('bot_dm', bot.name, [this.uid], [bot.sharedBotId]);
  };
  /** Open the viewer's Bot DM, creating it when `fresh` or when there is none. Throws when the Bot is not usable; wrap it in `attempt`. */
  startBotDm = async (bot: SharedBotCard, fresh = false): Promise<void> => { await this.selectBotDm(bot, fresh); };
  openBotDm = (bot: SharedBotCard, fresh = false): Promise<boolean> => this.run(() => this.startBotDm(bot, fresh));
  openBotExample = (bot: SharedBotCard, example: string): Promise<boolean> => this.run(async () => {
    const model = this.messaging, authority = this.authority;
    if (!model) return;
    const target = await this.selectBotDm(bot);
    if (!target || model.selected !== target || this.messaging !== model || !this.isCurrentScope(model.scope, authority)) return;
    // The ID comes from the same DM-opening path, so a slow directory listener cannot lose the draft.
    this.fillExample(target, example);
  });
  /** Explicitly mark the directory row through its current last message, including personal unread flags. */
  markRead = (conversationId: string = this.messaging?.selected ?? ''): Promise<boolean> =>
    this.run(async () => this.messaging?.markRead(undefined, conversationId));

  // ── Lifecycle ──

  /** Releases every listener, timer and controller. The workspace is unusable afterwards. */
  close(): void {
    if (this.closed) return;
    this.closed = true; this.epoch++; this.authority++;
    this.pendingInvites.clear();
    clearTimeout(this.previewExpiry);
    clearTimeout(this.timer);
    this.stopRoster();
    for (const upload of this.uploads.values()) upload.controller.abort();
    this.waitingUploads.clear(); this.uploads.clear(); this.uploadSources.clear(); this.draftFileLists.clear();
    this.closeMessaging();
    for (const watcher of this.watchers.values()) watcher.stop();
    this.watchers.clear(); this.unread.clear();
    for (const stop of this.stops.splice(0)) stop();
    this.listeners.clear();
  }

  // ── Internals ──

  private openPreview(teams: TeamListPreview['teams'], id: string): void {
    this.stopPreview();
    this.teamPreview = { teams, selectedTeamId: id };
    const generation = teams.find(team => team.id === id)?.generation;
    if (!generation) return;
    // Start the normal membership-gated SDK listener alongside HTTP. No roles or roster are restored.
    this.setSelection(id);
    this.openMessaging({ id, generation });
  }

  private stopPreview(): void {
    if (!this.teamPreview) return;
    this.teamPreview = undefined;
    if (!this.messagingTeam) {
      this.closeMessaging();
      this.setSelection('');
    }
  }

  private clearPreview(): void {
    clearTimeout(this.previewExpiry);
    this.stopPreview();
    this.listCache?.clear();
  }

  private changed(event: { invalidated?: boolean }): void {
    if (this.closed) return;
    clearTimeout(this.detailTimer);
    if (event.invalidated) {
      this.clearPreview();
      // Hide the selection's detail now, before refetching. Open conversations keep their own access checks.
      this.epoch++; this.detailEpoch++; this.authority++;
      this.detail = null; this.teams = []; this.link = ''; this.listed = false;
      for (const watcher of this.watchers.values()) watcher.stop();
      this.watchers.clear(); this.unread.clear();
      this.publish();
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.refresh(), this.refreshDelay);
  }

  private stopRoster(): void {
    const previous = this.roster;
    this.roster = undefined;
    previous?.stop();
    clearTimeout(this.detailTimer);
    clearTimeout(this.rosterRetry);
    this.rosterRetry = undefined;
    this.rosterRetryDelay = 1000;
  }

  private watchSelectedRoster(team: TeamSummary): void {
    const watch = this.api.watchTeamRoster;
    if (!watch || this.rosterRetry || (this.roster?.teamId === team.id && this.roster.generation === team.generation)) return;
    if (this.roster) this.stopRoster();
    const lease = { teamId: team.id, generation: team.generation, stop: () => {} };
    this.roster = lease;
    const ended = () => {
      if (this.closed || this.roster !== lease) return;
      this.roster = undefined;
      lease.stop();
      if (this.rosterRetryDelay === 1000) this.changed({ invalidated: true });
      this.rosterRetry = setTimeout(() => {
        this.rosterRetry = undefined;
        if (!this.closed && this.selection === team.id && this.messagingTeam?.generation === team.generation)
          this.watchSelectedRoster(team);
      }, this.rosterRetryDelay);
      this.rosterRetryDelay = Math.min(this.rosterRetryDelay * 2, 30000);
    };
    try {
      const stop = watch.call(this.api, lease, event => {
        if (this.closed || this.roster !== lease) return;
        if ('invalidated' in event) {
          if (event.terminal) ended(); else this.changed(event);
          return;
        }
        this.rosterRetryDelay = 1000;
        if (event.revision === this.detail?.rosterRevision) return;
        if (this.timer !== undefined) return;
        this.detailEpoch++;
        clearTimeout(this.detailTimer);
        this.detailTimer = setTimeout(() => void this.refreshSelectedDetail(), this.refreshDelay);
      });
      if (this.roster === lease) lease.stop = stop;
      else stop();
    } catch {
      ended();
    }
  }

  private setSelection(id: string): void {
    if (this.selection === id) return;
    this.detailEpoch++;
    this.stopRoster();
    this.selection = id; this.detail = null; this.link = '';
  }

  /** Make the controller follow the selected team's current membership. */
  private syncSelection(): void {
    if (this.selection && !this.teams.some(team => team.id === this.selection)) { this.directories.delete(this.selection); this.setSelection(''); }
    if (!this.selection && this.teams.length) {
      this.setSelection(this.teams.find(team => team.id === this.initialTeamId)?.id ?? this.teams[0]!.id);
    }
    this.initialTeamId = '';
    const summary = this.teams.find(team => team.id === this.selection);
    if (!summary) this.closeMessaging();
    else if (this.messaging?.isClosed || this.messaging?.scope.teamId !== summary.id || this.messaging.scope.generation !== summary.generation) {
      if (this.detail?.team.generation !== summary.generation) {
        this.detail = null;
        this.directories.delete(summary.id);
        this.stopRoster();
      }
      this.openMessaging(summary);
    }
    else {
      this.messagingTeam = summary;
      if (!this.botCards) this.startBotCards(this.messaging.scope);
    }
    this.reconcileWatchers();
  }

  private openMessaging(team: TeamSummary | Pick<TeamSummary, 'id' | 'generation'>): void {
    this.closeMessaging();
    const scope = { teamId: team.id, generation: team.generation };
    const account = this.accountOutbox?.attach(scope);
    const messaging = account?.model ?? new TeamMessaging(this.api, this.storage(), this.uid, scope);
    const stop = messaging.onChanged(() => { if (this.messaging === messaging) this.publish(); });
    const online = () => {
      this.botCards?.recover();
      if (messaging.isClosed) { this.reconnect(); return; }
      void messaging.refresh(); void this.refresh();
    };
    const focus = () => {
      this.botCards?.recover();
      if (messaging.isClosed) { this.reconnect(); return; }
      void messaging.refresh(); if (this.error) void this.refresh();
    };
    this.environment?.addEventListener('online', online); this.environment?.addEventListener('focus', focus);
    this.releaseMessaging = () => {
      stop();
      if (account) account.release(); else messaging.close();
      this.environment?.removeEventListener('online', online);
      this.environment?.removeEventListener('focus', focus);
    };
    this.messaging = messaging;
    this.messagingTeam = 'role' in team ? team : undefined;
    this.botTransportDown = this.botChannelsDown = 0; this.botFeedDown = false; this.bots = EMPTY_BOTS; this.blockedBotIds = []; this.botsLoaded = false; this.botsUnverified = false; this.botsError = ''; this.actionError = '';
    void messaging.start().catch(() => { if (this.messaging === messaging) { this.actionError = 'STORAGE_FAILED'; this.publish(); } });
    const saved = this.conversationByTeam.get(team.id);
    const remembered = saved?.generation === undefined || saved.generation === team.generation ? saved?.id : undefined;
    if (!remembered) this.conversationByTeam.delete(team.id);
    const admission = this.confirmedAdmissions.get(team.id);
    this.confirmedAdmissions.delete(team.id);
    if (remembered) messaging.select(remembered, admission?.id === remembered, admission?.generation);
    if (this.messagingTeam) this.startBotCards(scope);
  }

  private startBotCards(scope: MessageScope): void {
    const botCards = new BotCards(this.api, scope, (bots, error = '', blocked = []) => {
      if (this.botCards !== botCards) return;
      this.bots = bots ?? EMPTY_BOTS; this.blockedBotIds = blocked; this.botsUnverified = !bots || !!error; this.botsError = error; this.botsLoaded = this.botsLoaded || !!bots; this.publish();
    });
    this.botCards = botCards;
    void botCards.refresh();
  }

  private closeMessaging(): void {
    const model = this.messaging, team = this.messagingTeam;
    if (model) {
      if (team) this.unread.set(team.id, totalUnreadOf(model.state.conversations));
      if (model.selected) this.conversationByTeam.set(model.scope.teamId, { id: model.selected, generation: model.scope.generation });
    }
    this.releaseMessaging?.();
    this.botCards?.close();
    this.releaseMessaging = undefined; this.botCards = undefined; this.messaging = undefined; this.messagingTeam = undefined;
    this.botTransportDown = this.botChannelsDown = 0; this.botFeedDown = false; this.bots = EMPTY_BOTS; this.blockedBotIds = []; this.botsLoaded = false; this.botsUnverified = false; this.botsError = '';
  }

  /** Keep one directory-only listener per other team, up to the limit; the selected team uses its controller. */
  private reconcileWatchers(): void {
    if (this.closed) return;
    const wanted = new Map(this.teams.filter(team => team.id !== this.selection).slice(0, this.maxWatchedTeams).map(team => [team.id, team] as const));
    for (const [id, watcher] of this.watchers) {
      if (wanted.get(id)?.generation === watcher.generation) continue;
      watcher.stop(); this.watchers.delete(id); this.unread.delete(id);
    }
    for (const team of wanted.values()) if (!this.watchers.has(team.id)) this.watch(team);
    for (const id of [...this.unread.keys()]) if (id !== this.selection && !wanted.has(id)) this.unread.delete(id);
  }

  private watch(team: TeamSummary): void {
    const scope = { teamId: team.id, generation: team.generation };
    const watcher = { generation: team.generation, stop: () => {} };
    let rows = new Map<string, TeamConversation>();
    this.watchers.set(team.id, watcher);
    try {
      watcher.stop = this.api.watchMessages(scope, '', snapshot => {
        if (this.closed || this.watchers.get(team.id) !== watcher) return;
        if (snapshot.uid !== this.uid || snapshot.teamId !== team.id || snapshot.generation !== team.generation) return;
        let total: number;
        if (snapshot.kind === 'directory') {
          rows = new Map(snapshot.conversations.map(value => [value.id, mergeConversation(rows.get(value.id), value)]));
          total = totalUnreadOf(rows.values());
        } else if (snapshot.kind === 'read') {
          const row = rows.get(snapshot.conversationId);
          if (!row) return;
          const updated = mergeConversationRead(row, snapshot);
          if (updated === row) return;
          rows.set(row.id, updated);
          total = (this.unread.get(team.id) ?? 0) + unreadCount(updated) - unreadCount(row);
        } else if (snapshot.kind === 'error') {
          // Revoked or failed: stop counting; the next list refresh restarts the listener if the team is still there.
          watcher.stop(); this.watchers.delete(team.id); this.unread.delete(team.id); this.publish();
          return;
        } else return;
        if (total !== this.unread.get(team.id)) {
          this.unread.set(team.id, total);
          this.publish();
        }
      });
    } catch { this.watchers.delete(team.id); }
  }

  private publish(): void {
    if (this.closed) return;
    this.current = this.build();
    for (const listener of [...this.listeners]) listener();
  }

  private build(): TeamsSnapshot {
    const model = this.messaging, selected = model?.selected ?? '';
    const conversations = model?.state.conversations ?? EMPTY_CONVERSATIONS;
    const unreadByTeam: Record<string, number> = Object.fromEntries(this.unread);
    if (model && this.messagingTeam) {
      const id = this.messagingTeam.id;
      unreadByTeam[id] = this.current?.messaging === model && this.current.conversations === conversations
        ? this.current.unreadByTeam[id]! : totalUnreadOf(conversations);
    }
    const team = this.teams.find(value => value.id === this.selection) ?? (this.selection && this.messagingTeam?.id === this.selection ? this.messagingTeam : undefined);
    return {
      uid: this.uid, authority: this.authority, loading: !this.listed, busy: this.busy, messageBusy: this.messageBusy,
      error: this.error, loadError: this.loadError, actionError: this.actionError,
      directoryDuringRefresh: !!this.listCache && !this.listed && !this.busy && !this.detail
        && !!model && !model.isClosed && !model.error && conversations.length > 0,
      teams: this.teams, teamPreview: this.teamPreview, selectedTeamId: this.selection, team, detail: this.detail,
      detailLoading: !!this.selection && this.detail === null && this.refreshing > 0,
      directory: this.detail?.members ?? this.directories.get(this.selection) ?? EMPTY_MEMBERS,
      inviteLink: this.link, messaging: model, conversations, selectedConversationId: selected,
      conversation: conversations.find(value => value.id === selected),
      messages: model?.state.threads[selected]?.messages ?? EMPTY_MESSAGES,
      pending: model?.visiblePending ?? EMPTY_OUTBOX, creation: model?.state.creation, offline: model?.offline ?? false,
      messagingConnecting: model?.connecting ?? !!this.selection, messagingError: model?.error ?? '',
      draftFiles: this.draftFileLists.get(this.draftKey(selected)) ?? EMPTY_FILES,
      draftText: this.draft(selected),
      draftFillRevision: this.draftFillRevision,
      bots: this.bots, botIndex: this.botCards?.indexInfo, blockedBotIds: this.blockedBotIds, botsLoaded: this.botsLoaded, botChannelsDown: this.botChannelsDown, botsUnverified: this.botsUnverified || this.botFeedDown, botsError: this.botsError,
      unreadByTeam, totalUnread: Object.values(unreadByTeam).reduce((sum, value) => sum + value, 0),
    };
  }
}
