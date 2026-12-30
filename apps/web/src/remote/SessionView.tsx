import { noticeTargetFromSearch } from '../inbox/noticeTarget';
import type { InboxItem, InboxNotice, InboxNoticeTarget } from '../../../../packages/inbox/contracts';
import { useTeamsText } from '../../../../packages/teams/i18n';
import {TranscriptBuilder,type Transcript} from './sessionModel';
import { Files } from './Files';
import { SendFailureNotice } from '../../../../packages/chat-ui/SendFailureNotice';
import { ChatTopbarControl } from '../../../../packages/teams/ChatTopbar';
import { isTranscriptOccluded, watchTranscriptOcclusion } from '../../../../packages/inbox/visibility';
import type { FileReceipt, ImageGetParams } from '@lingxi/bridge-client/remote';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Locale } from '../utils/locale';
import { WebSpeechTools } from '../teams/WebSpeechTools';
import { remoteBotVoice } from './botVoice';
import { Composer } from './Composer';
import { Controls } from './Controls';
import { requestErrorStringKey } from './failureText';
import { PendingPrompts } from './Prompts';
import { isTeamApproval, knownBots, type RemoteClient, type SessionState } from './remoteClient';
import { TranscriptView } from './Transcript';
import { t } from './strings';
import { displayText } from './text';
import { useStore } from './useStore';
import type { ConnectionState } from './viewerConnection';

const RemoteRead = lazy(() => import('../inbox/RemoteRead').then(module => ({ default: module.RemoteRead })));

interface SessionViewProps {
  uid?: string;
  locale: Locale;
  client: RemoteClient;
  hostId?:string;
  sessionId: string;
  connection: ConnectionState;
  deviceName: string;
  onBack(): void;
}

function errorText(locale: Locale, state: SessionState): string {
  return t(locale, requestErrorStringKey(state.error?.code ?? ''));
}

function isNearLatest(element: HTMLElement): boolean {
  return element.scrollHeight - element.scrollTop - element.clientHeight < 48;
}

