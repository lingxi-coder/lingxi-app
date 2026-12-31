import { AssistantActions, ResponseReactionScope } from '../../../../../packages/chat-ui/AssistantActions';
import { recordResponseFeedback, responseTime } from '../responseFeedback';
import { teamsFeatures } from '../../../../../packages/teams/releaseFeatures.js';
import { wantsDataTools } from './dataIntent';
import { useWebAudio } from './WebAudio';
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react';
import type { ChatEvent, VaultProvider } from '../../../../../packages/llm-vault/contracts';
import { ComposerActionIcon, ComposerEditor, ComposerSurface, ComposerToolbar } from '../../../../../packages/chat-ui/ComposerSurface';
import { sendsOnEnter } from '../../../../../packages/teams/compose';
import { PersonalDatasetPicker } from '../../../../../packages/teams/PersonalDatasetPicker';
import type { TeamsApi } from '../../../../../packages/teams/index';
import { ShareLinkButton } from '../../../../../packages/teams/ShareLinkButton';
import type { ChatTarget } from '../../app/router';
import { IconRefresh, IconSliders, IconTrash } from '../../components/Icons';
import { Markdown } from '../../remote/markdown';
import { LlmError, type DatasetAttachment, type DatasetTurn, type DatasetTurnRequest, type LlmClient } from './client';
import { DatasetTurnControls } from './DatasetTurnControls';
import { errorText } from './errors';
import { contextOf, newId, recoverableHistory, titleOf, type AgentChat, type AgentChatSummary, type AgentHistory, type AgentMessage } from './history';
import type { ModelServices, Providers } from './modelServices';
import { ProviderSettings } from './ProviderSettings';
import { agentShareLink } from './share';

export interface AgentHostProps {
  uid: string;
  name: string;
  locale: string;
  target: ChatTarget;
  client: LlmClient;
  datasetApi?: Pick<TeamsApi, 'datasets'>;
  history: AgentHistory;
  /** The account's model services, loaded once per page (`useModelServices`) so moving between panes does not refetch them. */
  models: ModelServices;
  onAgentChats(chats: AgentChatSummary[]): void;
  open(target: ChatTarget, replace?: boolean): void;
  /** A prompt to put in the composer of a new chat (a shared `new` link); never sent by itself. */
  initialPrompt?: string;
  /** The composer took `initialPrompt`: it is not offered again when the pane comes back. */
  onPromptTaken?(): void;
  /** Schedules a render of streamed text; tests pass a synchronous one. */
  frame?(callback: () => void): void;
}

interface Choice { providerId: string; model: string }
const choiceKey = (uid: string) => `lingxi.agent.model.${uid}`;
const readChoice = (uid: string): Choice | undefined => { try { const value = JSON.parse(localStorage.getItem(choiceKey(uid)) ?? 'null'); return value?.providerId && value?.model ? value : undefined; } catch { return undefined; } };
const writeChoice = (uid: string, choice: Choice) => { try { localStorage.setItem(choiceKey(uid), JSON.stringify(choice)); } catch { /* per-browser convenience only */ } };
const modelsOf = (provider: VaultProvider) => provider.models.length ? provider.models : provider.defaultModel ? [{ id: provider.defaultModel }] : [];
/** `wanted` when the provider still offers it, else its default model, else its first. */
const modelOf = (provider: VaultProvider, wanted?: string) => {
  const models = modelsOf(provider);
  return (models.find(model => model.id === wanted) ?? models.find(model => model.id === provider.defaultModel) ?? models[0])!.id;
};
const defaultFrame = (callback: () => void) => { if (typeof requestAnimationFrame === 'function') requestAnimationFrame(callback); else setTimeout(callback, 16); };

