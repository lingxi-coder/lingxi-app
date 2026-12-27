import { DataPermissions, DataProposals } from './ConversationData.js';
import { teamsFeatures } from './releaseFeatures.js';
import { formatTags, messageFormatParts, type MessageFormat } from './message-format.js';
import { mentionTextParts } from './mentions.js';
import {SourceNoticePreview} from '../inbox/SourceNoticePreview';
import type {InboxNoticeTarget} from '../inbox/contracts';
import { NotificationsContext } from '../inbox/notification-context.js';
import { durableReadFrontier,observeTranscript,type VisibleReadFrontier } from '../inbox/visibility.js';
import { Fragment, lazy, memo, Suspense, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { TeamCallButton } from './TeamCallButton';
import { canChannelSend } from './channel-settings';
import { createPortal } from 'react-dom';
import { BotChatInfo } from './BotChatInfo';
import { BotPanelTarget, ChatTopbarHeader, ChatTopbarTarget, TopbarConnection } from './ChatTopbar';
import { useTeamTasks } from './bot-runs.js';
import type { TeamTaskView } from './execution.js';
import { MemberHome } from './MemberHome';
import { TeamLoading, teamHeading, teamLoadingState } from './TeamLoading';
import { conversationShareLink } from './share.js';
import { ShareLinkButton } from './ShareLinkButton';
import { botAvailabilityText } from './BotMemberDetails';
import { BotDatasetTaskSettings } from './BotDatasetTaskSettings.js';
import { snippet } from './compose.js';
import { readBotAnswer, saveBotAnswer, type BotAnswerDraft } from './drafts.js';
import { Composer, composerLock } from './Composer';
import { messageErrorText } from './errors.js';
import { ApprovalCard } from './ApprovalCard';
import { lazyDataset } from './lazyDataset.js';
import { DatasetPageCard, DatasetPagePublisher } from './DatasetPage.js';
import { BotVoiceNotice } from './BotVoiceNotice';
import { MessageFiles } from './MessageFiles';
import { PostActions } from './PostActions';
import { retainPostPages, updatePost, type CachedPostPage, type PostPage } from './post-history.js';
import { isImage, type MessageAttachment } from './attachments.js';
import { executionCommand, visibleTaskMessageIds } from './execution.js';
import { canEditMessage, canRetryBotHostError, channelWriteScope, createsMessage, pendingPayload, rememberTranscriptChanges, supportsChatSchedules, type TeamConversation, type TeamMessage,
  botReadDelivery, type TranscriptChanges, type VisiblePendingMessage } from './messages.js';
import { ArtifactButton, BotRun } from './BotRunCards';
import { VisualizationComposer } from './VisualizationComposer.js';
import { VisualizationMessage } from './VisualizationMessage.js';
import { AutoReplyDialog, autoReplyBots } from './AutoReplyDialog';
import { ChatScheduleReceipt } from './ChatScheduleReceipt';
import { BotScopeDialog, scopedBots } from './BotScopeDialog';
import { TriageLogDialog } from './TriageLogDialog';
import { useTriageReasons } from './triage-hooks.js';
import { maintainsBot, triageBots } from './triage-log.js';
import { HeldReplyCard } from './HeldReplyCard';
import { useHeldReplies } from './held-hooks.js';
import { heldReplyBots, placeHeld, type HeldRow } from './held-replies.js';
import { botReadGaps, buildStreamRows, formatClock, formatPostTime, placeTasks, visibleStart, WINDOW_SIZE, type StreamRow } from './stream.js';
import { Avatar, ConversationLead, Dialog, Icon, PopupMenu, TeamMark, platformNotice, useDocumentShown, useIsoLayoutEffect, type MenuItem, type RenderAvatar, type RenderMarkdown } from './ui';
import { conversationLabel, unreadCount, type Identity, type TeamsSnapshot, type TeamsWorkspace } from './workspace.js';
import { intlTag, teamsText, useTeamsText } from './i18n.js';

const DatasetConversationPicker = lazyDataset(() => import('./DatasetConversation.js').then(module => module.DatasetConversationPicker));
const SharedDatasetCard = lazyDataset(() => import('./DatasetConversation.js').then(module => module.SharedDatasetCard));
const ChatSchedulesContent = lazy(() => import('./ChatSchedulesDialog.js').then(module => ({ default: module.ChatSchedulesContent })));

function ChatSchedulesDialog({ onClose, conversationTitle, ...props }: Parameters<typeof ChatSchedulesContent>[0] & {
  conversationTitle: string; onClose(): void;
}): ReactElement {
  const t = useTeamsText(props.locale);
  const key = JSON.stringify([props.scope.teamId, props.scope.generation, props.conversationId, props.channelGeneration, props.initialScheduleId]);
  return <Dialog title={t('teams_chat_schedules')} subtitle={conversationTitle} closeLabel={t('common_close')} onClose={onClose}>
    <Suspense fallback={<div className="tw-form tw-schedules"><p role="status">{t('teams_loading')}</p></div>}>
      <ChatSchedulesContent key={key} {...props} />
    </Suspense>
  </Dialog>;
}

/**
 * A friend chat (D9) uses a pair team and the friend's profile in its header. A friendship's Bot DM (D22) uses the regular Teams header.
 */
export interface FriendHeader {
  uid: string; name: string; handle?: string;
  /** The right of the header: the friend menu. */
  actions?: ReactNode;
  onOpenProfile?(): void;
}

export interface TeamConversationViewProps {
  notificationTarget?:InboxNoticeTarget;
  sharedPostId?: string;
  onExitPost?(): void;
  workspace: TeamsWorkspace;
  snapshot: TeamsSnapshot;
  /** Show the team's Bot directory and recent work when no conversation is selected. */
  showMemberHome?: boolean;
  onOpenMember?(member: TeamsSnapshot['directory'][number]): void;
  /** Whether the settings window or details drawer is open. */
  detailsOpen?: boolean;
  onOpenConversationSettings?(opener: HTMLButtonElement): void;
  onToggleDetails?(opener: HTMLButtonElement): void;
  panelId?: string;
  /** Settings covers this mounted conversation; messages underneath should not count as read. */
  covered?: boolean;
  renderAvatar?: RenderAvatar;
  /** Renders a shared Bot's messages and documents as Markdown. People's messages stay plain text. */
  renderMarkdown?: RenderMarkdown;
  /** The app's language, as a code or a BCP 47 tag (`en`, `zh-Hans`, `zh-TW`, `ja`, `ko`): it picks the language of the text and the locale of times and day labels. */
  locale: string;
  /** The current time for "Today" and "Yesterday". Defaults to now. */
  now?: number | Date;
  friend?: FriendHeader;
  /** A Back button at the start of the header: a friendship's Bot DM returns to the friend chat (D22). */
  onBack?(): void;
}

/** The second line of the header: who is in the conversation, or whether its Bot is reachable. */
export function conversationSubtitle(conversation: TeamConversation, snapshot: Pick<TeamsSnapshot, 'bots' | 'directory' | 'uid'>, locale: string): string {
  const t = teamsText(locale);
  if (conversation.kind === 'bot_dm') {
    const card = snapshot.bots.find(bot => conversation.participants.includes(`shared_bot:${bot.sharedBotId}`));
    if (!card) return '';
    const owner = snapshot.directory.find(member => member.uid === card.maintainer.uid)?.displayName || (card.maintainer.uid === snapshot.uid ? t('teams_you') : t('teams_member'));
    const presence = botAvailabilityText(card, locale);
    return `${presence} · ${t('teams_bot_owner_fmt', owner)}`;
  }
  if (conversation.kind === 'dm') return t('teams_label_direct');
  // Participants mix people (`user:`) and shared Bots (`shared_bot:`); only people are members.
  const members = conversation.participants.filter(id => id.startsWith('user:')).length;
  const bots = conversation.participants.filter(id => id.startsWith('shared_bot:')).length;
  const people = members ? t(members === 1 ? 'teams_members_count_one_fmt' : 'teams_members_count_other_fmt', members) : '';
  const botText = bots ? t(bots === 1 ? 'teams_bots_count_one_fmt' : 'teams_bots_count_other_fmt', bots) : '';
  return [people, botText].filter(Boolean).join(' · ');
}

/** What the pane says while no conversation is open, and why. */
function emptyState(snapshot: TeamsSnapshot, locale: string): { title: string; body: string } {
  const t = teamsText(locale);
  if (!snapshot.teams.length) return { title: t('tw_conv_no_team_title'), body: t('tw_conv_no_team_hint') };
  if (!snapshot.team) return { title: t('teams_choose_team'), body: t('tw_conv_pick_team') };
  if (!snapshot.conversations.length) return { title: t('teams_no_conversations'), body: t('tw_conv_start_hint') };
  return { title: t('teams_choose_conversation'), body: t('tw_conv_pick_conversation') };
}

function canOpenSchedules(conversation: TeamConversation, uid: string): boolean {
  const principal = 'user:' + uid;
  const admission = conversation.channelMemberGenerations?.[principal];
  return supportsChatSchedules(conversation) && conversation.participants.includes(principal)
    && (conversation.kind !== 'channel' || (Number.isSafeInteger(admission) && (admission ?? 0) > 0));
}

/**
 * The middle column: header, message stream, composer. It shows the workspace's open conversation
 * and is rebuilt (drafts aside) whenever another one is opened.
 */
export function TeamConversationView(props: TeamConversationViewProps): ReactElement {
  const { snapshot, locale, notificationTarget, showMemberHome = true } = props;
  const [dismissed, setDismissed] = useState('');
  const token = notificationTarget ? JSON.stringify([snapshot.uid, notificationTarget.key,
    notificationTarget.generation, notificationTarget.through, notificationTarget.messageId,
    notificationTarget.taskId, notificationTarget.kind]) : '';
  const t = useTeamsText(locale);
  const conversation = snapshot.conversation, model = snapshot.messaging;
  const team = snapshot.team ?? (conversation && model ? { id: model.scope.teamId, generation: model.scope.generation } : undefined);
  const hasTopbar = useContext(ChatTopbarTarget) !== undefined;
  if (!conversation || !model || !team) {
    const homeTeam = !snapshot.selectedConversationId && !snapshot.creation ? snapshot.team : undefined;
    const heading = !snapshot.selectedConversationId && !snapshot.creation ? teamHeading(snapshot) : undefined;
    const memberHome = showMemberHome && !snapshot.loading ? homeTeam : undefined;
    const loading = memberHome || snapshot.creation ? undefined : teamLoadingState(snapshot);
    const toggleDetails = homeTeam ? props.onToggleDetails : undefined;
    const chrome = hasTopbar || toggleDetails ? <ChatTopbarHeader><header className="tw-conv-head">
      <div className="tw-conv-identity tw-team-home-heading">
        {heading ? <TeamMark id={heading.id} name={heading.name} avatar={snapshot.detail?.team.id === heading.id ? snapshot.detail.profile?.avatar : undefined} /> : null}
        <div className="tw-conv-title"><h2>{heading?.name ?? snapshot.team?.name ?? t('teams_title')}</h2></div>
      </div>
      {toggleDetails ? <div className="tw-head-actions">
        <button type="button" id={props.panelId ? props.panelId + '-opener' : undefined} className="tw-icon-btn"
          aria-expanded={!!props.detailsOpen} aria-controls={props.detailsOpen ? props.panelId : undefined}
          aria-label={t('teams_team_details')} title={t('teams_team_details')} onClick={event => toggleDetails(event.currentTarget)}>
          <Icon name="panel" />
        </button>
      </div> : null}
    </header></ChatTopbarHeader> : null;
    if (memberHome) return <>{chrome}<MemberHome key={`${snapshot.uid}:${memberHome.id}:${memberHome.generation}`} workspace={props.workspace} snapshot={snapshot} locale={locale} renderAvatar={props.renderAvatar} renderMarkdown={props.renderMarkdown} /></>;
    if (loading) return <>{chrome}<TeamLoading label={t(loading)} /></>;
    if (snapshot.loadError && !snapshot.team) return <>{chrome}</>;
    const { title, body } = emptyState(snapshot, locale);
    return <>{chrome}<section className="tw-scope tw-conv tw-conv-empty">
      <div className="tw-empty"><h2>{title}</h2><p>{body}</p><p className="tw-hint">{platformNotice(locale)}</p></div>
      {snapshot.creation ? <CreationBanner workspace={props.workspace} snapshot={snapshot} locale={locale} /> : null}
    </section></>;
  }
  if (notificationTarget && token !== dismissed &&
    (!notificationTarget.key || notificationTarget.key === `team:${team.id}:${conversation.id}`)) {
    const uid = snapshot.uid;
    const canOpenSchedule = canOpenSchedules(conversation, uid);
    return <SourceNoticePreview key={`${team.id}:${team.generation}:${conversation.id}:${token}`} api={props.workspace.api} kind="team" sourceId={team.id}
      generation={team.generation} conversationId={conversation.id} locale={locale} target={notificationTarget}
      renderMarkdown={props.renderMarkdown} onReturn={() => setDismissed(token)}
      renderChatSchedule={canOpenSchedule ? (id, onClose) => {
        const { channelGeneration } = channelWriteScope(conversation, uid);
        const botsById = new Map(snapshot.bots.map(bot => [bot.sharedBotId, bot]));
        const membersById = new Map(snapshot.directory.map(member => [member.uid, member]));
        return <ChatSchedulesDialog api={props.workspace.api} scope={{ teamId: team.id, generation: team.generation }}
          conversationId={conversation.id} conversationTitle={conversationLabel(conversation, snapshot.directory, uid, { bots: snapshot.bots, locale })}
          channelGeneration={channelGeneration} initialScheduleId={id}
          botName={id => botsById.get(id)?.name || t('teams_bot_tag')}
          creatorName={id => membersById.get(id)?.displayName || (id === uid ? t('teams_you') : t('teams_member'))}
          locale={locale} onClose={onClose} />;
      } : undefined} />;
  }
  const admission = conversation.channelMemberGenerations?.['user:' + snapshot.uid];
  return <ConversationPane key={JSON.stringify([snapshot.uid, team.id, team.generation, conversation.id, admission, props.sharedPostId])} {...props} conversation={conversation} model={model} team={team} />;
}

export function CreationBanner({ workspace, snapshot, locale }: { workspace: TeamsWorkspace; snapshot: TeamsSnapshot; locale: string }): ReactElement | null {
  const creation = snapshot.creation, model = snapshot.messaging;
  if (!creation || !model) return null;
  const t = useTeamsText(locale);
  return <div className="tw-banner" role="status" data-kind="creation">
    <span>{t('tw_conv_creating')} <b>{pendingPayload(creation).title}</b> {creation.error ? messageErrorText(creation.error, locale) : ''}</span>
    <button type="button" className="tw-link" disabled={Boolean(creation.attempted && !creation.error) || (creation.leaseUntil ?? 0) > Date.now()}
      onClick={() => void workspace.attempt(() => model.discardCreation())}>{t('teams_message_discard')}</button>
  </div>;
}

type Pane = TeamConversationViewProps & { conversation: TeamConversation; model: NonNullable<TeamsSnapshot['messaging']>; team: Pick<NonNullable<TeamsSnapshot['team']>, 'id' | 'generation'> };

const supportsVisualization = (kind: TeamConversation['kind']) =>
  kind === 'channel' || kind === 'dm' || kind === 'bot_dm';

function ConversationPane({ workspace, snapshot, conversation, model, team, onOpenMember, detailsOpen, onToggleDetails, onOpenConversationSettings, panelId, renderAvatar, renderMarkdown, locale, now, friend, onBack, sharedPostId, onExitPost, covered = false }: Pane): ReactElement {
  const botChat = conversation.kind === 'bot_dm';
  const botPanel = useContext(BotPanelTarget);
  const [localDetails, setLocalDetails] = useState(false);
  const notifications = useContext(NotificationsContext);
  const t = useTeamsText(locale);
  const titleId = useId();
  const hasTopbar = useContext(ChatTopbarTarget) !== undefined;
  const uid = snapshot.uid, messages = snapshot.messages, tag = intlTag(locale);
  const channel = conversation.kind === 'channel';
  const postsMode = channel && conversation.posting?.mode === 'posts';
  const [currentMinute, setCurrentMinute] = useState(() => Math.floor(Date.now() / 60000));
  useEffect(() => {
    if (now !== undefined || !channel) return;
    const tick = () => setCurrentMinute(Math.floor(Date.now() / 60000));
    const timer = setInterval(tick, 60000);
    document.addEventListener('visibilitychange', tick);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', tick); };
  }, [now, channel]);
  const minute = now === undefined ? (channel ? currentMinute : Math.floor(Date.now() / 60000)) : Math.floor(Number(now) / 60000);
  const [threadPages, setThreadPages] = useState(() => new Map<string, CachedPostPage>());
  const [threadLoading, setThreadLoading] = useState(new Set<string>());
  const threadRequests = useRef(new Map<string, { changes: TranscriptChanges; controller: AbortController }>());
  const cancelPostReads = useCallback(() => {
    for (const { controller } of threadRequests.current.values()) controller.abort();
    threadRequests.current.clear();
  }, []);
  useEffect(() => cancelPostReads, [cancelPostReads]);
  const openThreads = useRef(new Set<string>());
  const reloadingThreads = useRef(new Set<string>());
  const trimPostPages = useCallback((pages: Map<string, CachedPostPage>) =>
    retainPostPages(pages, openThreads.current, model.state.threads[conversation.id]?.messages ?? [], sharedPostId),
  [model, conversation.id, sharedPostId]);
  const recordThreadOpen = useCallback((id: string, open: boolean) => {
    if (open) { openThreads.current.add(id); return; }
    reloadingThreads.current.delete(id);
    if (!openThreads.current.delete(id)) return;
    setThreadPages(previous => {
      const page = previous.get(id);
      if (!page) return previous;
      const recent = new Map(previous);
      recent.delete(id);
      recent.set(id, page);
      return trimPostPages(recent);
    });
  }, [trimPostPages]);
  useEffect(() => {
    if (!openThreads.current.size) return;
    const present = new Set<string>();
    for (const message of messages) {
      present.add(message.id);
      if (message.postId) present.add(message.postId);
    }
    let retired = false;
    for (const id of openThreads.current) {
      if (id === sharedPostId || present.has(id)) continue;
      openThreads.current.delete(id);
      reloadingThreads.current.delete(id);
      retired = true;
    }
    if (retired) setThreadPages(trimPostPages);
  }, [messages, sharedPostId, trimPostPages]);
  const [threadErrors, setThreadErrors] = useState(new Set<string>());
  const [startId, setStartId] = useState<string>();
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const requestingEarlier = useRef(false);
  const [editing, setEditing] = useState<TeamMessage>(), [reply, setReply] = useState<TeamMessage>(), [recall, setRecall] = useState<TeamMessage>();
  const [datasetPickerOpen, setDatasetPickerOpen] = useState(false);
  const [takeBack, setTakeBack] = useState<{ file: MessageAttachment; conversation: TeamConversation; changeId: string; commandId: string }>();
  const [autoReplyOpen, setAutoReplyOpen] = useState(false), [botScopeOpen, setBotScopeOpen] = useState(false);
  const [schedules, setSchedules] = useState<{ id?: string }>();
  /** The auto-reply log of this Chat, and the Bots the service said this person does not maintain after all. */
  const [triageOpen, setTriageOpen] = useState(false), [triageDenied, setTriageDenied] = useState<string[]>([]);
  const answerKey = JSON.stringify([uid, team.id, team.generation, conversation.id,
    conversation.channelMemberGenerations?.['user:' + uid]]);
  const [answerDraft, setAnswerDraft] = useState(() => readBotAnswer(answerKey));
  const currentAnswer = useRef(answerDraft);
  const [answerStorageFailed, setAnswerStorageFailed] = useState(false);
  const saveAnswer = (draft?: BotAnswerDraft) => {
    currentAnswer.current = draft;
    setAnswerDraft(draft);
    try { saveBotAnswer(answerKey, draft); setAnswerStorageFailed(false); }
    catch { setAnswerStorageFailed(true); }
  };
  const [focusToken, setFocusToken] = useState(0);
  const tail = messages.at(-1);
  const shown = useDocumentShown();
  const showReceipt = conversation.kind === 'dm' && shown && !covered && !snapshot.offline
    && tail?.author.kind === 'user' && tail.author.uid === uid && !tail.recalled && tail.seq >= conversation.lastSeq;
  const [peerRead, setPeerRead] = useState<number | null>(null);
  useEffect(() => {
    const receipt = workspace.api.peerReceipt;
    if (!showReceipt || !receipt) { setPeerRead(null); return; }
    let live = true, timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const result = await receipt({ teamId: team.id, generation: team.generation }, conversation.id);
        if (live) setPeerRead(result.readThrough);
      } catch {
        if (live) setPeerRead(null);
      }
      if (live) timer = setTimeout(load, 30_000);
    };
    void load();
    return () => { live = false; clearTimeout(timer); };
  }, [workspace, conversation.id, showReceipt, team.id, team.generation]);
  const [pinned, setPinned] = useState(true);
  const [seen, setSeen] = useState(() => messages[messages.length - 1]?.seq ?? 0);
  const scroller = useRef<HTMLDivElement>(null), content = useRef<HTMLOListElement>(null);
  const pinnedRef = useRef(true), placed = useRef(false), pendingCount = useRef(snapshot.pending.length);
  const anchor = useRef<{ targetId: string; row: HTMLElement; offset: number }>();

  const label = friend ? friend.name : conversationLabel(conversation, snapshot.directory, uid, { bots: snapshot.bots, locale });
  const unread = unreadCount(conversation);
  const start = useMemo(() => visibleStart(messages, { startId, lastReadSeq: conversation.lastReadSeq, uid }), [messages, startId, conversation.lastReadSeq, uid]);
  const visible = useMemo(() => messages.slice(start), [messages, start]);
  const byId = useMemo(() => {
    const indexed = new Map<string, TeamMessage>();
    for (const page of threadPages.values()) {
      indexed.set(page.root.id, page.root);
      for (const reply of page.replies) indexed.set(reply.id, reply);
    }
    for (const message of messages) {
      if ((indexed.get(message.id)?.changeSeq ?? -1) <= message.changeSeq) indexed.set(message.id, message);
    }
    return indexed;
  }, [messages, threadPages]);
  const { outgoing, operations } = useMemo(() => {
    const outgoing = new Map<string, { message: TeamMessage; intent: VisiblePendingMessage; fileCount: number }>();
    const operations: VisiblePendingMessage[] = [];
    for (const intent of snapshot.pending) {
      const payload = pendingPayload(intent);
      if (!createsMessage(intent) || byId.has(payload.messageId) || outgoing.has(payload.messageId)) {
        operations.push(intent);
        continue;
      }
      const replyTo = 'replyTo' in payload ? payload.replyTo : undefined;
      const target = replyTo ? byId.get(replyTo) : undefined;
      const postId = target?.postId ?? (target?.channelPost ? replyTo : undefined);
      const message: TeamMessage = {
        id: payload.messageId, seq: 0, changeId: payload.changeId, changeSeq: 0, author: { kind: 'user', uid },
        kind: 'text', text: payload.text, createdAt: intent.enqueuedAt ?? null,
        replyTo,
        ...(postId ? { postId } : 'channelMode' in payload && payload.channelMode === 'posts' && !replyTo ? { channelPost: true as const } : {}),
        mentionEntities: 'mentionEntities' in payload ? payload.mentionEntities : undefined,
        formats: payload.formats,
      };
      outgoing.set(message.id, { message, intent, fileCount: 'attachments' in payload ? payload.attachments?.length ?? 0 : 0 });
    }
    return { outgoing, operations };
  }, [snapshot.pending, byId, uid]);
  const rows = useMemo(() => buildStreamRows(outgoing.size ? [...visible, ...Array.from(outgoing.values(), value => value.message)] : visible,
    { lastReadSeq: conversation.lastReadSeq, uid, locale: tag, now: minute * 60_000 }), [visible, outgoing, conversation.lastReadSeq, uid, tag, minute]);
  const loadPost = useCallback(async (postId: string, older = false) => {
    const cached = threadPages.get(postId);
    if (threadRequests.current.has(postId) || (!older && cached && !cached.rootOnly)) return;
    const changes: TranscriptChanges = new Map();
    const controller = new AbortController();
    threadRequests.current.set(postId, { changes, controller });
    setThreadLoading(new Set(threadRequests.current.keys()));
    setThreadErrors(previous => new Set([...previous].filter(id => id !== postId)));
    const before = older ? cached?.next ?? undefined : undefined;
    try {
      const page = await workspace.api.messages<PostPage>({
        action: 'postHistory', teamId: team.id, generation: team.generation, conversationId: conversation.id, postId, ...(before !== undefined ? { before } : {}),
      }, controller.signal);
      if (controller.signal.aborted) return;
      setThreadPages(previous => {
        const prior = before !== undefined ? previous.get(postId) : undefined;
        const root = prior && prior.root.changeSeq > page.root.changeSeq ? prior.root : page.root;
        const updated = updatePost({ ...page, root, replies: [...page.replies, ...(prior?.replies ?? [])] }, changes);
        if (!updated) return previous;
        const pages = new Map(previous);
        pages.delete(postId);
        pages.set(postId, updated);
        return trimPostPages(pages);
      });
    } catch {
      if (!controller.signal.aborted) setThreadErrors(previous => new Set(previous).add(postId));
    } finally {
      if (threadRequests.current.get(postId)?.controller === controller) {
        threadRequests.current.delete(postId);
        setThreadLoading(new Set(threadRequests.current.keys()));
      }
    }
  }, [threadPages, workspace.api, team.id, team.generation, conversation.id, trimPostPages]);
  useEffect(() => model.onTranscriptChanged(change => {
    if (change.conversationId !== conversation.id) return;
    if (change.rebase) {
      cancelPostReads();
      setThreadLoading(new Set());
      reloadingThreads.current = new Set(openThreads.current);
      setThreadPages(new Map());
      setThreadErrors(new Set());
      return;
    }
    for (const { changes } of threadRequests.current.values()) rememberTranscriptChanges(changes, change);
    const changes: TranscriptChanges = new Map();
    rememberTranscriptChanges(changes, change);
    if (changes.size) setThreadPages(previous => {
      let updated = previous;
      for (const [id, page] of previous) {
        const next = updatePost(page, changes);
        if (next === page) continue;
        if (updated === previous) updated = new Map(previous);
        if (next) updated.set(id, next);
        else updated.delete(id);
      }
      return trimPostPages(updated);
    });
  }), [model, conversation.id, cancelPostReads, trimPostPages]);
  useEffect(() => {
    if (snapshot.offline) return;
    let remaining = 4 - threadRequests.current.size;
    for (const id of reloadingThreads.current) {
      if (remaining <= 0) break;
      if (threadRequests.current.has(id)) continue;
      reloadingThreads.current.delete(id);
      remaining--;
      void loadPost(id);
    }
  }, [snapshot.offline, loadPost, threadLoading]);
  useEffect(() => {
    if (sharedPostId && !snapshot.offline && !threadErrors.has(sharedPostId)) void loadPost(sharedPostId);
  }, [sharedPostId, snapshot.offline, threadErrors, loadPost]);
  const { postReplies, unreadReply, timeline } = useMemo(() => {
    const anchor = rows.findIndex(row => row.type === 'unread');
    const next = anchor < 0 ? undefined : rows[anchor + 1];
    const unreadReply = next?.type === 'message' && next.message.postId ? next.message : undefined;
    const replies = new Map<string, Extract<(typeof rows)[number], { type: 'message' }>[]>();
    const roots = new Set<string>();
    for (const row of rows) if (row.type === 'message') {
      if (row.message.channelPost) roots.add(row.message.id);
      if (row.message.postId) {
        const thread = replies.get(row.message.postId) ?? [];
        thread.push(row);
        replies.set(row.message.postId, thread);
      }
    }
    for (const [id, page] of threadPages) {
      const loaded = replies.get(id) ?? [];
      const byId = new Map(page.replies.map(message => [message.id, { type: 'message' as const, key: message.id, message, grouped: false }]));
      for (const row of loaded) {
        if ((byId.get(row.message.id)?.message.changeSeq ?? -1) <= row.message.changeSeq) byId.set(row.message.id, row);
      }
      replies.set(id, [...byId.values()].sort((a, b) => (a.message.seq || Infinity) - (b.message.seq || Infinity)));
    }
    if (!replies.size) return { postReplies: replies, unreadReply, timeline: rows };
    const shown = new Set<string>();
    const timeline: (StreamRow | { type: 'missingPost'; key: string; postId: string })[] = [];
    let date: Extract<StreamRow, { type: 'date' }> | undefined;
    let unread: Extract<StreamRow, { type: 'unread' }> | undefined;
    let followedReply = false;
    for (const row of rows) {
      if (row.type === 'date') { date = row; continue; }
      if (row.type === 'unread') { if (!unreadReply) unread = row; continue; }
      const id = row.message.postId;
      if (id && (roots.has(id) || shown.has(id))) {
        followedReply = true;
        continue;
      }
      if (date) timeline.push({ ...date, key: date.key + ':' + row.key });
      if (unread) timeline.push(unread);
      if (id) {
        const root = threadPages.get(id)?.root;
        timeline.push(root ? { type: 'message', key: 'message:' + root.id, message: root, grouped: false } : { type: 'missingPost', key: id, postId: id });
        shown.add(id);
      } else timeline.push(followedReply && row.grouped ? { ...row, grouped: false } : row);
      date = undefined;
      unread = undefined;
      followedReply = false;
    }
    if (unread) timeline.push(unread);
    return { postReplies: replies, unreadReply, timeline };
  }, [rows, threadPages]);
  const focusedPost = sharedPostId ? byId.get(sharedPostId) : undefined;
  const chatDates = useMemo(() => {
    const dates = new Set<string>();
    if (postsMode) {
      let day: string | undefined;
      for (const row of timeline) {
        if (row.type === 'date') day = row.key;
        else if (day && row.type === 'message' && !row.message.channelPost) dates.add(day);
      }
    }
    return dates;
  }, [postsMode, timeline]);
  const feed = sharedPostId
    ? (focusedPost?.channelPost ? [{ type: 'message' as const, key: focusedPost.id, message: focusedPost, grouped: false }] : [])
    : timeline;
  const runs = useTeamTasks(workspace.api, { teamId: team.id, generation: team.generation }, conversation.id, !friend);
  const membersById = useMemo(() => new Map(snapshot.directory.map(member => [member.uid, member])), [snapshot.directory]);
  const botsById = useMemo(() => new Map(snapshot.bots.map(bot => [bot.sharedBotId, bot])), [snapshot.bots]);
  const visualizationParticipantName = useCallback((id: string) => membersById.get(id)?.displayName ?? id, [membersById]);
  const visualizationTargets = useMemo(() => {
    const conversations = snapshot.conversations;
    const viewer = `user:${uid}`;
    let targets: TeamConversation[] | undefined;
    return () => targets ??= conversations.filter(item => supportsVisualization(item.kind) && item.participants.includes(viewer));
  }, [snapshot.conversations, uid]);
  const { tasksByReply, waitingById, withoutReply } = useMemo(() => {
    const tasksByReply = new Map<string, TeamTaskView[]>();
    const waitingById = new Map<string, TeamTaskView>();
    const withoutReply: TeamTaskView[] = [];
    for (const task of runs.tasks) {
      if (task.replyId) {
        const replies = tasksByReply.get(task.replyId);
        if (replies) replies.push(task);
        else tasksByReply.set(task.replyId, [task]);
      } else withoutReply.push(task);
      if (task.state === 'waiting' && task.wait && !waitingById.has(task.wait.waitId)) waitingById.set(task.wait.waitId, task);
    }
    return { tasksByReply, waitingById, withoutReply: withoutReply.reverse() };
  }, [runs.tasks]);
  const taskNoticeMessages = useMemo(() => new Set(runs.tasks.flatMap(task =>
    visibleTaskMessageIds(task, uid, team.generation))), [runs.tasks, uid, team.generation]);
  const decisionsByWait = useMemo(() => {
    const decisions = new Map<string, TeamMessage>();
    for (const message of messages) {
      if (message.waitId && message.decision !== undefined && message.author.kind === 'user' && !decisions.has(message.waitId)) {
        decisions.set(message.waitId, message);
      }
    }
    return decisions;
  }, [messages]);
  const pendingWaits = useMemo(() => {
    const waits = new Set<string>();
    for (const item of snapshot.pending) {
      const payload = pendingPayload(item);
      if ('waitId' in payload) waits.add(payload.waitId);
    }
    return waits;
  }, [snapshot.pending]);

  const lock = composerLock({ uid, conversation, bots: snapshot.bots, botsLoaded: snapshot.botsLoaded, botsUnverified: snapshot.botsUnverified }, locale);
  const participant = !conversation.participants.length || conversation.participants.includes(`user:${uid}`);
  const scheduleAvailable = canOpenSchedules(conversation, uid);
  const scheduleChannelGeneration = scheduleAvailable && schedules ? channelWriteScope(conversation, uid).channelGeneration : undefined;
  const conversationBot = conversation.kind === 'bot_dm' ?
    conversation.participants.find(id => id.startsWith('shared_bot:'))?.slice(11) : undefined;
  const maintainedBot = conversationBot && snapshot.bots.find(bot => bot.sharedBotId === conversationBot &&
    bot.maintainer.uid === uid && bot.maintainer.generation === team.generation && bot.state === 'published');
  const [profile, setProfile] = useState<Identity>();
  const openProfile = (author: Identity) => {
    if (author.id !== uid && friend?.uid === author.id && friend.onOpenProfile) return friend.onOpenProfile();
    const member = membersById.get(author.id);
    if (member && member.uid !== uid && onOpenMember) return onOpenMember(member);
    setProfile(author);
  };
  const nameOf = (id: string) => membersById.get(id)?.displayName || (id === uid ? t('teams_you') : t('teams_member'));
  const isViewer = (who: { uid: string; generation: number }) => who.uid === uid && who.generation === team.generation;
  const authorOf = (message: TeamMessage): Identity => {
    if (message.author.kind === 'user') return { kind: 'user', id: message.author.uid, name: nameOf(message.author.uid) };
    const author = message.author;
    if (author.kind === 'task') return { kind: 'task', id: author.taskId, name: author.displayName };
    const card = botsById.get(author.sharedBotId);
    return { kind: 'bot', id: card?.sharedBotId ?? author.sharedBotId, name: card?.name || author.displayName || t('teams_bot_tag') };
  };
  const botIdentity = (sharedBotId: string): Identity => ({ kind: 'bot', id: sharedBotId, name: botsById.get(sharedBotId)?.name || t('teams_bot_tag') });
  const isMine = (message: TeamMessage) => message.author.kind === 'user' && message.author.uid === uid;
  /** What a message says in one line: its text, or the names of its files when it is files alone. */
  const said = (message: TeamMessage) => message.text || (message.attachments ?? []).map(file => file.name).join(', ');
  const quoteOf = (message: TeamMessage) => {
    if (!message.replyTo) return undefined;
    const target = byId.get(message.replyTo);
    if (!target) return { author: '', text: t('tw_conv_reply_earlier') };
    return { author: authorOf(target).name, text: target.recalled ? t('tw_composer_recalled') : snippet(said(target), 140) };
  };
  const scope = { teamId: team.id, generation: team.generation };
  // Why the Bot of this Bot DM did not reply, for the person who maintains it: read from the auto-reply log of this Chat, and only once there is a task that did not reply.
  const reasonBot = !friend && conversationBot ? snapshot.bots.find(bot => bot.sharedBotId === conversationBot && maintainsBot(bot, uid, team.generation)) : undefined;
  const reasons = useTriageReasons(workspace.api, scope, reasonBot ? { sharedBotId: reasonBot.sharedBotId, conversationId: conversation.id } : undefined,
    reasonBot ? runs.tasks.filter(task => task.state === 'declined' && task.sharedBotId === reasonBot.sharedBotId).map(task => task.taskId) : [], !snapshot.offline);
  // The replies of the Bots this person maintains that wait for them to be let go (Bot v3, B6): read when the Chat opens, whenever a task of it starts or stops waiting for approval, and
  // whenever the service says a Bot or the Chat changed, since a reply nobody asked for is no task of the Chat's list.
  const heldBots = friend ? [] : heldReplyBots(conversation, snapshot.bots, uid, team.generation);
  const held = useHeldReplies(workspace.api, scope, heldBots.length ? { sharedBotIds: heldBots.map(bot => bot.sharedBotId), conversationId: conversation.id } : undefined,
    { online: !snapshot.offline, watch: runs.tasks.filter(task => task.state === 'awaiting_approval').map(task => task.taskId).join(','), onDecided: runs.refresh });
  const placedHeld = useMemo(() => placeHeld(held.view.rows, new Set(runs.tasks.map(task => task.taskId))), [held.view.rows, runs.tasks]);
  // A missing task can mean a stale page, a cancelled wait, or lost connectivity. None
  // of those events turns a private answer into a sendable channel draft.
  const answerTask = answerDraft && !answerDraft.refused && !runs.error && !snapshot.offline
    ? runs.tasks.find(task => task.state === 'waiting' && task.taskId === answerDraft.taskId
      && task.conversationId === conversation.id && task.sharedBotId === answerDraft.botId
      && task.wait?.waitId === answerDraft.waitId && task.wait.messageId === answerDraft.messageId
      && task.wait.kind === 'human_input' && isViewer(task.wait.recipient) && task.wait.expiresAt > Date.now())
    : undefined;
  // Only a question is answered in words; a proposed change is approved or declined on its own card.
  const answerable = (task: TeamTaskView | undefined) => !lock && !!task?.wait && task.wait.kind === 'human_input' && isViewer(task.wait.recipient);
  /** The service writes an approval request and its reply in English; a viewer in another language reads them in theirs, in the words the phones use. */
  const localized = (message: TeamMessage): TeamMessage => t.locale === 'en' || message.recalled ? message
    : message.approval && message.author.kind === 'shared_bot' ? { ...message, text: t('teams_approval_request_fmt', message.approval.title) }
    : message.decision && message.waitId ? { ...message, text: t(message.decision === 'approve' ? 'teams_approval_reply_approved' : 'teams_approval_reply_declined') } : message;
  /** Where a Bot's request to change its list stands for this viewer. The reply to it carries the decision. */
  const approvalOf = (message: TeamMessage, waiting: TeamTaskView | undefined): { state: 'decide' | 'waiting' | 'approved' | 'declined' | 'closed'; decider: string } => {
    if (waiting?.wait) return { state: !lock && isViewer(waiting.wait.recipient) ? 'decide' : 'waiting', decider: nameOf(waiting.wait.recipient.uid) };
    const reply = message.waitId ? decisionsByWait.get(message.waitId) : undefined;
    return reply ? { state: reply.decision === 'approve' ? 'approved' : 'declined', decider: authorOf(reply).name } : { state: 'closed', decider: '' };
  };
  const unseen = pinned ? 0 : messages.reduce((count, message) => count + Number(message.seq > seen && !isMine(message)), 0);
  // A task gets a reply message only once it is delivered. Until then (queued, running, failed, expired, …)
  // it has no message to sit under, so it is shown as its own Bot row placed by time among the messages.
  const unanswered = useMemo(() => placeTasks(visible, withoutReply, start > 0), [visible, withoutReply, start]);
  const heldCard = (row: HeldRow) => <HeldReplyCard row={row} now={held.view.now} locale={locale} renderMarkdown={renderMarkdown}
    onApprove={text => held.approve(row.reply.taskId, text)} onReject={() => held.reject(row.reply.taskId)} onDismiss={() => held.dismiss(row.reply.taskId)} />;
  // The maintainer reads the reply their Bot made where everyone else is told it waits for approval; the others see that line.
  const botRun = (task: TeamTaskView, reply?: { text?: string }) => {
    const row = task.state === 'awaiting_approval' ? placedHeld.byTask.get(task.taskId) : undefined;
    return row ? heldCard(row) : <BotRun task={task} api={workspace.api} scope={scope} locale={locale} renderMarkdown={renderMarkdown} snapshot={snapshot} tasks={runs.tasks} reason={reasons.get(task.taskId)} inReply={!!reply} replyText={reply?.text}
      onReply={answerable(task) ? startAnswer : undefined} onChanged={runs.refresh} />;
  };
  const taskRow = (task: TeamTaskView) => <TaskRow key={`task:${task.taskId}`} task={task} author={botIdentity(task.sharedBotId)} locale={locale} renderAvatar={renderAvatar}>
    <div className="tw-embed">{botRun(task)}</div>
  </TaskRow>;
  let afterTask = unanswered.head.length > 0;
  const pendingLabel = (intent: VisiblePendingMessage) => {
    if (intent.error) return messageErrorText(intent.error, locale) || t('tw_sidebar_not_sent');
    if (intent.acknowledged) return t('teams_message_sent');
    return intent.attempted || !snapshot.offline ? t('teams_message_confirming') : t('teams_message_pending');
  };
  const pendingActions = (intent: VisiblePendingMessage) => {
    const { changeId, text } = pendingPayload(intent);
    return <>
      {(intent.error === 'MENTION_TARGET_REQUIRED' || intent.error === 'STALE_CHANNEL_MEMBERSHIP') && text
        ? <button type="button" onClick={() => void workspace.attempt(() => navigator.clipboard.writeText(text))}>{t('chat_message_copy')}</button> : null}
      {canRetryBotHostError(intent.error) ? <button type="button" onClick={() => void workspace.attempt(() => model.retryHostUnavailable(changeId))}>{t('common_retry')}</button> : null}
      {!intent.attempted || intent.error ? <button type="button" disabled={(intent.leaseUntil ?? 0) > Date.now()} onClick={() => void workspace.attempt(() => model.discard(changeId))}>{t('teams_message_discard')}</button> : null}
    </>;
  };
  const loadingMessages = !messages.length && conversation.lastSeq > 0;

  // ── Scrolling: open at the first unread message (else the newest), follow the newest while at the bottom ──
  const seek = useRef<number>();
  const pendingSeek = useRef<AbortController>();
  useEffect(() => () => {
    pendingSeek.current?.abort();
    seek.current = undefined;
  }, [model]);
  const [navigation, setNavigation] = useState<'unread' | 'earlier' | 'latest'>('unread');
  const [seekError, setSeekError] = useState<number>();
  const firstSeq = messages[0]?.seq;
  const through = conversation.lastReadSeq;
  const personalReady = conversation.personalConfirmed !== false &&
    (conversation.manualUnreadRevision !== undefined || !!conversation.personalMissing);
  const readReady = personalReady || (!channel && !(botChat && workspace.api.readVisible));
  const hasLater = tail !== undefined && tail.seq < conversation.lastSeq;
  const needsPage = botChat && !snapshot.offline && !!workspace.api.historyPage && unread > 0 &&
    through < conversation.lastSeq && firstSeq !== undefined && tail !== undefined &&
    (navigation === 'unread' ? firstSeq > through + 1 || tail.seq <= through :
      navigation === 'earlier' && tail.seq === through && !loadingEarlier);
  const seekUnread = useCallback(() => {
    pendingSeek.current?.abort();
    const controller = pendingSeek.current = new AbortController();
    seek.current = through;
    setSeekError(undefined);
    void model.openBotUnread(conversation.id, through, controller.signal).catch(() => {
      if (!controller.signal.aborted && seek.current === through) setSeekError(through);
    });
  }, [through, model, conversation.id]);
  useEffect(() => {
    if (!needsPage || !readReady) {
      pendingSeek.current?.abort();
      seek.current = undefined;
    } else if (seek.current !== through && !requestingEarlier.current) {
      seekUnread();
    }
  }, [needsPage, readReady, through, seekUnread]);
  const toBottom = () => { const node = scroller.current; if (node && !sharedPostId) node.scrollTop = node.scrollHeight; };
  const measure = () => {
    const node = scroller.current;
    if (!node) return;
    const near = node.scrollHeight - node.scrollTop - node.clientHeight < 48;
    if (pinnedRef.current !== near) {
      pinnedRef.current = near;
      setPinned(near);
    }
  };
  useIsoLayoutEffect(() => {
    const node = scroller.current;
    if (seek.current !== undefined && firstSeq !== undefined && firstSeq <= seek.current + 1 &&
        tail && tail.seq > seek.current) {
      placed.current = false;
      seek.current = undefined;
    }
    if (!node || placed.current || !rows.length || (botChat && !readReady)) return;
    placed.current = true;
    const divider = node.querySelector<HTMLElement>('[data-unread-divider]');
    if (divider) {
      if (botChat || typeof CSS === 'undefined' || !CSS.supports('scroll-initial-target', 'nearest'))
        node.scrollTop = Math.max(0, node.scrollTop + divider.getBoundingClientRect().top - node.getBoundingClientRect().top - 56);
    } else toBottom();
    measure();
  // Place the first rows and each requested unread page without following unrelated updates.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows.length, firstSeq, tail?.seq, botChat, readReady]);
  const jumpToLatest = () => {
    setNavigation('latest');
    seek.current = undefined;
    pendingSeek.current?.abort();
    scroller.current?.focus({ preventScroll: true });
    pinnedRef.current = true;
    setPinned(true);
    if (hasLater) model.select(conversation.id);
    toBottom();
  };
  // An explicit read to the end can finish while the pane still displays an older page.
  useEffect(() => {
    if (botChat && navigation === 'unread' && hasLater && !snapshot.offline &&
        (conversation.confirmedReadSeq ?? 0) >= conversation.lastSeq) {
      setNavigation('latest');
      model.select(conversation.id);
    }
  }, [botChat, navigation, hasLater, snapshot.offline, conversation.confirmedReadSeq, conversation.lastSeq, model, conversation.id]);
  useIsoLayoutEffect(() => {
    const grew = snapshot.pending.length > pendingCount.current;
    pendingCount.current = snapshot.pending.length;
    if (placed.current && (pinnedRef.current || grew || (!botChat && tail && isMine(tail) && tail.seq > seen))) toBottom();
  // A new newest message or a new pending one.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tail?.id, snapshot.pending.length]);
  useIsoLayoutEffect(() => {
    const node = scroller.current, saved = anchor.current;
    if (!node || !saved || visible[0]?.id !== saved.targetId) return;
    anchor.current = undefined;
    if (node.contains(saved.row)) {
      node.scrollTop += saved.row.getBoundingClientRect().top - node.getBoundingClientRect().top - saved.offset;
      measure();
    }
  }, [visible]);
  useEffect(() => { if (pinned) setSeen(tail?.seq ?? 0); }, [pinned, tail?.seq]);
  const readFrontier=useRef<VisibleReadFrontier>();
  const recheckRead = useRef<() => void>();
  const readCovered = covered || !!recall || !!takeBack || autoReplyOpen || botScopeOpen || triageOpen;
  const foreground = useRef(!readCovered);
  const [readError,setReadError]=useState(false);
  useIsoLayoutEffect(() => {
    foreground.current = !readCovered;
    recheckRead.current?.();
  }, [readCovered]);
  // A read acknowledges the pending action and failure revisions shown when it is sent, not those of when the Chat was opened.
  const shownRevisions = useRef({ pending: conversation.pendingActionRevision, failure: conversation.failureRevision });
  useIsoLayoutEffect(() => {
    shownRevisions.current = { pending: conversation.pendingActionRevision, failure: conversation.failureRevision };
  }, [conversation.pendingActionRevision, conversation.failureRevision]);
  // Personal read fences can arrive after the directory. Capture the first confirmed personal
  // revision of this admission, without consuming later manual flags from another device.
  const initialReadRevision = useRef<number>();
  const delivery = useMemo(() => botReadDelivery(setReadError), [model, conversation.id]);
  useEffect(()=>{
    const node=scroller.current;
    if(!readReady || !node || typeof IntersectionObserver==='undefined')return;
    initialReadRevision.current ??= conversation.manualUnreadRevision ?? 0;
    const frontier=durableReadFrontier(uid,'team:'+team.id+':'+conversation.id,team.generation,conversation.lastReadSeq,initialReadRevision.current,
      (through, revision) => {
        const shown = shownRevisions.current;
        const send = () => model.visibleRead(conversation.id, through, revision, shown.pending, shown.failure);
        if (botChat) delivery.submit(through, send);
        else void send().then(() => setReadError(false)).catch(() => setReadError(true));
      }, () => setReadError(true));
    readFrontier.current=frontier;
    const stop = observeTranscript(node,frontier, {
      isForeground: () => foreground.current,
      ...(notifications ? {
        isNotificationCandidate: (row: HTMLElement) => row.dataset.notificationCandidate === 'true',
        onViewedMessages: (ids: string[]) =>
          notifications.observe('team:' + team.id + ':' + conversation.id, team.generation, ids),
      } : {}),
      onRecheck: recheck => { recheckRead.current = recheck; return () => { recheckRead.current = undefined; }; },
    });
    return () => { stop(); delivery.cancel(); readFrontier.current = undefined; };
  }, [model, conversation.id, notifications, readReady, botChat, delivery]);
  useEffect(() => {
    if (botChat) readFrontier.current?.setSkippable(botReadGaps(messages, uid));
  }, [botChat, messages, uid, notifications, readReady, delivery]);
  useEffect(() => {
    delivery.acknowledge(conversation.confirmedReadSeq ?? 0);
    readFrontier.current?.advance(through);
  }, [through, conversation.confirmedReadSeq, delivery]);
  useEffect(() => {
    const node = content.current, box = scroller.current;
    if (!node || !box || typeof ResizeObserver === 'undefined') return;
    // Cards, images, and the composer can change how much of the latest message is visible.
    const observer = new ResizeObserver(() => { if (pinnedRef.current && !sharedPostId) box.scrollTop = box.scrollHeight; });
    observer.observe(node);
    observer.observe(box);
    return () => observer.disconnect();
  }, []);
  const showEarlier = async () => {
    if (requestingEarlier.current) return;
    setNavigation('earlier');
    seek.current = undefined;
    pendingSeek.current?.abort();
    const preservePosition = (targetId: string) => {
      const node = scroller.current;
      if (!node || !content.current) return;
      const top = node.getBoundingClientRect().top;
      for (const row of content.current.querySelectorAll<HTMLElement>('[data-message-id]')) {
        const bounds = row.getBoundingClientRect();
        if (bounds.bottom <= top) continue;
        anchor.current = { targetId, row, offset: bounds.top - top };
        break;
      }
    };
    if (start > 0) {
      const id = messages[Math.max(0, start - WINDOW_SIZE)].id;
      preservePosition(id);
      setStartId(id);
      return;
    }
    requestingEarlier.current = true;
    setLoadingEarlier(true);
    try {
      await workspace.attempt(async () => {
        const id = await model.older(preservePosition);
        if (id) setStartId(id);
      });
    } finally {
      requestingEarlier.current = false;
      setLoadingEarlier(false);
    }
  };

  const answer = (message: TeamMessage) => { setReply(message); setEditing(undefined); saveAnswer(); setFocusToken(token => token + 1); };
  const edit = (message: TeamMessage) => { setEditing(message); setReply(undefined); saveAnswer(); setFocusToken(token => token + 1); };
  function startAnswer(task: TeamTaskView): void {
    if (!task.wait || task.wait.kind !== 'human_input' || !isViewer(task.wait.recipient)) return;
    if (answerDraft?.waitId !== task.wait.waitId) saveAnswer({
      waitId: task.wait.waitId, taskId: task.taskId, messageId: task.wait.messageId, botId: task.sharedBotId, text: '', formats: [],
    });
    setReply(undefined); setEditing(undefined); setFocusToken(token => token + 1);
  }
  const confirmRecall = async () => {
    const target = recall;
    if (!target) return;
    if (await workspace.run(() => model.queue('recall', '', target.id))) setRecall(undefined);
  };
  // Taking a file back is a change to the message, like an edit: one change id, kept for a repeat.
  const confirmTakeBack = async () => {
    const target = takeBack;
    if (!target) return;
    if (await workspace.run(() => workspace.api.messages(executionCommand(scope, 'revokeAttachment', {
      ...channelWriteScope(target.conversation, snapshot.uid), attachmentId: target.file.attachmentId, changeId: target.changeId,
    }, target.commandId)))) setTakeBack(undefined);
  };
  const subtitle = conversationSubtitle(conversation, snapshot, locale);
  const hasChannelSettings = channel && !friend;
  const auto = friend || hasChannelSettings ? { bots: [], on: [] } : autoReplyBots(conversation, snapshot);
  const limitable = friend || hasChannelSettings ? [] : scopedBots(conversation, snapshot);
  const logBots = friend ? [] : triageBots(conversation, snapshot.bots, uid, team.generation).filter(bot => !triageDenied.includes(bot.sharedBotId));
  // Channel actions live in the details panel. A friend's Bot DM has no link of its own.
  const link = botChat && !onBack ? conversationShareLink(team.id, conversation) : null;

  const dataTitle = channel && snapshot.team?.name ? snapshot.team.name + ' · ' + label : label;
  const conversationData = teamsFeatures.cloudDatasets && participant && !snapshot.offline && !!workspace.api.datasets;
  const canProposeData = botChat || (channel && conversation.participants.some(id => id.startsWith('shared_bot:')));
  const canAddData = teamsFeatures.datasetManagement && !channel && conversationData && !lock;
  const canAddVisualization = conversationData && !lock;
  const openIdentity = botChat ? undefined : friend?.onOpenProfile ?? (!friend ? onToggleDetails : undefined);
  const detailsLabel = t(channel ? onOpenConversationSettings ? 'tw_channel_details' : 'tw_channel_details_settings' : 'teams_conversation_details');
  const jumpLabel = unseen > 0 ? t('teams_new_messages_pill_fmt', unseen) : t('tw_conv_latest');
  const markRead = (unread > 0 || conversation.manualUnread) && !friend ? <button type="button" className="tw-head-action" aria-label={t('tw_mark_as_read')} title={t('tw_mark_as_read')}
      disabled={snapshot.messageBusy || snapshot.offline} onClick={() => void workspace.markRead()}><Icon name="check" /><span>{t('tw_mark_as_read')}</span></button> : null;
  const tools = <>
    {!botChat && markRead}
    {link ? <ShareLinkButton showLabel={botChat} link={link} title={label} locale={locale} note={conversation.kind === 'bot_dm' ? t('teams_share_bot_note') : undefined} /> : null}
    {friend?.actions}
    {(botChat || friend) && conversationData && <DataPermissions participantName={visualizationParticipantName} scope={{ ...scope, conversationId: conversation.id }}
      title={dataTitle} api={workspace.api} locale={locale} />}
    {teamsFeatures.datasetManagement && participant && !snapshot.offline && maintainedBot && <BotDatasetTaskSettings
      key={conversation.id + ':' + maintainedBot.revision} api={workspace.api} locale={locale} name={maintainedBot.name}
      scope={{ team: team.id, conversation: conversation.id, bot: maintainedBot.sharedBotId }} />}
    {auto.bots.length ? <button type="button" className="tw-icon-btn" aria-pressed={auto.on.length > 0} aria-label={t('teams_auto_reply_title')} title={t('teams_auto_reply_title')} onClick={() => setAutoReplyOpen(true)}><Icon name="bot" />{botChat ? t('teams_auto_reply_title') : null}</button> : null}
    {limitable.length ? <button type="button" className="tw-icon-btn" aria-label={t('teams_bot_scope_title')} title={t('teams_bot_scope_title')} onClick={() => setBotScopeOpen(true)}><Icon name="sliders" />{botChat ? t('teams_bot_scope_title') : null}</button> : null}
    {logBots.length ? <button type="button" className="tw-icon-btn" aria-label={t('teams_triage_title')} title={t('teams_triage_title')} onClick={() => setTriageOpen(true)}><Icon name="clock" />{botChat ? t('teams_triage_title') : null}</button> : null}
    {onOpenConversationSettings && botChat && !friend ? <button type="button" className="tw-icon-btn" aria-haspopup="dialog"
      aria-label={t('tw_conversation_settings')} title={t('tw_conversation_settings')} onClick={event => onOpenConversationSettings(event.currentTarget)}><Icon name="gear" />{botChat ? t('tw_conversation_settings') : null}</button> : null}
  </>;
  const card = conversationBot ? botsById.get(conversationBot) : undefined;
  const panelTools = <div className="tw-bot-chat-tools" role="group" aria-label={t('tw_sidebar_conversation_actions')}>
    {scheduleAvailable && <button type="button" aria-haspopup="dialog" onClick={() => setSchedules({})}><Icon name="clock" />{t('teams_chat_schedules')}</button>}
    {tools}
  </div>;
  const botDetails = botChat ? <div className="tw-bot-chat-panel">
    {card ? <BotChatInfo bot={card} bots={snapshot.bots} conversation={conversation} locale={locale}
      busy={snapshot.messageBusy || !!editing || !!answerDraft}
      onExample={participant && !lock ? example => {
        workspace.fillExample(conversation.id, example);
        if (!onToggleDetails) setLocalDetails(false);
        else botPanel?.dismissOverlay?.();
        setFocusToken(token => token + 1);
      } : undefined}>{panelTools}</BotChatInfo> : panelTools}
  </div> : null;
  const renderComposer = (onAddVisualization?: () => void, checkVisualization?: () => void) => {
    if (sharedPostId && !reply && !editing && !answerDraft) {
      return onAddVisualization ? <div className="tw-composer">
        <button type="button" className="tw-link" aria-haspopup="dialog" onClick={onAddVisualization}>{t('teams_visualization_add')}</button>
      </div> : null;
    }
    return <Composer callTasks={runs.tasks} key={answerDraft ? 'answer:' + answerDraft.waitId : 'ordinary'} workspace={workspace} snapshot={snapshot} conversation={conversation} label={label} locale={locale} renderAvatar={renderAvatar}
      onAddData={canAddData ? () => setDatasetPickerOpen(true) : undefined} onAddVisualization={onAddVisualization} onOpenActions={checkVisualization}
      editing={editing} reply={reply ? { message: reply, author: authorOf(reply).name } : undefined} focusToken={focusToken}
      answering={answerDraft ? { ...answerDraft, author: botIdentity(answerDraft.botId).name, question: byId.get(answerDraft.messageId),
        ready: !!answerTask && !pendingWaits.has(answerDraft.waitId), expiresAt: answerTask?.wait?.expiresAt,
        checking: !answerDraft.refused && (!('key' in runs) || !!runs.error || snapshot.offline), storageFailed: answerStorageFailed,
        update: (text, formats) => saveAnswer({ ...answerDraft, text, formats }),
        refuse: () => {
          const current = currentAnswer.current;
          if (current?.waitId === answerDraft.waitId) saveAnswer({ ...current, refused: true });
        } } : undefined}
      onClearAnswering={() => { if (currentAnswer.current === answerDraft) saveAnswer(); }} onAnswered={runs.refresh}
      onClearEditing={() => setEditing(undefined)} onClearReply={() => setReply(undefined)} onEditLast={() => {
        if (!participant) return;
        for (let i = messages.length - 1; i >= 0; i--) {
          const message = messages[i];
          if (canEditMessage(message, uid) && !outgoing.has(message.id)) { edit(message); break; }
        }
      }} />;
  };
  return <>
    <section className="tw-scope tw-conv" data-conversation-kind={conversation.kind} aria-label={label}>
    <ChatTopbarHeader><header className="tw-conv-head">
      {onBack ? <button type="button" className="tw-icon-btn" aria-label={t('remote_back')} title={t('remote_back')} onClick={onBack}>{botChat ? t('remote_back') : <Icon name="chevronLeft" />}</button> : null}
      <div className="tw-conv-identity">
        {botChat ? null : friend ? <Avatar identity={{ kind: 'user', id: friend.uid, name: friend.name }} size={hasTopbar ? 32 : 40} render={renderAvatar} />
          : <ConversationLead conversation={conversation} label={label} snapshot={snapshot} locale={locale} size={hasTopbar ? 32 : 40} render={renderAvatar} />}
        <div className="tw-conv-title">
          <div className="tw-conv-title-line">
            <h2 id={titleId}>{label}</h2>
            {openIdentity ? <Icon name="chevronDown" size={12} /> : null}
          </div>
          {friend ? friend.handle ? <p>@{friend.handle}</p> : null : subtitle ? <p>{subtitle}</p> : null}
        </div>
        {openIdentity ? <button type="button" className="tw-conv-identity-button" title={label}
          aria-describedby={titleId}
          aria-label={friend ? t('friends_menu_view_profile') : detailsLabel}
          aria-expanded={friend ? undefined : !!detailsOpen} aria-controls={friend || !detailsOpen ? undefined : panelId}
          aria-haspopup={friend ? 'dialog' : undefined}
          onClick={event => openIdentity(event.currentTarget)} /> : null}
      </div>
      <div className="tw-head-actions">
        {workspace.api.teamVoice && (channel || conversation.kind==='group') && participant &&
          !friend && !sharedPostId && !lock && canChannelSend(conversation,uid) &&
          (!channel || !!conversation.channelMemberGenerations?.['user:'+uid]) &&
          <TeamCallButton key={JSON.stringify([uid,team.id,team.generation,conversation.id,conversation.channelMemberGenerations?.['user:'+uid]])}
            api={workspace.api} locale={locale} title={label} scope={{teamId:team.id,generation:team.generation,
              conversationId:conversation.id,...channelWriteScope(conversation,uid)}}/>}
        {hasTopbar && friend ? <TopbarConnection snapshot={snapshot} workspace={workspace} locale={locale} friend /> : null}
        {botChat ? markRead : tools}
        {onToggleDetails && !friend ? <button type="button" id={panelId ? panelId + '-opener' : undefined} className="tw-icon-btn"
          data-conversation-details={onOpenConversationSettings ? '' : undefined}
          aria-expanded={!!detailsOpen} aria-controls={detailsOpen ? panelId : undefined}
          aria-label={detailsLabel} title={detailsLabel} onClick={event => onToggleDetails(event.currentTarget)}><Icon name="panel" /></button> : null}
        {botChat && !onToggleDetails ? <button type="button" className="tw-icon-btn" aria-haspopup="dialog" aria-label={detailsLabel}
          onClick={() => setLocalDetails(true)}><Icon name="panel" /></button> : null}
        {!botChat && scheduleAvailable ? <ChatScheduleMenu locale={locale} label={label} onOpen={() => setSchedules({})} /> : null}
      </div>
    </header></ChatTopbarHeader>
    {botChat && onToggleDetails && botPanel && detailsOpen ? createPortal(botDetails, botPanel.target) : null}
    {botChat && !onToggleDetails && localDetails ? <Dialog title={label} closeLabel={t('common_close')} onClose={() => setLocalDetails(false)}>{botDetails}</Dialog> : null}
    {needsPage && seekError === through && <p role="alert">
      {messageErrorText('MESSAGE_GAP', locale)} <button type="button" onClick={seekUnread}>{t('common_retry')}</button>
    </p>}
    {readError?<p role="status">{locale.startsWith('zh')?'已读状态暂时无法同步':'Read status could not sync'}</p>:null}
    {friend && !hasTopbar && (snapshot.messagingError
      ? <div className="tw-banner" role="alert" data-kind="error"><span>{messageErrorText(snapshot.messagingError, locale)}</span><button type="button" className="tw-link" onClick={() => workspace.reconnect()}>{t('teams_reconnect')}</button></div>
      : snapshot.messagingConnecting
        ? <div className="tw-banner" role="status" data-kind="connecting">{t('tw_conv_connecting')}</div>
      : snapshot.offline
        ? <div className="tw-banner" role="status" data-kind="offline"><span>{t('teams_messages_offline')}</span><button type="button" className="tw-link" onClick={() => workspace.reconnect()}>{t('teams_reconnect')}</button></div>
        : null)}
    {snapshot.actionError && snapshot.actionError !== snapshot.messagingError ? <p className="tw-banner" role="alert" data-kind="error">{messageErrorText(snapshot.actionError, locale)}</p> : null}
    <CreationBanner workspace={workspace} snapshot={snapshot} locale={locale} />
    {runs.error ? <p role="alert" className="tw-banner">{t('tw_team_tasks_failed')}</p> : null}


    <div className="tw-stream-wrap tw-chat-thread" data-posts-mode={postsMode || Boolean(sharedPostId) || undefined}>
      <div ref={scroller} className="tw-stream" role="log" aria-label={t('tw_messages')} tabIndex={0} onScroll={measure}>
        {sharedPostId && <div className="tw-post-context">
          <button type="button" className="tw-link" onClick={onExitPost}><Icon name="chevronLeft" />{t('tw_channel_back')}</button>
          {!focusedPost?.channelPost && (threadErrors.has(sharedPostId) ? <p role="alert">{t('tw_channel_load_post_failed')} <button type="button" disabled={snapshot.offline} onClick={() => void loadPost(sharedPostId)}>{t('common_retry')}</button></p>
            : <p role="status">{t(snapshot.offline ? 'teams_offline_title' : 'teams_loading_messages')}</p>)}
        </div>}
        {!sharedPostId && (start > 0 || (messages[0]?.seq ?? 0) > 1 && workspace.api.historyPage) ? <div className="tw-earlier">
          <button type="button" aria-disabled={loadingEarlier} onClick={() => void showEarlier()}>
            <span role="status">{t(loadingEarlier ? 'teams_loading_messages' : 'teams_messages_earlier')}</span>
          </button>
        </div> : null}
        {!sharedPostId && !messages.length && !snapshot.pending.length && !runs.tasks.length ? loadingMessages
          ? <p className="tw-empty-line" role="status">{t('teams_loading_messages')}</p>
          : <div className="tw-empty" role="status"><h3>{t('teams_preview_none')}</h3><p>{t('teams_empty_thread_hint')}</p></div> : null}
        <ol ref={content} className="tw-messages">
          {!sharedPostId && unanswered.head.map(taskRow)}
          {feed.map(function renderRow(row): ReactNode {
            if (row.type === 'missingPost') return <li key={row.key} className="tw-post-context">
              {unreadReply?.postId === row.postId ? <div className="tw-unread" data-unread-divider="">{t('teams_new_messages_divider')}</div> : null}
              <button type="button" className="tw-link" disabled={threadLoading.has(row.postId) || snapshot.offline} onClick={() => void loadPost(row.postId)}>
                {threadLoading.has(row.postId) ? t('teams_loading_messages') : t('tw_channel_open_post')}
              </button>
              {threadErrors.has(row.postId) ? <p role="alert">{t('tw_channel_load_post_failed')}</p> : null}
            </li>;
            if (row.type === 'date') return !postsMode || chatDates.has(row.key) ? <li key={row.key} className="tw-date"><span>{row.label}</span></li> : null;
            if (row.type === 'unread') return <li key={row.key} className="tw-unread" data-unread-divider=""><span>{t('teams_new_messages_divider')}</span></li>;
            const message = row.message, author = authorOf(message), mine = isMine(message);
            const pending = outgoing.get(message.id);
            const delivery: PendingDelivery | undefined = pending ? {
              label: pendingLabel(pending.intent), state: pending.intent.error ? 'failed' : pending.intent.acknowledged ? 'sent' : 'pending',
              fileCount: pending.fileCount,
              actions: !pending.intent.attempted || pending.intent.error ? pendingActions(pending.intent) : undefined,
            } : undefined;
            const tasks = tasksByReply.get(message.id);
            const voiceBot = message.voiceReply && message.author.kind === 'shared_bot' ? message.author.sharedBotId : undefined;
            const managesVoice = !!voiceBot && snapshot.bots.some(bot => bot.sharedBotId === voiceBot
              && bot.maintainer.uid === uid && bot.maintainer.generation === team.generation);
            const retriesVoice = managesVoice || tasks?.some(task => task.taskId === message.taskId
              && task.requester.uid === uid && task.requester.generation === team.generation);
            const replyText = message.author.kind === 'shared_bot' && !message.recalled && message.text ? message.text : undefined;
            // A Bot's question; while its task still waits for this viewer, Reply on it answers instead of quoting.
            const question = message.author.kind === 'shared_bot' && message.waitId !== undefined;
            const approval = question && !message.recalled ? message.approval : undefined;
            const waiting = question ? waitingById.get(message.waitId!) : undefined;
            const answering = answerable(waiting) ? waiting : undefined;
            const thread = postReplies.get(message.id), page = threadPages.get(message.id);
            const canReply = !pending && !lock && !message.recalled && (!question || !message.artifactId || !!answering) && canChannelSend(conversation, uid, message);
            const placed = unanswered.after.get(message.id), grouped = row.grouped && !afterTask && !question && !message.channelPost && !message.postId;
            if (!message.postId) afterTask = !!placed;
            const discussion = message.channelPost && !pending ? <PostActions api={workspace.api} scope={scope} conversationId={conversation.id} post={message} locale={tag}
                online={!snapshot.offline && !covered} participant={participant} knownReplies={thread?.filter(row => !row.message.recalled).length ?? 0}
                threadComplete={!!page && !page.rootOnly && page.next === null}
                unreadReplies={thread?.some(({ message: reply }) => reply.seq > conversation.lastReadSeq && !reply.recalled && !isMine(reply)) ?? false}
                unreadAnchor={unreadReply?.postId === message.id}
                openForReply={sharedPostId === message.id || reply?.id === message.id || reply?.postId === message.id || openThreads.current.has(message.id)}
                needsThread={(!page || !!page.rootOnly) && !threadLoading.has(message.id) && !threadErrors.has(message.id)}
                loadThread={() => void loadPost(message.id)} onThreadOpen={recordThreadOpen}
                onReply={canReply ? () => answering ? startAnswer(answering) : answer(message) : undefined}>{() => <>
                  {page?.next || threadErrors.has(message.id) ? <button type="button" className="tw-link" disabled={threadLoading.has(message.id) || snapshot.offline}
                    onClick={() => void loadPost(message.id, Boolean(page?.next))}>{threadErrors.has(message.id) ? t('common_retry') : t('teams_messages_earlier')}</button> : null}
                  {threadLoading.has(message.id) ? <p role="status">{t('teams_loading_messages')}</p> : null}
                  {thread?.length ? <ol className="tw-messages">{thread.map(reply => <Fragment key={reply.key}>
                    {reply.message.id === unreadReply?.id ? <li className="tw-unread" data-unread-divider=""><span>{t('teams_new_messages_divider')}</span></li> : null}
                    {renderRow(reply)}
                  </Fragment>)}</ol> : page && !threadLoading.has(message.id)
                    ? <p>{t('tw_channel_replies_empty')}</p> : null}
                </>}</PostActions> : null;
            return <Fragment key={row.key}><MessageItem onProfile={openProfile} discussion={discussion} taskNotice={taskNoticeMessages.has(message.id)} message={localized(message)} grouped={grouped} author={author} mine={mine} owner={message.author.kind === 'shared_bot' ? nameOf(botsById.get(message.author.sharedBotId)?.maintainer.uid ?? '') : ''}
              quote={message.postId && message.replyTo === message.postId ? undefined : quoteOf(message)} locale={tag} now={minute * 60000} renderAvatar={renderAvatar} renderMarkdown={renderMarkdown} question={question && !approval} approval={!!approval} pending={delivery}
              read={showReceipt && message === tail && peerRead !== null && peerRead >= message.seq}
              onReply={!canReply || message.channelPost ? undefined : answering ? () => startAnswer(answering) : answer} onEdit={!pending && participant && canEditMessage(message, uid) ? edit : undefined} onRecall={!pending && mine && participant && !message.decision ? setRecall : undefined}>
              {scheduleAvailable && message.chatScheduleId && !message.recalled && message.author.kind === 'shared_bot' ?
                <div className="tw-embed"><ChatScheduleReceipt locale={locale} onOpen={() => setSchedules({ id: message.chatScheduleId })} /></div> : null}
              {message.readFiles?.length && !message.recalled ? <p className="tw-msg-sources" title={message.readFiles.map(file => file.name).join('\n')}>
                <Icon name="clip" size={12} /> {t('tw_conv_read_files_fmt', message.readFiles.map(file => file.name).join(t('tw_list_separator')))}</p> : null}
              {message.resourceRef && message.resourceRef.kind !== 'pageVersion' && message.resourceRef.kind !== 'provider' && message.resourceGrant && !message.recalled
                ? <SharedDatasetCard api={workspace.api} reference={message.resourceRef} via={message.resourceGrant} locale={locale} /> : null}
              {message.resourceRef?.kind === 'pageVersion' && !message.recalled &&
                <DatasetPageCard api={workspace.api} reference={message.resourceRef} locale={locale} />}
              {!message.recalled && message.visualization && <VisualizationMessage key={message.visualization.reference.version} api={workspace.api}
                scope={{ ...scope, conversationId: conversation.id }} visualization={message.visualization} conversationTitle={dataTitle}
                online={!snapshot.offline} locale={locale}
                forwardTargets={participant && !lock ? visualizationTargets() : undefined}
                participantName={visualizationParticipantName} />}
              {teamsFeatures.datasetManagement && (mine || (message.author.kind === 'task' && message.resourceRef?.kind === 'reportRelease')) &&
                participant && !lock && !snapshot.offline && conversation.kind !== 'bot_dm' &&
                message.resourceRef && message.resourceRef.kind !== 'pageVersion' && message.resourceRef.kind !== 'provider' &&
                message.resourceGrant && !message.recalled &&
                <DatasetPagePublisher api={workspace.api} destination={{ team: team.id, conversation: conversation.id }}
                  generation={team.generation} dataset={message.resourceRef.dataset} via={message.resourceGrant} locale={locale} />}
              {message.voiceReply && message.taskId && !message.recalled && <BotVoiceNotice
                key={message.changeId} voice={message.voiceReply} locale={locale}
                retry={retriesVoice && !snapshot.offline ? () => workspace.run(() => workspace.api.messages(executionCommand(scope,
                  'retryReplyVoice', { taskId: message.taskId!, changeId: message.changeId }))) : undefined} />}
              {message.attachments?.length && !message.recalled ? <MessageFiles voiceReply={message.voiceReply?.state === 'ready'} api={workspace.api} scope={scope} files={message.attachments}
                locale={locale} layout={message.channelPost ? 'gallery' : undefined} onRevoke={(mine && participant || managesVoice && message.voiceReply?.state === 'ready') ? file => setTakeBack({
                  file, conversation, changeId: crypto.randomUUID(), commandId: crypto.randomUUID(),
                }) : undefined} /> : null}
              {approval ? <div className="tw-embed"><ApprovalCard api={workspace.api} scope={scope} conversationId={conversation.id} message={message} approval={approval} locale={locale} onChanged={runs.refresh}
                channelScope={() => channelWriteScope(conversation, snapshot.uid)} {...approvalOf(message, waiting)} /></div> : null}
              {answering && !pendingWaits.has(message.waitId!)
                ? <div className="tw-embed"><div className="teams-row-actions"><button type="button" aria-label={t('tw_run_reply')} onClick={() => startAnswer(answering)}>{t('teams_message_reply')}</button></div></div> : null}
              {message.artifactId && !tasks?.some(task => task.artifactId === message.artifactId) ? <ArtifactButton key={message.artifactId} api={workspace.api} scope={scope} artifactId={message.artifactId} locale={locale} renderMarkdown={renderMarkdown} people={snapshot} replyText={replyText} /> : null}
              {tasks?.map(task => <div className="tw-embed" key={task.taskId}>{botRun(task, { text: replyText })}</div>)}
            </MessageItem>{!sharedPostId && placed?.map(taskRow)}</Fragment>;
          })}
          {!sharedPostId && unanswered.tail.map(taskRow)}
          {!sharedPostId && placedHeld.orphans.map(row => <HeldReplyRow key={`held:${row.reply.taskId}`} row={row} author={botIdentity(row.reply.sharedBotId)} renderAvatar={renderAvatar} locale={locale}>{heldCard(row)}</HeldReplyRow>)}
          {!sharedPostId && operations.map(intent => {
            const payload = pendingPayload(intent);
            const operation = 'operation' in payload ? payload.operation : 'create';
            return <li key={payload.changeId} className="tw-msg tw-pending" data-mine="true" data-error={intent.error ? 'true' : undefined}>
              <div className="tw-msg-main tw-msg-bubble">
                <div className="tw-msg-head"><small role="status">{pendingLabel(intent)}</small></div>
                <p className="tw-msg-body">{operation === 'recall' ? t('tw_conv_recall_message') : `${operation === 'edit' ? `${t('teams_message_edit')}: ` : ''}${payload.text}`}</p>
                {'attachments' in payload && payload.attachments?.length ? <p className="tw-msg-body tw-pending-files"><Icon name="clip" size={12} /> {payload.attachments.length === 1 ? t('tw_files_one') : t('tw_files_other_fmt', payload.attachments.length)}</p> : null}
                {!intent.attempted || intent.error ? <div className="tw-pending-actions">{pendingActions(intent)}</div> : null}
              </div>
            </li>;
          })}
        </ol>
      </div>
      {!sharedPostId && (!pinned || hasLater) ? <button type="button" className="tw-jump" data-unseen={unseen > 0 || undefined}
        aria-label={jumpLabel} title={jumpLabel} onClick={jumpToLatest}>
        <Icon name="arrowDown" />{unseen > 0 ? jumpLabel : null}
      </button> : null}
    </div>

    {held.view.status === 'failed' && held.view.error ?
      <div className="tw-review-notice" role="alert">
        <span>{t('tw_team_held_load_failed')}</span>
        <button type="button" className="tw-link" onClick={held.reload}>{t('common_retry')}</button>
      </div> : null}
    {conversationData && canProposeData && !covered && <DataProposals
      api={workspace.api} scope={{ ...scope, conversationId: conversation.id }} locale={locale}
      participantName={visualizationParticipantName} latest={Math.max(conversation.lastSeq ?? 0, messages.at(-1)?.seq ?? 0)} title={dataTitle} />}
    {supportsVisualization(conversation.kind) ? <VisualizationComposer api={workspace.api} scope={{ ...scope, conversationId: conversation.id }} locale={locale}
      enabled={canAddVisualization}
      checkImmediately={!!sharedPostId || (!editing && !answerDraft && !canChannelSend(conversation, uid, reply))}
      participantName={visualizationParticipantName}>
      {renderComposer}
    </VisualizationComposer> : renderComposer()}

    {profile && <Dialog title={profile.name} closeLabel={t('common_close')} onClose={() => setProfile(undefined)}
      icon={<Avatar identity={profile} size={40} render={renderAvatar} />}>
      <p className="tw-hint">{profile.id === uid ? t('teams_you') : membersById.has(profile.id) ? t('teams_member') : t('tw_team_profile_unavailable')}</p>
    </Dialog>}
    {canAddData && datasetPickerOpen && <DatasetConversationPicker
      api={workspace.api} destination={{ team: team.id, conversation: conversation.id }} generation={team.generation}
      channel={channel ? { conversation, uid: snapshot.uid } : undefined}
      sharedBot={conversationBot} onClose={() => setDatasetPickerOpen(false)}
      locale={locale} participantName={uid => snapshot.directory.find(member => member.uid === uid)?.displayName
        || (uid === snapshot.uid ? t('teams_you') : uid)} />}
    {autoReplyOpen ? <AutoReplyDialog workspace={workspace} snapshot={snapshot} conversation={conversation} scope={scope} locale={locale} onClose={() => setAutoReplyOpen(false)} /> : null}
    {scheduleAvailable && schedules ? <ChatSchedulesDialog
      api={workspace.api} scope={scope} conversationId={conversation.id} conversationTitle={label}
      channelGeneration={scheduleChannelGeneration} initialScheduleId={schedules.id}
      botName={id => botsById.get(id)?.name || t('teams_bot_tag')} creatorName={nameOf} locale={locale} onClose={() => setSchedules(undefined)} /> : null}
    {botScopeOpen ? <BotScopeDialog workspace={workspace} snapshot={snapshot} conversation={conversation} scope={scope} locale={locale} onClose={() => setBotScopeOpen(false)} /> : null}
    {triageOpen && logBots.length ? <TriageLogDialog api={workspace.api} scope={scope} bots={logBots} conversation={{ id: conversation.id, title: label }} locale={locale} onClose={() => setTriageOpen(false)}
      onDenied={id => setTriageDenied(old => [...old, id])} /> : null}
    {takeBack ? <Dialog role="alertdialog" title={t('teams_file_take_back_confirm_fmt', takeBack.file.name)} onClose={() => setTakeBack(undefined)}
      description={t('teams_file_take_back_detail')}>
      <div className="tw-form">
        <div className="tw-dialog-actions">
          <button type="button" data-autofocus onClick={() => setTakeBack(undefined)}>{t('common_cancel')}</button>
          <button type="button" className="tw-danger-btn" disabled={snapshot.messageBusy} onClick={() => void confirmTakeBack()}>{t('tw_handover_take_back')}</button>
        </div>
      </div>
    </Dialog> : null}
    {recall ? <Dialog role="alertdialog" title={t('teams_recall_confirm')} onClose={() => setRecall(undefined)}
      description={`${t('teams_recall_confirm_detail')}${recall.attachments?.some(file => !file.revoked) ? ` ${t('tw_conv_recall_files')}` : ''}`}>
      <div className="tw-form">
        <blockquote className="tw-quote">{snippet(said(recall), 140)}</blockquote>
        <div className="tw-dialog-actions">
          <button type="button" data-autofocus onClick={() => setRecall(undefined)}>{t('common_cancel')}</button>
          <button type="button" className="tw-danger-btn" disabled={snapshot.messageBusy} onClick={() => void confirmRecall()}>{t('teams_message_recall')}</button>
        </div>
      </div>
    </Dialog> : null}
  </section></>;
}

function ChatScheduleMenu({ locale, label, onOpen }: { locale: string; label: string; onOpen(): void }): ReactElement {
  const t = useTeamsText(locale);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return <div className="tw-schedule-menu">
    <button ref={trigger} type="button" className="tw-icon-btn" aria-haspopup="menu" aria-expanded={open}
      aria-label={t('tw_more')} title={t('tw_more')} onClick={() => setOpen(value => !value)}><Icon name="more" /></button>
    {open ? <PopupMenu label={label} anchor={trigger} align="end" items={[
      { id: 'schedules', label: t('teams_chat_schedules'), icon: 'clock', onSelect: onOpen },
    ]} onClose={restore => { setOpen(false); if (restore) trigger.current?.focus(); }} /> : null}
  </div>;
}

/** The row of a reply nobody asked for that waits for its Bot's maintainer: the service lists no task for it, so it is a row of its own, like a task's. */
function HeldReplyRow({ row, author, locale, renderAvatar, children }: { row: HeldRow; author: Identity; locale: string; renderAvatar?: RenderAvatar; children: ReactNode }): ReactElement {
  const t = useTeamsText(locale);
  return <li className="tw-msg" data-grouped="false" data-kind="bot" data-task-id={row.reply.taskId} data-task-state="awaiting_approval" data-held="true">
    <div className="tw-msg-lead"><Avatar identity={author} size={32} render={renderAvatar} /></div>
    <div className="tw-msg-main">
      <div className="tw-msg-head"><b className="tw-msg-author">{author.name}</b><span className="tw-tag">{t('teams_bot_tag')}</span></div>
      <div className="tw-embed">{children}</div>
    </div>
  </li>;
}

/** The row of a Bot task that has no reply message yet: the Bot's avatar and name, then its status card. */
function TaskRow({ task, author, locale, renderAvatar, children }: { task: TeamTaskView; author: Identity; locale: string; renderAvatar?: RenderAvatar; children: ReactNode }): ReactElement {
  const t = useTeamsText(locale);
  return <li className="tw-msg" data-grouped="false" data-kind="bot" data-task-id={task.taskId} data-task-state={task.state}>
    <div className="tw-msg-lead"><Avatar identity={author} size={32} render={renderAvatar} /></div>
    <div className="tw-msg-main">
      <div className="tw-msg-head"><b className="tw-msg-author">{author.name}</b><span className="tw-tag">{t('teams_bot_tag')}</span></div>
      {children}
    </div>
  </li>;
}

const MessageMarkdown = memo(function MessageMarkdown({ text, render }: { text: string; render: RenderMarkdown }) {
  return <div className="tw-msg-body tw-md" data-markdown="true">{render(text)}</div>;
});

type PendingDelivery = { label: string; state: 'failed' | 'pending' | 'sent'; fileCount: number; actions?: ReactNode };
const deliveryIcon = { failed: 'circleAlert', pending: 'clock', sent: 'check', read: 'checks' } as const;

function PostMenu({ items, label }: { items: MenuItem[]; label: string }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return <div className="tw-post-menu">
    <button type="button" className="tw-icon-btn" ref={trigger} aria-label={label} title={label} aria-haspopup="menu"
      aria-expanded={open} onClick={() => setOpen(!open)}><Icon name="more" size={18} /></button>
    {open && <PopupMenu items={items} label={label} anchor={trigger} align="end" onClose={restore => {
      setOpen(false); if (restore) trigger.current?.focus();
    }} />}
  </div>;
}

function messageInlineText(text: string, formats: MessageFormat[], mentions: TeamMessage['mentionEntities']): ReactNode {
  const runs = messageFormatParts(text, formats);
  let offset = 0, index = 0;
  return mentionTextParts(text, mentions).map(part => {
    const start = offset;
    const end = offset + part.text.length;
    const children = [];
    while (index < runs.length) {
      const run = runs[index]!;
      const runEnd = run.offset + run.text.length;
      const from = Math.max(start, run.offset), to = Math.min(end, runEnd);
      if (from < to) {
        let content: ReactNode = text.slice(from, to);
        for (const [style, Tag] of formatTags) if (run.style & style) content = <Tag>{content}</Tag>;
        children.push(<Fragment key={from}>{content}</Fragment>);
      }
      if (runEnd > end) break;
      index++;
    }
    offset = end;
    return part.mention ? <strong className="tw-member-mention" key={start}>{children}</strong> : <Fragment key={start}>{children}</Fragment>;
  });
}

// Match the Teams message kinds eligible for Inbox notifications.
const notificationMessageKinds = new Set(['text', 'status', 'question', 'task_ref', 'app_ref', 'visualization']);

function MessageItem({ message, onProfile, grouped, author, mine, owner, quote, question, approval, locale, now, renderAvatar, renderMarkdown, onReply, onEdit, onRecall, pending, read, children, discussion, taskNotice }: {
  onProfile(author: Identity): void; message: TeamMessage; grouped: boolean; author: Identity; mine: boolean; owner: string; quote?: { author: string; text: string }; question?: boolean; /** A request to approve a change; the card under it says what. */ approval?: boolean; locale: string; renderAvatar?: RenderAvatar; renderMarkdown?: RenderMarkdown;
  onReply?(message: TeamMessage): void; onEdit?(message: TeamMessage): void; onRecall?(message: TeamMessage): void; children?: ReactNode;
  pending?: PendingDelivery; now: number; discussion?: ReactNode; taskNotice?: boolean;
  read: boolean;
}): ReactElement {
  const t = useTeamsText(locale);
  const { clock, full } = useMemo(() => ({
    clock: formatClock(message.createdAt, locale),
    full: message.createdAt ? new Date(message.createdAt).toLocaleString(locale) : undefined,
  }), [message.createdAt, locale]);
  const [replyMenu, setReplyMenu] = useState(false);
  const replyButton = useRef<HTMLButtonElement>(null);
  const face = <Avatar identity={author} size={message.channelPost ? 40 : 32} render={renderAvatar} />;
  const avatar = author.kind === 'user' ? <button className="tw-author-profile" type="button"
    title={t('friends_menu_view_profile')} aria-label={`${t('friends_menu_view_profile')} · ${author.name}`}
    aria-haspopup="dialog" onClick={() => onProfile(author)}>{face}</button> : face;
  const acts = !message.recalled && (onReply || onEdit || onRecall || pending?.actions);
  // Bot replies use Markdown. Human messages carry explicit inline formatting ranges.
  const markdown = message.author.kind === 'shared_bot' && !message.recalled && renderMarkdown !== undefined;
  const hasFiles = !!(message.attachments?.length || pending?.fileCount);
  const filesOnly = !message.text && !message.recalled && hasFiles;
  const body = filesOnly || message.visualization?.title === message.text ? null : markdown ? <MessageMarkdown text={message.text} render={renderMarkdown} /> : <p className="tw-msg-body">
    {message.recalled ? <em>{t('teams_message_recalled')}</em> : message.mentionEntities?.length || message.formats?.length
      ? messageInlineText(message.text, message.formats ?? [], message.mentionEntities) : message.text}
  </p>;
  const postEntry = Boolean(message.channelPost || message.postId);
  const shownTime = postEntry ? formatPostTime(message.createdAt, now, locale) : clock;
  const edited = message.editedAt && !message.recalled;
  const delivery = mine && !message.recalled;
  const label = pending?.label ?? t(read ? 'tw_message_read' : 'teams_message_sent');
  const state = pending?.state ?? (read ? 'read' : 'sent');
  const meta = clock || edited || delivery ? <div className="tw-msg-meta">
    {edited ? <small className="tw-edited">({t('tw_edited_tag')})</small> : null}
    {shownTime ? <time className="tw-msg-time" dateTime={message.createdAt ?? undefined} title={full} aria-label={full}>{shownTime}</time> : null}
    {delivery ? <span className="tw-msg-delivery" data-state={state} role="img" aria-label={state === 'failed' ? t('tw_sidebar_not_sent') : label} title={label}>
      <Icon name={deliveryIcon[state]} size={13} />
    </span> : null}
  </div> : null;
  const bot = author.kind === 'bot';
  const inlineTime = !bot && !!body && !hasFiles && !!meta;
  const actions = acts ? <div className="tw-msg-actions" role="group" aria-label={t('teams_message_actions')}>
    {onReply ? <button ref={replyButton} type="button" className="tw-icon-btn tw-reply-action"
      aria-keyshortcuts="Shift+F10 ContextMenu" onKeyDown={event => {
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault(); setReplyMenu(true);
        }
      }} aria-label={t('teams_message_reply')} title={t('teams_message_reply')} onClick={() => onReply(message)}><Icon name="reply" /></button> : null}
    {onEdit ? <button type="button" className="tw-icon-btn" aria-label={t('teams_message_edit')} title={t('teams_message_edit')} onClick={() => onEdit(message)}><Icon name="edit" /></button> : null}
    {onRecall ? <button type="button" className="tw-icon-btn tw-danger" aria-label={t('teams_message_recall')} title={t('teams_message_recall')} onClick={() => onRecall(message)}><Icon name="trash" /></button> : null}
    {pending?.actions}
  </div> : null;
  const authorHeader = <div className="tw-msg-head">
    <b className="tw-msg-author">{author.name}</b>
    {bot ? <span className="tw-msg-bot-label">{t('teams_bot_tag')}</span> : null}
    {question ? <span className="tw-tag">{t('services_question')}</span> : null}
    {approval ? <span className="tw-tag">{t('teams_approval_tag')}</span> : null}
    {owner ? <small>{t('teams_bot_owner_fmt', owner)}</small> : null}
    {postEntry && meta ? <><span className="tw-post-dot" aria-hidden="true">·</span>{meta}</> : null}
  </div>;
  const quoteContent = quote ? <blockquote className="tw-quote">{quote.author ? <b>{quote.author}</b> : null} {quote.text}</blockquote> : null;
  const pendingFiles = pending?.fileCount ? <p className="tw-msg-body tw-pending-files"><Icon name="clip" size={12} /> {pending.fileCount === 1 ? t('tw_files_one') : t('tw_files_other_fmt', pending.fileCount)}</p> : null;
  const deliveryError = state === 'failed' && pending ? <small className="tw-msg-delivery-error" role="status">{pending.label}</small> : null;
  const messageAttributes = {
    'data-recalled': message.recalled ? 'true' : undefined,
    'data-message-id': message.id,
    'data-message-seq': pending ? undefined : message.seq,
    'data-notification-candidate': !mine && !pending && !message.recalled &&
      (message.author.kind === 'user' && notificationMessageKinds.has(message.kind) ||
        message.author.kind === 'shared_bot' && taskNotice) ? 'true' : undefined,
  };

  if (postEntry) {
    const items: MenuItem[] = [];
    if (!message.recalled && onEdit) items.push({ id: 'edit', label: t('teams_message_edit'), icon: 'edit', onSelect: () => onEdit(message) });
    if (!message.recalled && onRecall) items.push({ id: 'recall', label: t('teams_message_recall'), icon: 'trash', danger: true, onSelect: () => onRecall(message) });
    return <li className={message.channelPost ? 'tw-post' : 'tw-post-comment'} data-channel-post={message.channelPost}>
      {avatar}
      <div className="tw-post-main">
        <div className="tw-post-content" {...messageAttributes}>
          <div className="tw-post-header">{authorHeader}{items.length > 0 && <PostMenu items={items} label={t('teams_message_actions')} />}</div>
          {quoteContent}{body}{pendingFiles}
          {children}
          {onReply && !message.recalled && <button type="button" className="tw-post-write" onClick={() => onReply(message)}><Icon name="reply" size={14} />{t('teams_message_reply')}</button>}
          {deliveryError}{pending?.actions}
        </div>
        {discussion}
      </div>
    </li>;
  }

  const pictures = !message.recalled && message.attachments?.some(file => !file.revoked && isImage(file));
  const bubbleClass = author.kind === 'user' ? 'tw-msg-bubble' : 'tw-msg-agent';
  const text = <>{quoteContent}{inlineTime ? <div className="tw-msg-text-line">{body}{meta}</div> : body}{pendingFiles}</>;
  return <li className="tw-msg" data-grouped={grouped} data-mine={mine} data-kind={author.kind} {...messageAttributes}
    onContextMenu={onReply && !message.recalled ? event => {
      // Preserve the native menu for selected text, links, media and editable controls.
      if (window.getSelection?.()?.toString() || (event.target as Element).closest('a,button,input,textarea,select,img,video,audio,pre,code,[contenteditable]')) return;
      event.preventDefault();
      setReplyMenu(true);
    } : undefined}
    onDoubleClick={onReply && !message.recalled ? event => {
      if (event.target === event.currentTarget && !window.getSelection?.()?.toString()) onReply(message);
    } : undefined}>
    {!mine ? <div className="tw-msg-lead">{!grouped ? avatar : null}</div> : null}
    <div className="tw-msg-main">
      <div className={pictures ? 'tw-msg-pictures' : bubbleClass}>
        {!mine && !grouped ? authorHeader : null}
        {pictures ? (body || quoteContent || pendingFiles) && <div className={bubbleClass}>{text}</div> : text}
        {children}
        {bot ? (meta || actions) && <div className="tw-msg-footer">{meta}{actions}</div> : inlineTime ? null : meta}
      </div>
      {deliveryError}
      {bot ? null : actions}
      {replyMenu && onReply && !message.recalled && <PopupMenu label={t('teams_message_actions')}
        align={mine ? 'end' : 'start'} items={[{ id: 'reply', icon: 'reply', label: t('teams_message_reply'), onSelect: () => onReply(message) }]}
        onClose={restore => { setReplyMenu(false); if (restore) replyButton.current?.focus(); }} />}
    </div>
  </li>;
}