export function SessionView({ uid, locale, client, sessionId, hostId, connection, deviceName, onBack }: SessionViewProps) {
  const controller = useMemo(() => client.session(sessionId), [client, sessionId]);
  const state = useStore(controller)!;
  const imageEpoch = state.status === 'live' ? controller.imageEpoch : undefined;
  const fetchImage = useCallback((ref: string, size?: ImageGetParams['size'], signal?: AbortSignal) => {
    if (imageEpoch === undefined) return Promise.reject(new Error('image session unavailable'));
    return controller.fetchImage(ref, size, signal);
  }, [controller, imageEpoch]);
  const list = useStore(client)!;
  // A Bot's chat is in its Bot's list, not in the sessions': the page that opened it said which Bot that is.
  const botId = client.botOfThread(sessionId);
  const botThreads = useMemo(() => (botId === undefined ? null : client.botThreads(botId)), [client, botId]);
  const threads = useStore(botThreads);
  const summary = list.sessions?.find((session) => session.session_id === sessionId) ?? threads?.threads?.find((thread) => thread.session_id === sessionId);
  const botName = knownBots(list).find((bot) => bot.bot_id === botId)?.name;
  const scroller = useRef<HTMLDivElement>(null);
  const feed = useRef<HTMLDivElement>(null);
  const [attachments, setAttachments] = useState<FileReceipt[]>([]);
  const target=useMemo(()=>noticeTargetFromSearch(typeof location==='undefined'?'':location.search),[sessionId,hostId]);
  const [timeline,setTimeline]=useState(false);
  const preview=!!target && !timeline;
  const [sendFailure, setSendFailure] = useState<typeof controller | null>(null);
  const observedFailures = useRef<{ controller: typeof controller; ids: Set<string> } | null>(null);
  const stickToBottom = useRef(true);
  const lastFollowedTop = useRef(0);
  const [atLatest, setAtLatest] = useState(true);
  const jumpToLatest = useCallback(() => {
    const element = scroller.current;
    if (element) {
      element.scrollTop = element.scrollHeight;
      lastFollowedTop.current = element.scrollTop;
    }
    stickToBottom.current = true;
    setAtLatest(true);
  }, []);
  useEffect(() => setAttachments([]), [client, sessionId]);

  useEffect(() => {
    controller.activate();
    return () => controller.deactivate();
  }, [controller]);

  useEffect(() => {
    let shown: boolean | undefined;
    const report = (): void => {
      const next = !preview && !!scroller.current && document.visibilityState === 'visible' &&
        document.hasFocus() && !isTranscriptOccluded(scroller.current);
      if (shown === next) return;
      shown = next;
      controller.setForeground(next);
    };
    report();
    const stopOcclusion = watchTranscriptOcclusion(report);
    const window = document.defaultView;
    document.addEventListener('visibilitychange', report);
    window?.addEventListener('focus', report);
    window?.addEventListener('blur', report);
    return () => {
      stopOcclusion();
      document.removeEventListener('visibilitychange', report);
      window?.removeEventListener('focus', report);
      window?.removeEventListener('blur', report);
      if (shown) controller.setForeground(false);
    };
  }, [controller, preview]);

  // Keeps the chat's title current while it is open: the Bot's list is asked for again as the Bot's activity changes.
  useEffect(() => {
    botThreads?.activate();
    return () => botThreads?.deactivate();
  }, [botThreads]);

  useEffect(() => {
    const ids = new Set(state.outgoing.filter((prompt) => prompt.status === 'failed').map((prompt) => prompt.id));
    const previous = observedFailures.current;
    observedFailures.current = { controller, ids };
    if (previous?.controller !== controller) {
      setSendFailure(null);
    } else if ([...ids].some((id) => !previous.ids.has(id))) {
      setSendFailure(controller);
    }
  }, [controller, state.outgoing]);

  useLayoutEffect(() => {
    if (stickToBottom.current) jumpToLatest();
  }, [jumpToLatest, preview, state.transcript, state.outgoing, state.turn.running]);

  // Images, tool disclosures and changes to the dock can resize the feed independently of a turn.
  useEffect(() => {
    const element = scroller.current;
    const content = feed.current;
    if (!element || !content || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (stickToBottom.current || isNearLatest(element)) jumpToLatest();
    });
    observer.observe(element);
    observer.observe(content);
    return () => observer.disconnect();
  }, [jumpToLatest, preview]);

  const live = state.status === 'live' && connection.phase === 'ready';
  const approval = isTeamApproval(sessionId);
  const running = state.turn.running || state.transcript.conversation.running;
  const title = displayText(summary?.title ?? '', 120) || t(locale, 'untitled');
  const empty = live && !running && !state.hasOlder && state.outgoing.length === 0
    && state.transcript.conversation.items.length === 0 && state.transcript.extras.length === 0;

  if(preview && target)return <RemoteNoticePreview uid={uid} client={client} sessionId={sessionId} target={target} hostId={hostId} live={live} locale={locale} deviceName={deviceName} onReturn={()=>{
    const url=new URL(location.href);
    for(const key of ['through','preview','message','messageId','task','taskId','noticeId','kind'])url.searchParams.delete(key);
    history.replaceState(history.state,'',url);setTimeline(true);
  }}/>;
  const retryPrompt = async (id: string) => {
    setSendFailure(null);
    try {
      await controller.retryPrompt(id);
      if (controller.getState().outgoing.some((entry) => entry.id === id && entry.status === 'failed')) {
        setSendFailure(controller);
      }
    } catch {
      setSendFailure(controller);
    }
  };

  return (
    <div className="rc-chat-workspace">
      <div className="rc-session">
        <SendFailureNotice
          message={sendFailure === controller ? t(locale, 'sendFailed') : null}
          dismissLabel={t(locale, 'dismissSendFailure')}
          onDismiss={() => setSendFailure(null)}
        />
        <ChatTopbarControl><header className="rc-session-head">
          <button type="button" className="rc-back rc-chat-action" onClick={onBack} aria-label={botName === undefined ? t(locale, 'back') : t(locale, 'backToBot', { name: botName })}>
            <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M16 10H4m5-5-5 5 5 5" />
            </svg>
          </button>
          <div className="rc-session-title">
            <h2 title={title}>{title}</h2>
            {summary?.project_label || botName ? <p>{summary?.project_label || botName}</p> : null}
          </div>
          {hostId && (summary?.activityJson || new URLSearchParams(location.search).has('inbox'))?<Suspense fallback={null}><RemoteRead client={client} scroller={scroller} activityJson={summary?.activityJson} hostId={hostId} sessionId={sessionId} live={live} locale={locale}/></Suspense>:null}
          {connection.phase !== 'ready' || state.status === 'offline' ? (
            <span className="rc-topbar-status" role="status">{t(locale, connection.phase === 'ready' ? 'sessionOffline' : 'reconnecting')}</span>
          ) : <TransportBadge locale={locale} transport={connection.transport} />}
        </header></ChatTopbarControl>

        <div className="rc-stage">
          <div
            className="rc-scroll"
            data-session-image-scroll
            ref={scroller}
            role="region"
            aria-label={t(locale, 'conversationHistory')}
            data-following={atLatest ? 'true' : undefined}
            tabIndex={0}
            onScroll={(event) => {
              const element = event.currentTarget;
              // A scroll event queued by a tail update can arrive after the shell has resized.
              if (stickToBottom.current && element.scrollTop === lastFollowedTop.current) return;
              stickToBottom.current = isNearLatest(element);
              setAtLatest(stickToBottom.current);
            }}
          >
            <div ref={feed} className="rc-feed rc-chat-column">
              {state.status === 'loading' && state.transcript.conversation.items.length === 0 ? <p className="rc-note" role="status">{t(locale, 'sessionLoading')}</p> : null}
              {state.status === 'error' ? <p className="rc-note rc-danger" role="alert">{errorText(locale, state)}</p> : null}
              {state.status === 'closed' ? <p className="rc-note" role="status">{t(locale, 'sessionClosed')}</p> : null}
              {state.hasOlder ? (
                <button type="button" className="button secondary rc-older" disabled={!live || state.loadingOlder} onClick={() => void controller.loadOlder()}>
                  {state.loadingOlder ? t(locale, 'loadingOlder') : t(locale, 'loadOlder')}
                </button>
              ) : null}
              {!approval && empty ? <div className="rc-welcome"><h2>{t(locale, 'emptyConversation')}</h2></div> : null}
              {!approval && !empty ? <TranscriptView key={sessionId} uid={uid} viewport={scroller} following={stickToBottom} locale={locale} transcript={state.transcript} running={running} deviceName={deviceName} fetchImage={fetchImage} /> : null}
              {state.outgoing.map((prompt) => (
                <div key={prompt.id} className="rc-user">
                  <div className={`rc-bubble rc-outgoing${prompt.status === 'failed' ? ' rc-failed' : ''}`}>
                    {prompt.text ? <p className="rc-plain">{prompt.text}</p> : null}
                    {prompt.images.length > 0 ? <p className="rc-note">{prompt.images.length} × {t(locale, 'imageAlt')}</p> : null}
                    {(prompt.files?.length ?? 0) > 0 ? <p className="rc-note">{prompt.files!.length} × {locale === 'zh' ? '文件' : 'file'}</p> : null}
                    <p className="rc-note">
                      {prompt.status === 'sending' ? t(locale, 'sending') : t(locale, 'sendFailed')}
                      {prompt.status === 'failed' ? (
                        <>
                          {' '}
                          <button type="button" className="rc-link" disabled={!live || (running && (prompt.images.length > 0 || (prompt.files?.length ?? 0) > 0))} onClick={() => void retryPrompt(prompt.id)}>{t(locale, 'sendRetry')}</button>
                          {' '}
                          <button type="button" className="rc-link" onClick={() => controller.dismissPrompt(prompt.id)}>{t(locale, 'dismiss')}</button>
                        </>
                      ) : null}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          </div>
          {!atLatest ? <div className="rc-jump-position rc-chat-column">
            <button type="button" className="rc-chat-action rc-jump" aria-label={t(locale, 'jumpToLatest')}
              title={t(locale, 'jumpToLatest')} onClick={(event) => {
                if (event.detail === 0) scroller.current?.focus({ preventScroll: true });
                jumpToLatest();
              }}>
              <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M10 4v12m-5-5 5 5 5-5" />
              </svg>
            </button>
          </div> : null}
        </div>

        <div className="rc-dock rc-chat-column">
          <PendingPrompts locale={locale} controller={controller} pending={state.pending} answeredElsewhere={state.answeredElsewhere} disabled={!live} />
          {!approval ? (
            <>
              <Composer
                sessionId={sessionId}
                locale={locale}
                speech={botId && botName ? (insert, room, audioBusy) => <WebSpeechTools
                  key={JSON.stringify([hostId, sessionId, botId, controller.imageEpoch])}
                  insert={insert} room={room} disabled={!live || audioBusy} locale={locale} name={botName}
                  raw={connection.transport === 'webrtc' ? controller.liveVoice : undefined}
                  call={remoteBotVoice(controller, () => client.botOfThread(sessionId) === botId, running, locale)} /> : undefined}
                running={running}
                disabled={!live}
                fileActions={connection.transport === 'webrtc' ? (
                  <Files key={sessionId} client={client} session={sessionId} locale={locale} disabled={!live}
                    attachmentLimitReached={attachments.length >= 4}
                    onAttach={(file) => setAttachments((current) => current.some((entry) => entry.ref === file.ref)
                      ? current.map((entry) => entry.ref === file.ref ? file : entry)
                      : current.length < 4 ? [...current, file] : current)} />
                ) : null}
                files={attachments}
                onRemoveFile={(ref) => setAttachments((current) => current.filter((file) => file.ref !== ref))}
                controls={<Controls locale={locale} client={client} controller={controller} controls={state.controls} disabled={!live} />}
                onSend={(text, images) => {
                  setSendFailure(null);
                  try {
                    void controller.sendPrompt(text, images, running ? [] : attachments.map((file) => file.ref));
                    if (!running) setAttachments([]);
                    jumpToLatest();
                    return true;
                  } catch {
                    setSendFailure(controller);
                    return false;
                  }
                }}
                onStop={() => void controller.cancelTurn().catch(() => undefined)}
              />
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export function TransportBadge({ locale, transport }: { locale: Locale; transport: ConnectionState['transport'] }) {
  if (transport === undefined) return null;
  const direct = transport === 'webrtc';
  return (
    <span className={`rc-badge ${direct ? 'rc-badge-direct' : 'rc-badge-tunnel'}`} title={t(locale, direct ? 'directHelp' : 'tunnelHelp')}>
      {t(locale, direct ? 'directBadge' : 'tunnelBadge')}
    </span>
  );
}

function RemoteNoticePreview({ uid, client, sessionId, target, hostId, live, locale, deviceName, onReturn }: {
  uid?: string; client: RemoteClient; sessionId: string; target: InboxNoticeTarget; hostId?: string; live: boolean;
  locale: Locale; deviceName: string; onReturn(): void;
}) {
  const tr = useTeamsText(locale);
  const request = useMemo(() => ({ client, sessionId, target: { ...target }, hostId, live }),
    [client, sessionId, target.through, target.key, target.generation, target.kind, target.noticeId, hostId, live]);
  const [result, setResult] = useState<{ request: typeof request; body: Transcript | null; status?: string }>();
  useEffect(() => {
    let active = true;
    if (!request.live) return;
    const load = async () => {
      const { client, sessionId, target, hostId } = request;
      if (!target.key || !hostId || !Number.isSafeInteger(target.generation)) throw new Error('TARGET_UNAVAILABLE');
      const [{ auth }, { webInboxRequest }] = await Promise.all([import('../app/firebase'), import('../inbox/session')]);
      const user = auth.currentUser;
      if (!user) throw new Error('SIGN_IN_REQUIRED');
      const inbox = webInboxRequest(user);
      const stillAuthorized = () => active && auth.currentUser?.uid === user.uid;
      const { item } = await inbox<{ item: InboxItem }>({ action: 'get', key: target.key, generation: target.generation });
      if (!stillAuthorized() || item.ref.kind !== 'assistant' || item.ref.conversationId !== sessionId ||
        item.key !== target.key || item.ref.generation !== target.generation || item.remoteHostId !== hostId)
        throw new Error('SOURCE_ACCESS_REQUIRED');
      let kind = target.kind;
      if (target.noticeId) {
        const { item: notice } = await inbox<{ item: InboxNotice }>({ action: 'notice', id: target.noticeId });
        if (!stillAuthorized() || notice.id !== target.noticeId || notice.key !== target.key ||
          notice.generation !== target.generation || notice.through !== target.through || notice.kind !== kind)
          throw new Error('TARGET_UNAVAILABLE');
        kind = notice.kind;
      }
      if (kind === 'approval' || kind === 'input' || kind === 'failure') return { body: null, status: kind };
      if (kind !== 'completion' || target.through < 1) throw new Error('TARGET_UNAVAILABLE');
      const preview = await client.activityPreview(sessionId, target.through);
      if (!stillAuthorized() || !preview.available || !preview.messages.length) throw new Error('TARGET_UNAVAILABLE');
      return { body: new TranscriptBuilder(preview.messages).snapshot() };
    };
    void load().then(value => { if (active) setResult({ request, ...value }); })
      .catch(() => { if (active) setResult({ request, body: null }); });
    return () => { active = false; };
  }, [request]);
  const value = result?.request === request ? result : undefined;
  const status = value?.status === 'approval' ? tr('teams_task_waiting_approval')
    : value?.status === 'input' ? tr('teams_task_waiting')
    : value?.status === 'failure' ? tr('inbox_preview_task_failed') : undefined;
  return <section className="rc-session"><header className="rc-session-head"><h1>{tr('inbox_notice')}</h1></header>
    {value?.body ? <TranscriptView uid={uid} locale={locale} transcript={value.body} running={false} deviceName={deviceName} fetchImage={client.session(sessionId).fetchImage} />
      : status ? <p>{status}</p>
      : value ? <p role="alert">{tr('inbox_notice_unavailable')}</p>
      : <p role="status">{tr('inbox_notice_loading')}</p>}
    <button type="button" onClick={onReturn}>{tr('tw_panel_back_chat')}</button>
  </section>;
}
