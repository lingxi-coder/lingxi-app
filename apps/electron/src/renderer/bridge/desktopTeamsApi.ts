import { desktopFeatures } from '../../shared/releaseFeatures.js';
import {desktopRoomSocket} from './roomMedia';
import { isVisualizationRead } from '../../shared/teamVisualizationRead.js';
import { channelNotification } from '../../../../../packages/teams/inbox-preferences';
import type { InboxController } from '../../../../../packages/inbox/controller';
import { inboxKey, type InboxMutation } from '../../../../../packages/inbox/contracts';
import { withDirectoryReads } from '../../../../../packages/teams/directory-reads.js';
import { browserInboxStorage } from '../../../../../packages/inbox/storage';
import type { DesktopInboxApi } from '../../shared/inbox';
import { DESKTOP_BRIDGE_GLOBAL } from '../../shared/desktopBridge';
import type { DesktopTeamsApi, TeamsApi } from '../../../../../packages/teams';
import { createDataProvidersApi } from '../../../../../packages/teams/data-providers';
import { AccountTeamOutbox } from '../../../../../packages/teams/account-outbox';

/** The two switches of the Bots page that keep this Mac serving, as the Teams pages change them. */
export interface HostBackground {
  setKeepAwake(enabled: boolean): Promise<unknown>;
  setOpenAtLogin(enabled: boolean): Promise<unknown>;
  openLoginItems(): Promise<unknown>;
}

const readers = new Map<string, Pick<InboxController, 'mutate'>>();
const outboxes = new WeakMap<DesktopTeamsApi, Map<string, { owner: AccountTeamOutbox; clients: number }>>();

/** Teams and Friends use the same delivery owner during this signed-in renderer session. */
export function holdDesktopTeamsOutbox(desktop: DesktopTeamsApi, uid: string, api: TeamsApi) {
  let accounts = outboxes.get(desktop);
  if (!accounts) { accounts = new Map(); outboxes.set(desktop, accounts); }
  let entry = accounts.get(uid);
  if (!entry) {
    entry = { owner: new AccountTeamOutbox(api, uid, undefined, window), clients: 0 };
    accounts.set(uid, entry);
  }
  entry.clients++;
  api.outbox = entry.owner;
  const held = entry;
  return () => {
    if (api.outbox === held.owner) api.outbox = undefined;
    if (--held.clients === 0) {
      held.owner.close();
      accounts.delete(uid);
    }
  };
}
export function registerDesktopInboxReads(uid: string | null, controller: Pick<InboxController, 'mutate'>) {
  if (uid) readers.set(uid, controller);
  return () => {
    if (uid && readers.get(uid) === controller) readers.delete(uid);
  };
}

async function recordVisible(uid: string, command: InboxMutation) {
  const controller = readers.get(uid);
  if (controller) return controller.mutate(command);
  // The selected conversation may mount before the inbox effect. Its account-scoped intent drains on start.
  await browserInboxStorage.outbox.admit(uid, [{ id: crypto.randomUUID(), command }]);
}

