import { createRoot } from 'react-dom/client';
import { inboxKey, isUnread, matchesInboxCategory, needsAttention, orderItems, type InboxCommand, type InboxItem, type InboxNotice, type InboxRef, type NotificationBadgeSnapshot, type CloudNotificationSession } from '../../../../packages/inbox/contracts';
import { observeTranscript, VisibleReadFrontier } from '../../../../packages/inbox/visibility';
import { card, FakeFriends, pairTeamId } from '../../../web/test/support/fakeFriends';
import { conversation, FakeTeams, message, team } from '../../../web/test/support/fakeTeams';
import { FRIEND_CHAT } from '../../../../packages/teams/friends';
import type { ServiceSession, ServiceView } from '../../../../packages/teams/hosted-service';
import { ToastClockContext } from '../../src/renderer/components/DesktopInboxToast';
import { App } from '../../src/renderer/App';
import { setLanguagePreference } from '../../src/renderer/i18n/useI18n';
import type { DesktopInboxApi, InboxNotification } from '../../src/shared/inbox';
import { fixtureConversationSpaces } from './conversation-spaces-mock';
import { fixtureAccountSnapshot } from './provider-accounts-mock';
import '../../src/renderer/global.css';

setLanguagePreference('en');
const projectPath = '/fixture/Inbox Project';
const sourceId = 'desktop-source';
const assistantId = 'assistant-result';
const resultUuid = '12345678-1234-4234-8234-123456789abc';
const pairId = pairTeamId('bob');
const dmId = FRIEND_CHAT;
const teamId = 'team-studio';
const channelId = 'studio-general';
let toastTime = 0;
const toastTimers = new Map<() => void, number>();
const toastClock = {
  now: () => toastTime,
  schedule(callback: () => void, delay: number) {
    toastTimers.set(callback, toastTime + delay);
    return () => { toastTimers.delete(callback); };
  },
};
function advanceToastTime(ms: number) {
  toastTime += ms;
  for (const [callback, due] of toastTimers) {
    if (due <= toastTime) { toastTimers.delete(callback); callback(); }
  }
}

const now = Date.now();

function item(ref: InboxRef, title: string, preview: string, overrides: Partial<InboxItem>): InboxItem {
  return {
    schemaVersion: 1, key: inboxKey(ref), ref, category: ref.kind, title, preview, sourceCursor: 1,
    sourceRevision: 1, readThrough: 0, unreadCount: 1, mentionCount: 0, pendingActionCount: 0,
    lastActivityAt: now, state: 'idle', pinOrder: null, notificationMode: 'all', archived: false,
    manualUnread: false, manualUnreadRevision: 0, preferencesRevision: 0, stateRevision: 0, offline: false, ...overrides,
  };
}
const assistant = item({ kind: 'assistant', sourceId, conversationId: assistantId, generation: 1 },
  'Release checklist', 'The compatibility report is ready.', {
    sourceLabel: 'Inbox Project', state: 'waiting_for_approval', pendingActionCount: 1, pendingActionRevision: 2,
  });
const friend = item({ kind: 'team', sourceId: pairId, conversationId: dmId, generation: 1 },
  'Bob', 'The design is ready for your review.', {
    category: 'friend', peerUid: 'bob', sourceCursor: 4, unreadCount: 4, lastActivityAt: now - 60_000,
  });
const channel = item({ kind: 'team', sourceId: teamId, conversationId: channelId, generation: 3 },
  'general', 'Build 42 passed the smoke checks.', { sourceLabel: 'Studio', lastActivityAt: now - 120_000, readThrough: 1, unreadCount: 0 });
const items = [assistant, friend, channel];
const service: ServiceView = {
  serviceId: 's_inbox_fixture', generation: 4, name: 'Fixture service', description: '', publisherName: 'Bob',
  sharedBotId: 'fixture-bot', availability: 'available', entered: true, cost: 'publisher',
  visibility: 'requester_and_publisher', retention: '', limits: { userConcurrent: 1 },
};
const serviceSessions: ServiceSession[] = ['first', 'second'].map(id => ({
  id, title: id, kind: 'bot_dm', lastSeq: 0, lastChangeSeq: 0, lastReadSeq: 0,
}));
const serviceItem = item({ kind: 'service', sourceId: service.serviceId, conversationId: 'first', generation: 4 },
  'Fixture service', '', { sourceCursor: 0, unreadCount: 0 });
