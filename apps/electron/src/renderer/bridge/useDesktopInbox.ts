import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { InboxController, type InboxSnapshot } from '../../../../../packages/inbox/controller';
import { isUnread, type InboxCursor, type InboxItem, type InboxPage } from '../../../../../packages/inbox/contracts';
import { NotificationsController } from '../../../../../packages/inbox/notifications';
import { useAccountState } from './useAccountState';
import { registerDesktopInboxReads } from './useTeams';
import { AssistantInboxReader, assistantInboxActivity, type AssistantReadingEntry, type AssistantReadingPosition } from './inboxAssistantReading';

const emptySnapshot: InboxSnapshot = { items: [], filter: 'all', archived: false, badge: 0, messageBadge: 0, hasMore: false, busy: false, offline: false, error: '', pending: 0 };
const noSubscribe = () => () => {};
const noSnapshot = () => emptySnapshot;

export function useDesktopInbox() {
  const { state } = useAccountState();
  const uid = state?.user?.uid ?? null;
  const credentialRevision = state?.credentialRevision ?? 0;
  const api = window.lingxi?.inbox;
  const [opened, setOpened] = useState<{ uid: string | null; controller: InboxController; notifications: NotificationsController }>();
  const projectListeners = useRef(new Set<() => void>());
  const watchProjectReads = useCallback((listen: () => void) => {
    projectListeners.current.add(listen);
    return () => { projectListeners.current.delete(listen); };
  }, []);
  useEffect(() => {
    if (!api) return;
    const refreshProjects = () => { for (const listen of projectListeners.current) listen(); };
    const assistantVersions = new Map<string, number>();
    const notifications = new NotificationsController(JSON.stringify(uid), command => api.request(uid, command),
      (change, error) => api.watchNotifications(uid, change, error), undefined, after => api.localNotificationPage(uid, after));
    const controller = new InboxController({ uid: uid ?? 'local', scope: 'messages', request: command => api.request(uid, command),
      watch: (dirty, badge, error, messageBadge, connection) => api.watch(uid, signals => {
        dirty(signals);
        if (!signals) { refreshProjects(); notifications.changed(); return; }
        let assistantChanged = false;
        for (const [id, { assistantRevision = 0 }] of Object.entries(signals)) {
          if (assistantRevision <= (assistantVersions.get(id) ?? 0)) continue;
          assistantVersions.set(id, assistantRevision);
          assistantChanged = true;
        }
        if (assistantChanged) {
          refreshProjects();
          notifications.changed();
        }
      }, badge, failure => { error(failure); refreshProjects(); }, messageBadge, refreshProjects, connection) });
    setOpened({ uid, controller, notifications });
    const releaseReads = registerDesktopInboxReads(uid, controller);
    void controller.start();
    void notifications.start();
    return () => { releaseReads(); controller.close(); notifications.close(); setOpened(current => current?.controller === controller ? undefined : current); };
  }, [api, uid, credentialRevision]);
  // Account changes may render before effect cleanup. Never expose the previous account for that frame.
  const controller = opened?.uid === uid ? opened.controller : undefined;
  const snapshot = useSyncExternalStore(controller?.subscribe ?? noSubscribe, controller?.getSnapshot ?? noSnapshot, noSnapshot);
  return { uid, api, controller, snapshot, watchProjectReads, notifications: opened?.uid === uid ? opened.notifications : undefined };
}

const noProjectRows: ReadonlyMap<string, InboxItem> = new Map();
export function useProjectAssistantReads(inbox: ReturnType<typeof useDesktopInbox>) {
  const { uid, api, controller, watchProjectReads } = inbox;
  const [state, setState] = useState<{ uid: string | null; rows: ReadonlyMap<string, InboxItem> }>();
  const [failure, setFailure] = useState<{ uid: string | null }>();
  const refresh = useRef<() => void>();
  const current = useRef({ uid, controller });
  current.current = { uid, controller };
  useEffect(() => {
    if (!api) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    let dirty = false;
    const request = () => {
      dirty = true;
      if (!active || running || timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        void load();
      }, 150);
    };
    const load = async () => {
      running = true;
      dirty = false;
      const rows = new Map<string, InboxItem>();
      let after: InboxCursor | null = null;
      try {
        do {
          const page: InboxPage = await api.request(uid, { action: 'list', category: 'assistant', filter: 'unread', ...(after ? { after } : {}) });
          if (!active) return;
          for (const row of page.items) if (row.ref.kind === 'assistant' && isUnread(row)) rows.set(row.key, row);
          if (after && after.key === page.next?.key && after.lastActivityAt === page.next.lastActivityAt) break;
          after = page.next ?? null;
        } while (after);
        if (active) setState({ uid, rows });
      } catch {
        if (active) setState(undefined);
      } finally {
        running = false;
        if (active && dirty) request();
      }
    };
    const stop = watchProjectReads(request);
    refresh.current = request;
    window.addEventListener('online', request);
    void load();
    return () => {
      active = false;
      clearTimeout(timer);
      refresh.current = undefined;
      stop();
      window.removeEventListener('online', request);
    };
  }, [uid, api, watchProjectReads]);
  const toggle = useCallback(async (key: string, unread?: InboxItem) => {
    if (!controller) return;
    setFailure(undefined);
    try {
      if (unread) await controller.markRead(unread);
      else await controller.markUnread(await controller.get(key));
      if (current.current.controller === controller && current.current.uid === uid) refresh.current?.();
    } catch {
      if (current.current.controller === controller && current.current.uid === uid) setFailure({ uid });
    }
  }, [controller, uid]);
  const ready = Boolean(api && controller && state?.uid === uid);
  return { ready, rows: ready ? state!.rows : noProjectRows, toggle, failed: failure?.uid === uid };
}