/** The Agent side of the Chat workspace: model settings, the new-chat home and saved Agent chats. */
export function AgentHost(props: AgentHostProps) {
  const { uid, client, onAgentChats, locale, models } = props;
  const history = recoverableHistory(props.history);
  const { providers, load } = models;
  const refreshChats = useCallback(() => { void history.list(uid).then(list => onAgentChats(list), () => undefined); }, [history, uid, onAgentChats]);
  useEffect(refreshChats, [refreshChats]);
  const [dialog, setDialog] = useState(false);

  const list = providers.state === 'ready' ? providers.list : [];
  const settings = (onClose?: () => void) => <ProviderSettings locale={locale} client={client} providers={list} onClose={onClose}
    status={providers.state} retry={load} onChanged={models.saved} />;

  if (props.target.kind === 'providers') return <div className="agent-pane agent-pane-settings">{settings()}</div>;
  return <>
    <AgentPane {...props} history={history} providers={providers} onRetryProviders={load} onSetup={() => setDialog(true)} onSaved={refreshChats} />
    {dialog ? <SettingsDialog title={locale === 'zh' ? '模型服务' : 'Model services'} onClose={() => setDialog(false)}>{settings(() => setDialog(false))}</SettingsDialog> : null}
  </>;
}

interface PaneProps extends AgentHostProps { history: ReturnType<typeof recoverableHistory>; providers: Providers; onRetryProviders(): void; onSetup(): void; onSaved(): void }

/**
 * The model settings as a modal on the native `<dialog>`: focus moves in and stays inside, Escape or a click outside the
 * panel closes it, and focus goes back to what opened it.
 */
function SettingsDialog({ title, onClose, children }: { title: string; onClose(): void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null), id = useId();
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (typeof node.showModal === 'function') { if (!node.open) node.showModal(); } else node.setAttribute('open', '');
    node.querySelector<HTMLElement>('button, input, select, textarea')?.focus();
    return () => { if (node.open && typeof node.close === 'function') node.close(); opener?.focus(); };
  }, []);
  return <dialog ref={ref} className="agent-dialog" aria-labelledby={id}
    onCancel={event => {
      if (event.target !== event.currentTarget) return;
      event.preventDefault();
      close.current();
    }}
    onClick={event => { if (event.target === event.currentTarget) close.current(); }}>
    <h2 id={id} className="sr-only">{title}</h2>
    {children}
  </dialog>;
}

/** An answer's Markdown, parsed again only when its text changes, not on every streamed frame of a later answer. */
const AnswerText = memo(function AnswerText({ text }: { text: string }) { return <Markdown text={text} />; });

const HISTORY_BATCH = 60;

function isFinalAnswer(message: AgentMessage, next?: AgentMessage) {
  return next?.role !== 'assistant' && !message.error && !message.stopped
    && !message.datasetTurn?.pending && !!message.content.trim();
}

// Only the live answer subscribes. Completed rows and composer state remain untouched
// until the answer settles, even if a new chunk arrives in every frame.
function createLiveAnswer(answer: AgentMessage) {
  let message = answer;
  const listeners = new Set<() => void>();
  return {
    id: answer.id,
    read: () => message,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    paint(next: AgentMessage) {
      message = next;
      for (const listener of listeners) listener();
    },
  };
}

function LiveAnswer({ source, zh }: { source: ReturnType<typeof createLiveAnswer>; zh: boolean }) {
  const message = useSyncExternalStore(source.subscribe, source.read, source.read);
  return <li className="agent-answer">
    {message.reasoning && <details className="agent-reasoning" open={!message.content}>
      <summary>{message.content ? (zh ? '思考过程' : 'Thought process') : (zh ? '思考中…' : 'Thinking…')}</summary>
      <p>{message.reasoning}</p>
    </details>}
    {message.content ? <AnswerText text={message.content} /> : !message.reasoning &&
      <span className="agent-typing" aria-label={zh ? '正在回答' : 'Answering'}><i /><i /><i /></span>}
  </li>;
}

