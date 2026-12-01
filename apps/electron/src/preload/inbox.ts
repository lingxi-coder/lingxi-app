import type { NotificationBadgeSnapshot } from '../../../../packages/inbox/contracts.js';
import { ipcRenderer, type IpcRendererEvent } from 'electron';
import {
  CH_INBOX,
  CH_INBOX_CHANGED,
  CH_INBOX_NOTIFICATION,
  type DesktopInboxApi,
  type InboxSignal,
  type InboxNotification,
} from '../shared/inbox.js';

async function call<T>(command: object): Promise<T> {
  const result = await ipcRenderer.invoke(CH_INBOX, command);
  if (result.error) throw new Error(result.error);
  return result.value;
}
export const inboxApi: DesktopInboxApi = {
  activityPreview: (key, through) => call({ type: 'activityPreview', key, through }),
  activityPage: (key, after) => call({ type: 'activityPage', key, after }),
  request: (uid, command) => call({ type: 'request', uid, command }),
  watch(uid, dirty, badge, error, messageBadge, localDirty = dirty, connection) {
    let receivedMessageBadge = false;
    const signal = (_: IpcRendererEvent, event: InboxSignal) => {
      if (event.uid !== uid) return;
      if (event.type === 'badge') badge(event.count ?? 0);
      if (event.type === 'dirty') {
        if (event.local) localDirty();
        else dirty(event.inboxSignals);
      }
      if (event.type === 'connection') connection?.(event.online === true);
      if (event.type === 'messageBadge') {
        receivedMessageBadge = true;
        messageBadge?.(event.count);
      }
      if (event.type === 'error') {
        receivedMessageBadge = true;
        error(new Error(event.error));
      }
    };
    let live = true;
    ipcRenderer.on(CH_INBOX_CHANGED, signal);
    if (messageBadge) {
      void call<number | undefined>({ type: 'messageBadge', uid }).then(
        count => { if (live && !receivedMessageBadge) messageBadge(count); },
        e => { if (live && !receivedMessageBadge) error(e); },
      );
    }
    void call<number>({ type: 'badge', uid }).then(
      (n) => {
        if (live) badge(n);
      },
      (e) => {
        if (live) error(e);
      },
    );
    return () => {
      live = false;
      ipcRenderer.off(CH_INBOX_CHANGED, signal);
    };
  },
  setVisible: (sessionId, key = null, generation) => call({ type: 'visible', sessionId, key, generation }),
  localNotificationPage: (uid, after) => call({ type: 'localNotificationPage', uid, after }),
  watchNotifications(uid, change, error) {
    let current = true, received = false;
    const listener = (_: IpcRendererEvent, event: InboxSignal) => {
      if (event.uid !== uid) return;
      if (event.type === 'notifications') { received = true; change(event.snapshot); }
      if (event.type === 'error') { received = true; error?.(new Error(event.error)); }
    };
    ipcRenderer.on(CH_INBOX_CHANGED, listener);
    void call<NotificationBadgeSnapshot>({ type: 'notificationSnapshot', uid }).then(
      snapshot => { if (current && !received) change(snapshot); },
      failure => { if (current && !received) error?.(failure); },
    );
    return () => { current = false; ipcRenderer.off(CH_INBOX_CHANGED, listener); };
  },
  onNotification(fn) {
    const listener = (_: IpcRendererEvent, notice: InboxNotification) => fn(notice);
    ipcRenderer.on(CH_INBOX_NOTIFICATION, listener);
    return () => {
      ipcRenderer.off(CH_INBOX_NOTIFICATION, listener);
    };
  },
  pendingNotificationActivations: uid => call({ type: 'pendingNotificationActivations', uid }),
  acknowledgeNotificationActivation: (uid, id) => call({ type: 'acknowledgeNotificationActivation', uid, id }),
  watchNotificationPresentations(uid, change) {
    const listener = (_: IpcRendererEvent, signal: InboxSignal) => {
      if (signal.uid === uid && (signal.type === 'presentation' || signal.type === 'presentationReset'))
        change(signal.type === 'presentationReset');
    };
    ipcRenderer.on(CH_INBOX_CHANGED, listener);
    return () => { ipcRenderer.off(CH_INBOX_CHANGED, listener); };
  },
  pendingNotificationPresentation: uid => call({ type: 'pendingNotificationPresentation', uid }),
  acknowledgeNotificationPresentation: (uid, id) => call({ type: 'acknowledgeNotificationPresentation', uid, id }),
  localRef: (key) => call({ type: 'localRef', key }),
  conversationSummarySync: (uid, key) => call({ type: 'conversationSummarySync', uid, key }),
  setConversationSummarySync: (uid, key, enabled) => call({ type: 'conversationSummarySync', uid, key, enabled }),
  summarySync: (uid) => call({ type: 'summarySync', uid }),
  setSummarySync: (uid, enabled) => call({ type: 'summarySync', uid, enabled }),
};