const noticeRows: InboxNotice[] = [assistant, friend].map((item, i) => ({
  id: (i ? 'b' : 'a').repeat(64), key: item.key, generation: item.ref.generation,
  through: item.sourceCursor, kind: i ? 'dm' : 'completion', title: item.title, sourceLabel: item.sourceLabel ?? '',
  lastActivityAt: item.lastActivityAt, seenAt: null, deliverAfter: now, deliverable: true,
}));

// A later, already-read notice must not hide the earlier unread notice for this session.
noticeRows.push({ ...noticeRows[0]!, id: 'c'.repeat(64), lastActivityAt: now + 1, seenAt: now + 1 });

const teams = new FakeTeams();
teams.teams = [team(teamId, { name: 'Studio', generation: 3 })];
const invitedTeam = team('team-invited', { name: 'Invited team', generation: 1 });
let invitationDirectory: Promise<void> | undefined;
let releaseInvitationDirectory: (() => void) | undefined;
let directoryRequested = false;
const dm = conversation(dmId, { kind: 'dm', lastSeq: friend.sourceCursor });
const chat = conversation(channelId, { title: 'general', lastSeq: 1, lastReadSeq: 1 });
teams.conversations.set(pairId, [dm]);
teams.conversations.set(teamId, [chat]);
teams.threads.set(dmId, [message(1), message(2), message(3), message(4, { text: friend.preview })]);
teams.threads.set(channelId, [message(1, { text: channel.preview })]);

const friends = new FakeFriends();
friends.cards = [card('bob')];
friends.names.set('bob', { displayName: 'Bob' });
const active = (sessionId: string, path = projectPath, projectId: string | null = projectPath) =>
  ({ projectPath: path, projectId, sessionId, mode: 'code' as const });
const target = active(assistantId);
let selected = active('startup');
let revision = 0;
const catalog = {
  uuid: assistantId, title: assistant.title, message_count: 3, mode: 'code', modified_rfc3339: new Date(now).toISOString(),
  path: '/fixture/release.jsonl',
  activity_json: JSON.stringify({ sourceId, cursor: 1, baselineCursor: 0, latestResultUuids: [resultUuid] }),
};
const settings = () => ({
  version: 1, projects: [projectPath], activeProject: projectPath, activeSession: selected,
  theme: 'light', pinnedSessions: [], archivedSessions: [],
});
const snapshot = () => ({
  revision: ++revision, settings: settings(), activeSession: selected, workspace: { path: selected.projectPath, trusted: true },
  conversationSpaces: fixtureConversationSpaces({ mode: 'code', projects: [projectPath], selectedProject: projectPath,
    activeSession: selected, sessions: [target] }),
  connection: { status: 'connected' },
  runtimes: [{ ...selected, connection: { status: 'connected' }, turnActive: false, pendingInteractions: 0, pendingAskUserQuestions: 0 }],
  projectCatalogs: { [projectPath]: { sessions: [catalog] } },
  providerAccountSnapshot: fixtureAccountSnapshot(['openai']), diagnostics: [],
});
const watch = new Set<{ uid: string | null; dirty: () => void; badge: (count: number) => void;
  messageBadge?: (count: number) => void }>();
const watchNotices = new Set<(snapshot: NotificationBadgeSnapshot) => void>();
let noticeRevision = 0;
const noticeBadge = (ids: string[]): NotificationBadgeSnapshot => ({
  count: noticeRows.filter(row => row.seenAt === null).length,
  shards: { '0': { revision: noticeRevision, changes: ids.map(id => ({ id, state: 'seen' })) } },
});
const notifications = new Set<(notice: InboxNotification) => void>();
const eventListeners = new Set<(envelope: unknown) => void>();
const requests: { uid: string | null; command: InboxCommand; at: number }[] = [];
const visible: { sessionId: string | null; key?: string | null; generation?: number }[] = [];
const opens: string[] = [];
let sequence = 0;
let summarySync = false;
let dmReceipts = false;
let dmReceiptsRevision = 0;
let conversationSummarySync = true;