export function useAssistantInboxReading(inbox: ReturnType<typeof useDesktopInbox>,
  sessionId: string | undefined, activityJson: string | null | undefined, visible: boolean, preview: boolean) {
  const source = useMemo(() => assistantInboxActivity(activityJson), [activityJson]);
  const candidate = inbox.snapshot.items.find(item => item.ref.kind === 'assistant' && item.ref.conversationId === sessionId
    && (!source || item.ref.sourceId === source.sourceId));
  const key = candidate?.key ?? (source && sessionId ? `assistant:${source.sourceId}:${sessionId}` : undefined);
  const [fetched, setFetched] = useState<{ uid: string | null; item: InboxItem }>();
  const item = candidate ?? (fetched?.uid === inbox.uid && fetched?.item.key === key ? fetched.item : undefined);
  useEffect(() => {
    if (!key || !inbox.api || candidate) return;
    let current = true;
    void inbox.api.request<{ item: InboxItem }>(inbox.uid, { action: 'get', key }).then(value => {
      if (current) setFetched({ uid: inbox.uid, item: value.item });
    }).catch(() => { if (current) setFetched(undefined); });
    return () => { current = false; };
  }, [key, candidate, inbox.api, inbox.uid, inbox.snapshot.items]);
  const [page, setPage] = useState<{ key: string; cursor: number; baselineCursor: number; entries: AssistantReadingEntry[] }>();
  const [target, setTarget] = useState<{ key: string; uuid: string }>();
  const [foreground, setForeground] = useState(() => document.visibilityState === 'visible' && document.hasFocus());
  const [error, setError] = useState('');
  const latest = useRef({ item, page, foreground, visible, preview });
  latest.current = { item, page, foreground, visible, preview };
  const position = useRef<AssistantReadingPosition>();
  const reader = useMemo(() => inbox.controller ? new AssistantInboxReader(async command => {
    await inbox.controller!.mutate(command);
    setError('');
  },
    () => setError('READ_STATE_NOT_SAVED')) : undefined, [inbox.controller]);
  const observe = useCallback(() => {
    const current = latest.current;
    if (!current.foreground || !current.visible) { reader?.leave(); return; }
    if (!reader || !current.item || !current.page || current.page.key !== current.item.key || !position.current) return;
    const latestEntry = current.page.entries.find(entry => entry.cursor === current.page!.cursor);
    reader.observe({ item: current.item, activity: { sourceId: current.item.ref.sourceId, cursor: current.page.cursor,
      baselineCursor: current.page.baselineCursor, latestResultUuids: [...(latestEntry?.resultUuids ?? [])] },
      entries: current.page.entries, position: { ...position.current, preview: current.preview || position.current.preview },
      foreground: current.foreground && current.visible });
  }, [reader]);
  useEffect(() => {
    const changed = () => {
      const foreground = document.visibilityState === 'visible' && document.hasFocus();
      latest.current = { ...latest.current, foreground };
      observe();
      setForeground(foreground);
    };
    window.addEventListener('focus', changed); window.addEventListener('blur', changed);
    document.addEventListener('visibilitychange', changed);
    return () => { window.removeEventListener('focus', changed); window.removeEventListener('blur', changed); document.removeEventListener('visibilitychange', changed); };
  }, [observe]);
  useEffect(() => { observe(); }, [observe, item, page, foreground, visible, preview]);
  useEffect(() => () => reader?.leave(), [reader, sessionId, key]);
  useEffect(() => { setTarget(undefined); setPage(undefined); position.current = undefined; setError(''); }, [key, inbox.uid]);
  useEffect(() => {
    if (!item || !inbox.api) return;
    let current = true;
    void inbox.api.activityPage(item.key, item.readThrough).then(value => {
      if (!current) return;
      setPage(previous => {
        const rows = new Map((previous?.key === item.key ? previous.entries : []).map(entry => [entry.cursor, entry]));
        for (const entry of value.items) rows.set(entry.cursor, entry);
        return { key: item.key, cursor: value.cursor, baselineCursor: value.baselineCursor,
          entries: [...rows.values()].sort((a, b) => a.cursor - b.cursor).slice(-200) };
      });
      if (!preview && value.items[0]?.resultUuids[0]) setTarget(previous => previous?.key === item.key ? previous : { key: item.key, uuid: value.items[0]!.resultUuids[0]! });
    }).catch(() => { if (current) setError('READ_POSITION_UNAVAILABLE'); });
    return () => { current = false; };
  }, [inbox.api, item?.key, item?.ref.generation, item?.sourceCursor, item?.readThrough, preview]);
  const onReadingPosition = useCallback((value: AssistantReadingPosition) => {
    position.current = value;
    observe();
    const current = latest.current;
    if (value.explicitLatest && current.item && inbox.api && current.page?.cursor
      && !current.page.entries.some(entry => entry.cursor === current.item!.sourceCursor)) {
      const expectedKey = current.item.key;
      void inbox.api.activityPage(expectedKey, Math.max(0, current.item.sourceCursor - 1)).then(result => {
        if (latest.current.item?.key !== expectedKey) return;
        setPage(previous => previous?.key === expectedKey ? { ...previous, cursor: result.cursor,
          entries: [...previous.entries.filter(entry => !result.items.some(next => next.cursor === entry.cursor)), ...result.items].slice(-200) } : previous);
      }).catch(() => setError('READ_POSITION_UNAVAILABLE'));
    }
  }, [observe, inbox.api]);
  return { onReadingPosition, firstUnreadUuid: key && target?.key === key && !preview ? target.uuid : undefined, item, error };
}