/** The renderer's `TeamsApi` over the preload bridge, for one account. */
export function desktopTeamsApi(
  desktop: DesktopTeamsApi,
  uid: string,
  background?: HostBackground,
  inbox: DesktopInboxApi | undefined = typeof window === 'undefined' ? undefined : window[DESKTOP_BRIDGE_GLOBAL]?.inbox,
): TeamsApi {
  return {
    inviteProjectId: desktop.inviteProjectId,
    hostStatus: () => desktop.hostStatus(uid),
    ...(background
      ? {
          setHostBackground: async (change) => {
            if (change.openAtLogin !== undefined) await background.setOpenAtLogin(change.openAtLogin);
            if (change.keepAwake !== undefined) await background.setKeepAwake(change.keepAwake);
          },
          openLoginItems: async () => {
            await background.openLoginItems();
          },
        }
      : {}),
    localBots: () => desktop.localBots(uid),
    selectSharedFiles: (instanceId) => desktop.selectSharedFiles(uid, instanceId),
    publishedKnowledge: (teamId, sharedBotId) => desktop.publishedKnowledge(uid, teamId, sharedBotId),
    publishLocalBot: (input) => desktop.publishLocalBot(uid, input),
    offerSharedBot: (input) => desktop.offerSharedBot(uid, input),
    acceptSharedBot: (input) => desktop.acceptSharedBot(uid, input),
    openBotMarket: () => desktop.openBotMarket(uid),
    teamVoice: request => desktop.teamVoice(uid, request),
    roomSocket: handle => desktopRoomSocket(desktop,uid,handle),
    list: () => desktop.list(uid),
    heartbeat: desktop.heartbeat ? async () => {
      const result = await desktop.heartbeat!(uid);
      if ('retryAfterMs' in result) throw Object.assign(new Error('RATE_LIMITED'), result);
      return result;
    } : undefined,
    watchPresence: desktop.watchPresence?.bind(desktop, uid),
    detail: (teamId) => desktop.detail(uid, teamId),
    watchTeamRoster: desktop.watchTeamRoster?.bind(desktop, uid),
    execute: (command) => desktop.execute(uid, command),
    ...(desktop.historyPage
      ? {
          historyPage: (scope, conversationId, beforeSeq) =>
            desktop.historyPage!(uid, scope, conversationId, beforeSeq),
        }
      : {}),
    ...(inbox
      ? {
          readVisible: (
            scope,
            id,
            through,
            manualUnreadRevision,
            observedPendingActionRevision,
            observedFailureRevision,
          ) =>
            recordVisible(uid, {
              action: 'markRead',
              key: inboxKey({ kind: 'team', sourceId: scope.teamId, conversationId: id }),
              generation: scope.generation,
              through,
              manualUnreadRevision,
              ...(observedPendingActionRevision === undefined ? {} : { observedPendingActionRevision }),
              ...(observedFailureRevision === undefined ? {} : { observedFailureRevision }),
              operationId: crypto.randomUUID(),
            }),
          channelNotification: (scope, id, mode) => channelNotification((command) => inbox.request(uid, command), scope, id, mode),
          peerReceipt: (scope, id) =>
            inbox.request<{ readThrough: number | null }>(uid, {
              action: 'peerReceipt',
              key: inboxKey({ kind: 'team', sourceId: scope.teamId, conversationId: id }),
              generation: scope.generation,
            }),
        }
      : {}),
    watchMessages: withDirectoryReads(uid, (scope, id, next, postId) =>
      desktop.watchMessages(uid, scope, id, next, postId),
      (scope, conversationIds) => desktop.messages(uid, { ...scope, action: 'readStates', conversationIds })),
    prefetchMessages: desktop.prefetchMessages ? (scope, id) => desktop.prefetchMessages!(uid, scope, id) : undefined,
    services: (command) => desktop.services(uid, command),
    serviceMessages: (command) => desktop.serviceMessages(uid, command),
    async datasets<T>(request: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
      if (!signal || !desktop.cancelVisualizationRead || !isVisualizationRead(request)) return desktop.datasets<T>(uid, request);
      signal.throwIfAborted();
      const readId = crypto.randomUUID();
      const cancel = () => { void desktop.cancelVisualizationRead!(uid, readId).catch(() => undefined); };
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const value = await desktop.datasets<T>(uid, request, readId);
        signal.throwIfAborted();
        return value;
      } catch (error) {
        signal.throwIfAborted();
        throw error;
      } finally { signal.removeEventListener('abort', cancel); }
    },
    approveDatasetTask: (draft) => desktop.approveDatasetTask(uid, draft),
    revokeBotDatasetTask: (scope) => desktop.revokeBotDatasetTask(uid, scope),
    ...(desktopFeatures.localProviders && desktop.dataProviders ? { providers: createDataProvidersApi(command => desktop.dataProviders!(uid, command)) } : {}),
    async messages<T>(command: Parameters<TeamsApi['messages']>[0], signal?: AbortSignal) {
      if (!signal || !desktop.cancelBotRead || command.action !== 'listSharedBots') return desktop.messages<T>(uid, command);
      signal.throwIfAborted();
      const readId = crypto.randomUUID();
      const cancel = () => { void desktop.cancelBotRead!(uid, readId).catch(() => undefined); };
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const result = await desktop.messages<T>(uid, command, readId);
        signal.throwIfAborted();
        return result;
      } finally { signal.removeEventListener('abort', cancel); }
    },
    onMessagesChanged: (callback) => desktop.onMessagesChanged(callback),
    onChanged: (callback) => desktop.onChanged(callback),
  };
}