function refresh() {
  for (const listener of watch) {
    listener.badge(listener.uid ? items.filter(row => !row.archived && (isUnread(row) || needsAttention(row))).length : 0);
    listener.messageBadge?.(listener.uid ? items.filter(row => !row.archived && matchesInboxCategory(row, 'messages'))
      .reduce((total, row) => total + row.unreadCount, 0) : 0);
    listener.dirty();
  }
}
function emit(type: string, properties: object) {
  const event = { sessionId: selected.sessionId, sequence: ++sequence, event: { type, ...properties } };
  for (const callback of eventListeners) callback(event);
}
function resumeAssistant(laterTurns = 0) {
  emit('session_resumed', { session_id: assistantId, mode: 'code', messages: [
    { role: 'user', blocks: [{ type: 'text', text: 'Check compatibility before the release.' }] },
    { role: 'assistant', blocks: [{ type: 'text', text: 'Earlier discussion, before the latest result.' }] },
    { role: 'assistant', transcript_uuid: resultUuid, blocks: [{ type: 'text', text: assistant.preview }] },
    ...Array.from({ length: laterTurns }, (_, index) => ({
      role: index % 2 ? 'assistant' : 'user', blocks: [{ type: 'text', text: `Later message ${index}` }],
    })),
  ] });
}
function serve(uid: string | null, command: InboxCommand): unknown {
  requests.push({ uid, command: structuredClone(command), at: Date.now() });
  if (command.action === 'list') return { items: uid === 'alice' ? items.filter(row =>
    row.archived === Boolean(command.archived) && matchesInboxCategory(row, command.category) &&
    (command.filter !== 'unread' || isUnread(row)) && (command.filter !== 'attention' || needsAttention(row)) &&
    (!command.searchPrefix || row.title.toLowerCase().startsWith(command.searchPrefix))).sort(orderItems) : [] };
  if (!uid) throw new Error('SIGN_IN_REQUIRED');
  if (command.action === 'accountPreferences') {
    if (command.dmReceipts !== undefined && command.dmReceipts !== dmReceipts) {
      if (command.expectedDMReceiptsRevision !== dmReceiptsRevision) throw new Error('DM_RECEIPTS_REVISION_CONFLICT');
      dmReceipts = command.dmReceipts;
      dmReceiptsRevision++;
    }
    return { dmReceipts, dmReceiptsRevision };
  }
  if (command.action === 'notices') return { items: uid === 'alice' ? noticeRows : [] };
  if (command.action === 'notificationReceiptPage') return { ids: noticeRows.filter(row => uid === 'alice' &&
    row.key === command.key && row.generation === command.generation && row.seenAt === null &&
    (row.lastActivityAt < command.through.lastActivityAt ||
      (row.lastActivityAt === command.through.lastActivityAt && row.id >= command.through.key))).map(row => row.id), next: null };
  if (command.action === 'notificationItems') return { items: noticeRows.filter(row => uid === 'alice' && command.ids.includes(row.id)) };
  if (command.action === 'notificationCount') {
    const rows = uid === 'alice' ? noticeRows : [];
    const cloudSessions: Record<string, CloudNotificationSession> = {};
    for (const row of rows) {
      const session = cloudSessions[row.key] ??= { pending: [], unread: false };
      session.unread ||= row.seenAt === null;
      if (row.result === 'pending' && !session.pending.includes(row.kind)) session.pending.push(row.kind);
    }
    return { count: Object.values(cloudSessions).filter(session => session.unread).length,
      localCount: 0, localSessions: {}, cloudSessions };
  }
  if (command.action === 'notice') {
    const item = uid === 'alice' ? noticeRows.find(row => row.id === command.id) : undefined;
    if (!item) throw new Error('NOTICE_MISSING');
    return { item };
  }
  if (command.action === 'notificationSeen') {
    if (uid !== 'alice') throw new Error('INVALID_SESSION');
    const seen = noticeRows.filter(item => command.ids.includes(item.id)).map(item => ({
      id: item.id, seenAt: item.seenAt ??= Date.now(),
    }));
    noticeRevision++;
    for (const change of watchNotices) change(noticeBadge(command.ids));
    return { ok: true, seen };
  }
  if (command.action === 'notificationObserved') return { ok: true, seen: [] };
  if (command.action === 'peerReceipt') return { readThrough: null };
  if (!('key' in command)) throw new Error(`Unsupported fixture action: ${command.action}`);
  const row = items.find(item => item.key === command.key);
  if (!row) throw new Error('INBOX_ITEM_MISSING');
  if (command.action === 'get') return { item: row };
  if (command.action === 'preferences') {
    if (command.expectedPreferencesRevision !== row.preferencesRevision) throw new Error('PREFERENCE_REVISION_CONFLICT');
    Object.assign(row, command.patch); row.preferencesRevision = (row.preferencesRevision ?? 0) + 1;
  }
  else if (command.action === 'markRead') {
    row.readThrough = Math.max(row.readThrough, command.through);
    row.unreadCount = Math.max(0, row.sourceCursor - row.readThrough);
    if (!command.preserveManualUnread && command.manualUnreadRevision === row.manualUnreadRevision) row.manualUnread = false;
  } else if (command.action === 'markUnread') {
    if (command.expectedManualUnreadRevision !== row.manualUnreadRevision) return { item: row };
    row.manualUnread = true;
    row.manualUnreadRevision++;
  } else throw new Error(`Unsupported fixture mutation: ${command.action}`);
  row.stateRevision++;
  refresh();
  return { item: row };
}
const pendingActivations = new Map<string, import('../../src/shared/inbox').InboxNotification>();
const pendingPresentations = new Map<string, InboxNotification>();
const presentationListeners = new Set<(reset: boolean) => void>();
const presentedNotices: string[] = [];
function queuePresentation(notice: InboxNotification) {
  const presentationId = crypto.randomUUID();
  const queued = { ...notice, presentationId, recipient: 'alice' };
  pendingPresentations.set(presentationId, queued);
  for (const callback of presentationListeners) callback(false);
  return presentationId;
}
const inbox: DesktopInboxApi = {
  request: async <T,>(uid: string | null, command: InboxCommand) => structuredClone(serve(uid, command)) as T,
  watch: (uid, dirty, badge, _error, messageBadge) => {
    const listener = { uid, dirty, badge, messageBadge };
    watch.add(listener);
    refresh();
    return () => { watch.delete(listener); };
  },
  localNotificationPage: async () => ({ items: [], next: null, localIds: [], partialOffline: true }),
  watchNotifications: (_uid, change) => { watchNotices.add(change); change(noticeBadge([])); return () => { watchNotices.delete(change); }; },
  onNotification: callback => { notifications.add(callback); return () => { notifications.delete(callback); }; },
  pendingNotificationActivations: async () => [...pendingActivations.values()],
  acknowledgeNotificationActivation: async (_uid, id) => { pendingActivations.delete(id); },
  watchNotificationPresentations: (_uid, change) => {
    presentationListeners.add(change);
    return () => { presentationListeners.delete(change); };
  },
  pendingNotificationPresentation: async () => pendingPresentations.values().next().value ?? null,
  acknowledgeNotificationPresentation: async (_uid, id) => {
    if (!pendingPresentations.delete(id)) return false;
    presentedNotices.push(id);
    return true;
  },
  setVisible: async (sessionId, key, generation) => { visible.push({ sessionId, key, generation }); },
  localRef: async key => key === assistant.key ? target : null,
  activityPage: async (key, after) => ({
    cursor: 1, baselineCursor: 0, hasMore: false,
    items: key === assistant.key && after < 1 ? [{ cursor: 1, resultUuids: [resultUuid], kind: 'reply', at: now }] : [],
  }),
  activityPreview: async (key, through) => ({ available: key === assistant.key && through === 1,
    messages: key === assistant.key && through === 1 ? [{ role: 'assistant', transcript_uuid: resultUuid,
      blocks: [{ type: 'text', text: assistant.preview }] }] : [] }),
  summarySync: async () => summarySync,
  setSummarySync: async (_uid, enabled) => { summarySync = enabled; },
  conversationSummarySync: async () => conversationSummarySync,
  setConversationSummarySync: async (_uid, _key, enabled) => { conversationSummarySync = enabled; },
};
const off = () => () => {};
Object.assign(window, {
  inboxFixture: {
    assistant: assistant.key, friend: friend.key, channel: channel.key, service: serviceItem.key,
    resultUuid, selected: () => selected.sessionId,
    showService: () => { items.push(serviceItem); refresh(); },
    opens, visible, requests, resumeAssistant, noticeRows, advanceToastTime, toastRunning: () => toastTimers.size > 0,
    async readThroughInertOverlay() {
      const overlay = document.createElement('div'), root = document.createElement('div'), row = document.createElement('div');
      overlay.inert = true;
      overlay.style.cssText = 'position:fixed;top:0;left:0;width:40px;height:40px';
      root.style.cssText = 'height:100%;overflow:auto';
      row.style.height = '24px';
      row.dataset.messageId = 'visible-probe';
      row.dataset.messageSeq = '1';
      root.append(row);
      overlay.append(root);
      document.body.append(overlay);
      const cursor: number[] = [], exact: string[] = [];
      const stop = observeTranscript(root, new VisibleReadFrontier(0, 0, through => cursor.push(through)), {
        onViewedMessages: ids => exact.push(...ids),
      });
      const dwell = () => new Promise(resolve => setTimeout(resolve, 490));
      try {
        await dwell();
        const covered = [cursor.length, exact.length];
        overlay.inert = false;
        // The first post-overlay sample depends on layout and IntersectionObserver.
        const deadline = performance.now() + 4_000;
        while ((!cursor.length || !exact.length) && performance.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        return { covered, cursor, exact };
      } finally {
        stop();
        overlay.remove();
      }
    },
    notifyAssistant: (activate = true) => {
      const activationId = activate ? crypto.randomUUID() : undefined;
      const notice = { id: noticeRows[0]!.id, key: assistant.key, generation: 1, title: 'LingXi', body: 'Conversation update',
        kind: 'completion', through: 1, activate, activationId, recipient: 'alice' };
      if (activationId) {
        pendingActivations.set(activationId, notice);
        for (const callback of notifications) callback(notice);
      } else return queuePresentation(notice);
    },
    notifyFriend: () => {
      return queuePresentation({ id: noticeRows[1]!.id, key: friend.key, generation: 1, title: 'LingXi', body: 'Conversation update', kind: 'dm', through: friend.sourceCursor });
    },
    notifyFailure: () => {
      const failure: InboxNotice = { ...noticeRows[0]!, id: 'f'.repeat(64), kind: 'failure', seenAt: null };
      noticeRows.push(failure);
      return queuePresentation({
        id: failure.id, key: failure.key, generation: failure.generation, title: 'LingXi',
        body: 'Conversation update', kind: failure.kind, through: failure.through, recipient: 'alice',
      });
    },
    clickAcceptedInvitation: () => {
      invitationDirectory = new Promise(resolve => { releaseInvitationDirectory = resolve; });
      const invitation: InboxNotice = {
        id: 'e'.repeat(64), key: 'invite:' + invitedTeam.id, kind: 'invite', generation: 1,
        offerId: invitedTeam.id, result: 'accepted', title: invitedTeam.name, sourceLabel: '',
        lastActivityAt: now, seenAt: now,
      };
      noticeRows.push(invitation);
      const activationId = crypto.randomUUID();
      const activation: InboxNotification = {
        id: invitation.id, title: invitation.title, body: 'Team invitation', kind: 'invite',
        activate: true, activationId, recipient: 'alice',
      };
      pendingActivations.set(activationId, activation);
      for (const callback of notifications) callback(activation);
      return activationId;
    },
    invitationDirectoryRequested: () => directoryRequested,
    activationPending: (id: string) => pendingActivations.has(id),
    presentationPending: (id: string) => pendingPresentations.has(id),
    presentationShown: (id: string) => presentedNotices.includes(id),
    loadInvitedTeam: () => {
      teams.teams.push(invitedTeam);
      invitationDirectory = undefined;
      releaseInvitationDirectory?.();
    },
  },
  lingxi: {
    platform: 'darwin', isElectron: true, inbox,
    account: { request: async () => ({ user: { uid: 'alice', email: 'alice@example.com', displayName: 'Alice', emailVerified: true },
      busy: false, persistence: 'session', error: null }), onChanged: off },
    bootstrap: async () => snapshot(), settings: async () => settings(),
    updateSettings: async () => settings(),
    localApps: { list: async () => [], authoringSessions: async () => [{ name: 'Fixture App', projectPath: '/fixture/app-source', sessionId: 'app-author', source: { scope: 'current', transcriptPath: '/fixture/app-source/app.jsonl' } }], onChanged: off },
    openSession: async (path: string, id: string) => { opens.push(id); selected = active(id, path, id === 'draft' ? null : path); return snapshot(); },
    newSession: async () => { selected = active('draft', '/fixture/global-code', null); return snapshot(); },
    onEvent: (callback: (envelope: unknown) => void) => { eventListeners.add(callback); return () => { eventListeners.delete(callback); }; },
    onConnectionStateChanged: off, onPermission: off, onComputerAccess: off, command: async () => {},
    listProjectSessions: async () => ({ projectPath, sessions: [catalog] }),
    teams: {
      localBots: async () => [],
      list: async () => {
        if (invitationDirectory) {
          directoryRequested = true;
          await invitationDirectory;
        }
        return teams.api.list();
      },
      detail: async (_uid: string, id: string) => teams.api.detail(id),
      execute: async (_uid: string, command: Parameters<typeof teams.api.execute>[0]) => teams.api.execute(command),
      messages: async (_uid: string, command: Parameters<typeof teams.api.messages>[0]) => teams.api.messages(command),
      services: async (_uid: string, command: { action: string }) => {
        if (command.action === 'listServices') return { entered: [service], published: [] };
        if (command.action === 'getService') return service;
        throw new Error('Unexpected fixture service action');
      },
      serviceMessages: async (_uid: string, command: { action: string; conversationId?: string }) => {
        if (command.action === 'list') return { conversations: serviceSessions };
        if (command.action === 'history') return { messages: [], lastChangeSeq: 0, next: null };
        if (command.action === 'sync') return { conversation: serviceSessions.find(row => row.id === command.conversationId),
          messages: [], changes: [], hasMore: false };
        if (command.action === 'listTasks') return { tasks: [] };
        throw new Error('Unexpected fixture service message action');
      },
      datasets: async () => ({ resources: [], cursor: null, audience: {}, audienceDigest: '' }),
      data: async (_uid: string, { command }: { command: { action: string } }) => {
        if (command.action === 'datasets') return { datasets: [] };
        if (command.action === 'privateSourceOffers') return { sources: [] };
        throw new Error(`Unexpected fixture data action: ${command.action}`);
      },
      onChanged: teams.api.onChanged, onMessagesChanged: teams.api.onMessagesChanged,
      watchMessages: (_uid: string, ...args: Parameters<typeof teams.api.watchMessages>) => teams.api.watchMessages(...args),
    },
    friends: {
      profile: friends.api.profile,
      execute: (_uid: string, command: Parameters<typeof friends.api.execute>[0]) => friends.api.execute(command),
      watchCards: (_uid: string, ...args: Parameters<typeof friends.api.watchCards>) => friends.api.watchCards(...args),
      watchBlocks: (_uid: string, ...args: Parameters<typeof friends.api.watchBlocks>) => friends.api.watchBlocks(...args),
      watchOffers: (_uid: string, ...args: Parameters<typeof friends.api.watchOffers>) => friends.api.watchOffers(...args),
      readProfile: (_uid: string, other: string) => friends.api.readProfile(other),
    },
  },
});
createRoot(document.getElementById('root')!).render(<ToastClockContext.Provider value={toastClock}><App /></ToastClockContext.Provider>);