function AgentPane({ uid, name, locale, target, client, datasetApi, history, open, initialPrompt, onPromptTaken, providers, onRetryProviders, onSetup, onSaved, frame = defaultFrame }: PaneProps) {
  const zh = locale === 'zh';
  const t = (en: string, cn: string) => zh ? cn : en;
  const chatId = target.kind === 'agent' ? target.id : undefined;
  const [chat, setChat] = useState<AgentChat>();
  const [missing, setMissing] = useState(false);
  const [draft, setDraft] = useState(initialPrompt ?? '');
  const [streaming, setStreaming] = useState<AbortController>();
  const [useData, setUseData] = useState(false);
  const [attachment, setAttachment] = useState<DatasetAttachment>();
  const [dataProgress, setDataProgress] = useState<{ id: string; turn?: DatasetTurn; error?: string }>();
  const dataAnswer = chat?.messages.at(-1);
  const pendingData = client.datasetTurn && dataAnswer?.datasetTurn?.pending ? dataAnswer : undefined;
  const [choice, setChoice] = useState<Choice | undefined>(() => readChoice(uid));
  const chatRef = useRef<AgentChat>();
  const [deleting, setDeleting] = useState<string>();
  const [deleteError, setDeleteError] = useState<string>();
  const [retrying, setRetrying] = useState<string>();
  const unsaved = useSyncExternalStore(history.subscribe, () => !!chat && history.unsaved(uid, chat.id), () => false);
  const deletingChat = !!chat && deleting === chat.id;
  const scroller = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const [liveAnswer, setLiveAnswer] = useState<ReturnType<typeof createLiveAnswer>>();
  const [historyWindow, setHistoryWindow] = useState<{ id: string; count: number }>();
  const beforeExpand = useRef<{ node: HTMLDivElement; top: number; height: number }>();
  useLayoutEffect(() => {
    const prior = beforeExpand.current;
    if (prior && scroller.current === prior.node) prior.node.scrollTop = prior.top + prior.node.scrollHeight - prior.height;
    beforeExpand.current = undefined;
  }, [historyWindow]);
  const showEarlier = () => {
    if (!chat) return;
    const node = scroller.current;
    if (node) beforeExpand.current = { node, top: node.scrollTop, height: node.scrollHeight };
    setHistoryWindow(old => ({ id: chat.id, count: (old?.id === chat.id ? old.count : HISTORY_BATCH) + HISTORY_BATCH }));
  };

  // Opening another chat stops any answer still streaming and loads that chat. The chat being streamed into keeps its
  // state when its own URL takes over from /chat.
  const live = useRef<AbortController>();
  const active = useRef(false);
  useLayoutEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  useEffect(() => {
    if (chatId && chatRef.current?.id === chatId) return;
    live.current?.abort();
    setHistoryWindow(undefined);
    setAttachment(undefined);
    if (!chatId) { chatRef.current = undefined; setChat(undefined); setMissing(false); return; }
    let current = true;
    chatRef.current = undefined;
    setChat(undefined);
    setMissing(false);
    void history.get(uid, chatId).then(found => { if (!current) return; chatRef.current = found; setChat(found); setMissing(!found); }, () => { if (current) setMissing(true); });
    return () => { current = false; };
  }, [chatId, uid, history]);
  useEffect(() => () => live.current?.abort(), []);
  useEffect(() => {
    if (!initialPrompt) return;
    setDraft(initialPrompt); editor.current?.focus(); onPromptTaken?.();
  // Taken once, when it arrives.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialPrompt]);

  const usable = useMemo(() => providers.state === 'ready' ? providers.list.filter(provider => provider.webUsable && modelsOf(provider).length) : [], [providers]);
  const selected = useMemo(() => {
    const wanted = chat?.providerId && chat.model ? { providerId: chat.providerId, model: chat.model } : choice;
    const provider = usable.find(p => p.id === wanted?.providerId) ?? usable[0];
    return provider ? { provider, model: modelOf(provider, provider.id === wanted?.providerId ? wanted.model : undefined) } : undefined;
  }, [usable, chat?.providerId, chat?.model, choice]);

  const voice = useWebAudio({
    uid, locale, client, scope: JSON.stringify([chatId, selected?.model]),
    providers: providers.state === 'ready' ? providers.list : [], active: selected?.provider.id,
    refresh: onRetryProviders, configure: onSetup,
    insert: text => { setDraft(current => current ? current + ' ' + text : text); editor.current?.focus(); },
  });
  const persist = async (next: AgentChat) => {
    // The history retains failed writes for the sidebar and the retry action.
    try { await history.put(next); } catch { /* reported through history.unsaved */ }
    onSaved();
  };
  const update = (next: AgentChat) => { chatRef.current = next; setChat(next); };
  useEffect(() => { scroller.current?.scrollTo?.({ top: scroller.current.scrollHeight }); }, [chat?.id, chat?.messages.length]);

  const run = async (base: AgentChat, pick: { provider: VaultProvider; model: string }) => {
    const answer: AgentMessage = { id: newId(), role: 'assistant', content: '', model: pick.model, at: Date.now() };
    let current: AgentChat = { ...base, providerId: pick.provider.id, model: pick.model, updatedAt: Date.now(), messages: [...base.messages, answer] };
    update(current);
    void persist(current);
    const controller = new AbortController();
    live.current = controller;
    setStreaming(controller);
    const source = createLiveAnswer(answer);
    setLiveAnswer(source);
    let content = '', reasoning = '', scheduled = false, finished = false, ended: Partial<AgentMessage> = {};
    const snapshot = () => ({ ...answer, content, ...(reasoning ? { reasoning } : {}), ...ended });
    const paint = () => {
      scheduled = false;
      if (!finished) source.paint(snapshot());
    };
    const onEvent = (event: ChatEvent) => {
      if (finished) return;
      if (event.type === 'delta') content += event.text;
      else if (event.type === 'reasoning') reasoning += event.text;
      else return;
      if (!scheduled) { scheduled = true; frame(paint); }
    };
    // Finalize before queueing a deletion, even for a transport that ignores abort.
    const finish = () => {
      if (finished) return;
      finished = true;
      controller.signal.removeEventListener('abort', stop);
      const shown = chatRef.current?.id === current.id ? chatRef.current : undefined;
      current = { ...current, ...(shown ? { providerId: shown.providerId, model: shown.model } : {}),
        updatedAt: Date.now(), messages: [...base.messages, snapshot()] };
      if (shown?.messages.at(-1)?.id === answer.id) update(current);
      setLiveAnswer(active => active === source ? undefined : active);
      setStreaming(active => active === controller ? undefined : active);
      void persist(current);
    };
    const stop = () => { ended = { stopped: true }; finish(); };
    controller.signal.addEventListener('abort', stop, { once: true });
    try {
      const last = await client.streamChat({ providerId: pick.provider.id, model: pick.model, messages: contextOf(base.messages) }, onEvent, controller.signal);
      if (last.type === 'error') ended = { error: last.code };
    } catch (error) {
      ended = { error: error instanceof LlmError ? error.code : 'NETWORK' };
    }
    finish();
  };

  const requestDataTurn = async (base: AgentChat, answer: AgentMessage, request: DatasetTurnRequest) => {
    if (deletingChat || !client.datasetTurn || !answer.datasetTurn || !answer.model) return;
    const controller = new AbortController();
    live.current = controller;
    setStreaming(controller);
    setDataProgress({ id: answer.id });
    const start: DatasetTurnRequest = { action: 'start', id: answer.id, chat: {
      providerId: answer.datasetTurn.providerId, model: answer.model,
      messages: contextOf(base.messages.slice(0, -1)),
    }, attachment: answer.datasetTurn.attachment };
    try {
      let turn: DatasetTurn;
      try { turn = await client.datasetTurn(request, controller.signal); }
      catch (error) {
        if (request.action !== 'get' || !(error instanceof LlmError) || error.code !== 'AGENT_TURN_GONE') throw error;
        turn = await client.datasetTurn(start, controller.signal);
      }
      if (request.action === 'get' && ['generating', 'executing'].includes(turn.state)) {
        turn = await client.datasetTurn({ action: 'advance', id: answer.id }, controller.signal);
      }
      // Catalog discovery and query can be consecutive tool rounds. Stop at
      // the first approval, or when the server needs an explicit resume.
      for (let round = 0; round < 6 && turn.state === 'ready' && !controller.signal.aborted; round++) {
        turn = await client.datasetTurn({ action: 'advance', id: answer.id }, controller.signal);
      }
      if (controller.signal.aborted) return;
      if (chatRef.current?.id === base.id) setDataProgress({ id: answer.id, turn });
      if (['done', 'denied', 'cancelled', 'failed'].includes(turn.state)) {
        const latest = chatRef.current?.id === base.id ? chatRef.current : base;
        const finished = { ...latest, updatedAt: Date.now(), messages: latest.messages.map(message => message.id !== answer.id ? message : {
          ...message, content: turn.answer, datasetTurn: { ...answer.datasetTurn!, pending: false },
          ...(turn.state === 'failed' ? { error: turn.code } : {}),
          ...(['denied', 'cancelled'].includes(turn.state) ? { stopped: true } : {}),
        }) };
        if (chatRef.current?.id === base.id) update(finished);
        void persist(finished);
      }
    } catch (error) {
      if (!controller.signal.aborted && chatRef.current?.id === base.id) {
        const code = error instanceof LlmError ? error.code : 'NETWORK';
        if (code === 'AGENT_TURN_GONE' || code === 'NOT_FOUND') {
          const latest = chatRef.current;
          const finished = { ...latest, messages: latest.messages.map(message => message.id !== answer.id ? message : {
            ...message, error: code, datasetTurn: { ...answer.datasetTurn!, pending: false },
          }) };
          update(finished);
          void persist(finished);
        } else setDataProgress({ id: answer.id, error: code });
      }
    } finally {
      setStreaming(current => current === controller ? undefined : current);
    }
  };

  const startDataTurn = (base: AgentChat, pick: { provider: VaultProvider; model: string }) => {
    const dataset = base.messages.at(-1)?.datasetAttachment;
    const answer: AgentMessage = { id: crypto.randomUUID(), role: 'assistant', content: '', model: pick.model,
      at: Date.now(), datasetTurn: { providerId: pick.provider.id, pending: true, attachment: dataset } };
    const next = { ...base, providerId: pick.provider.id, model: pick.model, updatedAt: answer.at, messages: [...base.messages, answer] };
    update(next);
    const request: DatasetTurnRequest = { action: 'start', id: answer.id,
      chat: { providerId: pick.provider.id, model: pick.model, messages: contextOf(base.messages) }, attachment: dataset };
    void persist(next);
    void requestDataTurn(next, answer, request);
  };

  const send = () => {
    const text = draft.trim();
    if (deletingChat || !text || streaming || pendingData) return;
    // Until the services have loaded there is nothing to choose from yet; a failed load shows its own card and retry.
    if (!selected) { if (providers.state === 'ready') onSetup(); return; }
    const now = Date.now(), message: AgentMessage = { id: newId(), role: 'user', content: text, at: now,
      ...(attachment ? { datasetAttachment: attachment } : {}) };
    const base: AgentChat = chat ? { ...chat, messages: [...chat.messages, message] }
      : { uid, id: newId(), title: titleOf(text), createdAt: now, updatedAt: now, messages: [message] };
    setDraft('');
    setAttachment(undefined);
    chatRef.current = base;
    if (!chat) open({ kind: 'agent', id: base.id }, true);
    const conversational = !teamsFeatures.datasetManagement && wantsDataTools(text, !!dataAnswer?.datasetTurn);
    if ((useData || attachment || conversational) && client.datasetTurn) startDataTurn(base, selected);
    else void run(base, selected);
  };
  const retry = () => {
    const last = chat?.messages.at(-1);
    if (deletingChat || !chat || streaming || pendingData || !selected || last?.role !== 'assistant') return;
    const base = { ...chat, messages: chat.messages.slice(0, -1) };
    if (last.datasetTurn && client.datasetTurn) startDataTurn(base, selected);
    else void run(base, selected);
  };
  const remove = async () => {
    if (!chat || deleting) return;
    setDeleting(chat.id);
    setDeleteError(undefined);
    streaming?.abort();
    try { await history.remove(uid, chat.id); }
    catch { setDeleteError(chat.id); return; }
    finally { setDeleting(undefined); }
    onSaved();
    if (active.current && chatRef.current?.id === chat.id) {
      chatRef.current = undefined;
      open({ kind: 'home' }, true);
    }
  };
  const pickModel = (value: string) => {
    if (deletingChat) return;
    if (value === '\u0000settings') { onSetup(); return; }
    const [providerId, model] = value.split('\n');
    if (!providerId || !model) return;
    const next = { providerId, model };
    setChoice(next); writeChoice(uid, next);
    if (chat) { const changed = { ...chat, providerId, model }; update(changed); void persist(changed); }
  };
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (sendsOnEnter({ key: event.key, shiftKey: event.shiftKey, isComposing: event.nativeEvent.isComposing, keyCode: event.keyCode })) { event.preventDefault(); send(); }
  };

  const composer = <ComposerSurface className="agent-composer">
    {voice.notice}
    <ComposerEditor>
      <textarea ref={editor} className="composer-editor-control" value={draft} rows={2} aria-label={t('Message', '消息')}
        placeholder={selected ? t('Ask anything', '给灵犀发送消息') : t('Connect a model service to start', '连接模型服务后即可开始')}
        onChange={event => setDraft(event.target.value)} onKeyDown={onKey} />
    </ComposerEditor>
    <ComposerToolbar>
      {usable.length ? <label className="agent-model-chip">
        <span className="sr-only">{t('Model', '模型')}</span>
        <select disabled={deletingChat} value={selected ? `${selected.provider.id}\n${selected.model}` : ''} onChange={event => pickModel(event.target.value)}>
          {usable.map(provider => <optgroup key={provider.id} label={provider.label}>
            {modelsOf(provider).map(model => <option key={model.id} value={`${provider.id}\n${model.id}`}>{model.name ?? model.id}</option>)}
          </optgroup>)}
          <option value={'\u0000settings'}>{t('Manage model services…', '管理模型服务…')}</option>
        </select>
      </label> : providers.state === 'ready' ? <button type="button" className="agent-model-chip agent-model-setup" onClick={onSetup}><IconSliders width={15} height={15} />{t('Set up a model', '配置模型')}</button>
        : providers.state === 'loading' ? <span className="agent-model-chip agent-model-loading" role="status">{t('Loading models…', '正在加载模型…')}</span> : null}
      {teamsFeatures.datasetManagement && client.datasetTurn ? <button type="button" className="chat-button chat-button-quiet" aria-pressed={useData}
        disabled={!!streaming || !!pendingData} onClick={() => setUseData(current => !current)}>{t('Dataset', '数据集')}</button> : null}
      {teamsFeatures.datasetManagement && client.datasetTurn && datasetApi?.datasets && <PersonalDatasetPicker api={datasetApi} locale={locale}
        disabled={!!streaming || !!pendingData} onPick={setAttachment} />}
      {attachment && <button type="button" className="chat-button chat-button-quiet agent-attachment" title={attachment.dataset}
        aria-label={t('Remove attached Dataset ', '移除已添加的数据集 ') + attachment.dataset}
        onClick={() => setAttachment(undefined)}>
        <span>{attachment.dataset}</span> ×
      </button>}
      {voice.controls}
      {streaming
        ? <button type="button" className="agent-send agent-stop" aria-label={t('Stop', '停止')} onClick={() => streaming.abort()}><ComposerActionIcon action="stop" /></button>
        : <button type="button" className="agent-send" aria-label={t('Send', '发送')} disabled={deletingChat || !draft.trim() || !!pendingData || providers.state !== 'ready'} onClick={send}><ComposerActionIcon action="send" /></button>}
    </ComposerToolbar>
  </ComposerSurface>;

  const noProvider = providers.state === 'ready' && !usable.length;
  const setupCard = noProvider ? <div className="agent-setup-card">
    <div><strong>{t('Connect a model service to start chatting', '连接一个模型服务，即可开始对话')}</strong>
      <p>{t('Use your own key for DeepSeek, Kimi, Qwen, OpenAI, Claude, Gemini and more. Keys you saved in the desktop app with sync turned on appear here.', '使用你自己的 DeepSeek、Kimi、通义千问、OpenAI、Claude、Gemini 等服务的 key。桌面端开启同步后保存的 key 也会出现在这里。')}</p></div>
    <button type="button" className="chat-button" onClick={onSetup}>{t('Set up a model', '配置模型')}</button>
  </div> : providers.state === 'error' ? <div className="agent-setup-card" role="alert">
    <div><strong>{t('Model services could not be loaded', '模型服务暂时无法加载')}</strong><p>{errorText(providers.code, zh)}</p></div>
    <button type="button" className="chat-button chat-button-quiet" onClick={onRetryProviders}>{t('Try again', '重试')}</button>
  </div> : null;

  if (!missing && chatId && !chat) return <div className="chat-notice" role="status">{t('Loading chat…', '正在加载对话…')}</div>;
  if (missing) return <div className="chat-notice">
    <h2>{t('This chat is not in this browser', '这个对话不在当前浏览器中')}</h2>
    <p>{t('Agent chats are kept in the browser they were made in.', 'Agent 对话只保存在创建它的浏览器里。')}</p>
    <button type="button" className="chat-button" onClick={() => open({ kind: 'home' }, true)}>{t('New chat', '开启新对话')}</button>
  </div>;

  if (!chat) return <div className="agent-pane agent-home">
    <div className="agent-home-inner">
      <h2>{t(`What's on your mind, ${name}?`, `${name}，今天想聊点什么？`)}</h2>
      <p className="agent-home-sub">{t('Chat with a model, or pick a team, friend or Bot on the left.', '和模型聊聊，或者从左侧选择团队、好友和 Bot 的对话。')}</p>
      {setupCard}
      {composer}
      {!history.persistent ? <p className="agent-footnote">{t('This browser cannot keep chats; they are gone when the page closes.', '当前浏览器无法保存对话，关闭页面后对话会消失。')}</p> : null}
    </div>
  </div>;

  const last = chat.messages.at(-1);
  const visibleCount = historyWindow?.id === chat.id ? historyWindow.count : HISTORY_BATCH;
  const branchDisabled = deletingChat || !!streaming || !!pendingData || chat.uid !== uid;
  const branch = (message: AgentMessage) => {
    const index = chat.messages.indexOf(message);
    if (branchDisabled || index < 0) return;
    const now = Date.now();
    const next: AgentChat = {
      uid, id: newId(), title: titleOf(t('Branch · ', '分支 · ') + chat.title),
      providerId: chat.providerId, model: chat.model, createdAt: now, updatedAt: now,
      messages: chat.messages.slice(0, index + 1),
    };
    // Opening the new chat reads through the same per-chat write queue, including failed saves.
    void persist(next);
    open({ kind: 'agent', id: next.id });
  };
  const retryAction = { label: t('Retry', '重新回答'), icon: 'retry' as const, onSelect: retry, disabled: !selected || deletingChat };
  return <div className="agent-pane">
    <header className="agent-head">
      <h2>{chat.title || t('New chat', '新对话')}</h2>
      <div className="agent-head-actions">
      <ShareQuestion chat={chat} locale={locale} />
      <button type="button" disabled={!!deleting} className="chat-icon-button" aria-label={t('Delete this chat', '删除这个对话')} onClick={() => void remove()}><IconTrash width={16} height={16} /></button>
      </div>
    </header>
    {deleteError === chat.id && <div className="agent-setup-card" role="alert">
      <span>{t('Could not delete this chat.', '删除对话失败。')}</span>
      <button type="button" className="chat-button" disabled={!!deleting} onClick={() => void remove()}>{t('Retry delete', '重试删除')}</button>
    </div>}
    {unsaved && <div className="agent-setup-card" role="alert">
      <span>{t('This chat could not be saved. Copy it before leaving this page.', '对话保存失败。离开页面前请复制保留。')}</span>
      <button type="button" className="chat-button" disabled={deletingChat || !!retrying} onClick={() => {
        setRetrying(chat.id);
        void history.retry(uid, chat.id).then(onSaved, () => undefined).finally(() => setRetrying(undefined));
      }}>{t('Retry save', '重试保存')}</button>
    </div>}
    <div className="agent-scroll" ref={scroller}>
      {chat.messages.length > visibleCount && <button type="button" className="chat-button chat-button-quiet"
        onClick={showEarlier}>{t('Show earlier messages', '加载更早的消息')}</button>}
      <ResponseReactionScope key={JSON.stringify([uid, chat.id])}><ol className="agent-transcript" aria-live="polite">
        {chat.messages.slice(-visibleCount).map((message, index, visible) => message.id === liveAnswer?.id
          ? <LiveAnswer key={message.id} source={liveAnswer} zh={zh} />
          : message.role === 'user'
          ? <li key={message.id} className="agent-user"><div className="agent-bubble">
            {message.content}
            {message.datasetAttachment && <div><small>{t('Dataset ', '数据集 ')}{message.datasetAttachment.dataset}</small></div>}
          </div></li>
          : <li key={message.id} className="agent-answer" tabIndex={-1}>
            {message.reasoning ? <details className="agent-reasoning" open={!!streaming && message === last && !message.content}>
              <summary>{streaming && message === last && !message.content ? t('Thinking…', '思考中…') : t('Thought process', '思考过程')}</summary>
              <p>{message.reasoning}</p>
            </details> : null}
            {message.content ? <AnswerText text={message.content} /> : streaming && message === last && !message.reasoning ? <span className="agent-typing" aria-label={t('Answering', '正在回答')}><i /><i /><i /></span> : null}
            {message.error ? <p className="agent-status agent-status-error" role="alert">{errorText(message.error, zh)}</p> : null}
            {message.stopped ? <p className="agent-stopped">{t('Stopped', '已停止')}</p> : null}
            {!(streaming && message === last) && (isFinalAnswer(message, visible[index + 1]) ? (
              <AssistantActions messageKey={message.id} text={message.content} locale={locale}
                time={responseTime(message.at, locale)} model={message.model}
                onFeedback={reaction => void recordResponseFeedback(uid, reaction)}
                speech={voice.readAction(message.id, message.content)}
                more={[
                  { label: t('Branch in new chat', '在新对话中创建分支'), icon: 'branch', onSelect: () => branch(message), disabled: branchDisabled },
                  ...(message === last && !pendingData ? [retryAction] : []),
                ]} />
            ) : message === last && !pendingData ? (
              <button type="button" className="chat-icon-button" aria-label={retryAction.label} onClick={retryAction.onSelect}
                disabled={retryAction.disabled}><IconRefresh width={15} height={15} /></button>
            ) : null)}
          </li>)}
      </ol></ResponseReactionScope>
    </div>
    <div className="agent-dock">{setupCard}
      {pendingData && client.datasetTurn ? <DatasetTurnControls zh={zh} id={pendingData.id} busy={!!streaming}
        progress={dataProgress?.id === pendingData.id ? dataProgress : undefined}
        onRequest={request => void requestDataTurn(chat, pendingData, request)} /> : null}
      {composer}<p className="agent-footnote">{t('Answers come from the model you chose and may be wrong.', '回答由你选择的模型生成，可能有误。')}</p></div>
  </div>;
}

/** Shares the chat's first question as a link that opens a new chat with it in the composer; the answers stay in this browser. */
function ShareQuestion({ chat, locale }: { chat: AgentChat; locale: string }) {
  const link = agentShareLink(chat);
  if (!link) return null;
  return <ShareLinkButton link={link} title={chat.title} locale={locale}
    note={locale === 'zh' ? '只包含第一个问题，不含回答' : 'the first question only, without answers'} />;
}
