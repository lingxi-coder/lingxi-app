import './BotDetail.css';
import { BotDesktop } from './BotDesktop';
import { BotMarketPanel } from './BotMarketPanel';
import { Dialog } from '../../../../../packages/teams/ui';
import { lazy, Suspense, useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import type { BotUi, BotsApi } from '../../shared/bots';
import { tr } from '../i18n/locale';
import { botDraftProblems, botPeers, hasBotDraftProblems, sameFolders } from '../bridge/botForm';
import { BotEditorController, botEditorDirty, type BotEditorState } from '../bridge/botEditor';
import type { BotLeaveGuard } from '../bridge/botLeaveGuard';
import { BotMemoryController } from '../bridge/botMemory';
import { BotRoutinesController, routineScopeOf } from '../bridge/botRoutines';
import { BotSkillsController } from '../bridge/botSkills';
import { BotTasksController, type BotTasksState } from '../bridge/botTasks';
import { requestsOfBot, type BotWorkspaceRequestsController } from '../bridge/botWorkspaceRequests';
import { removeBot, startBotChat, type BotActivity } from '../bridge/botSession';
import { botRemoteAvailability, useRemoteControl } from '../bridge/remoteControl';
import { sandboxOf, type BotsController } from '../bridge/botsStore';
import type { UseBridge } from '../bridge/bridgeTypes';
import { AgentAvatar } from './AgentAvatar';
import { Icon as SettingsIcon } from './Icon';
import { rovingIndex } from './rovingIndex';
import { BotMemoryPanel, BotRoutinesPanel, BotSkillsPanel, BotTasksPanel, BotWorkspaceRequestsPanel } from './BotPanels';
import {
  BotAcceptField,
  BotConfirm,
  BotFoldersField,
  BotGeneralFields,
  BotPermissionField,
  BotPersonaField,
  BotRemoteField,
  BotSandboxField,
  useObservable,
  type ModelChoices,
} from './BotFields';
import { BotScopeTab } from './BotScopeField';
import { BotVoiceTab, type BotVoiceBridge } from './BotVoiceTab';
import { BotAutoReplyTab } from './BotAutoReplyField';

const ComputerUse = lazy(() => import('./settings/pages/ComputerUse').then(page => ({ default: page.ComputerUse })));

export type BotTab = 'routines' | 'tasks' | 'general' | 'persona' | 'memory' | 'skills' | 'folders' | 'permissions' | 'sandbox' | 'scope' | 'autoreply' | 'voice' | 'devices' | 'market';

const TABS: readonly BotTab[] = ['routines', 'tasks', 'general', 'persona', 'memory', 'skills', 'folders', 'devices', 'permissions', 'sandbox', 'scope', 'autoreply', 'voice', 'market'];
const TAB_ICONS: Record<BotTab, string> = {
  routines: 'clock', tasks: 'summary-list', general: 'sliders', persona: 'user', memory: 'brain',
  skills: 'bulb', devices: 'pointer', folders: 'folder', permissions: 'shieldCheck', sandbox: 'box', scope: 'plug', autoreply: 'chat', voice: 'waveform', market: 'archive',
};
/** The tabs whose fields are one draft, saved together. */
const DRAFT_TABS: ReadonlySet<BotTab> = new Set<BotTab>(['general', 'persona', 'skills', 'folders', 'permissions', 'sandbox', 'scope', 'autoreply', 'voice']);

function tabLabel(tab: BotTab): string {
  switch (tab) {
    case 'routines': return tr('bots_tab_routines');
    case 'devices': return tr('desktop_computer_title');
    case 'tasks': return tr('bots_tab_tasks');
    case 'general': return tr('bots_tab_general');
    case 'persona': return tr('bots_tab_persona');
    case 'memory': return tr('bots_tab_memory');
    case 'skills': return tr('bots_tab_skills');
    case 'folders': return tr('bots_tab_folders');
    case 'permissions': return tr('bots_tab_permissions');
    case 'sandbox': return tr('bots_tab_sandbox');
    case 'scope': return tr('bots_tab_scope');
    case 'voice': return tr('bots_tab_voice');
    case 'autoreply': return tr('bots_tab_autoreply');
    case 'market': return tr('bots_market_tab');
  }
}

/** Where saving the draft stands, with the way out of a conflict. */
export function BotSaveBar({ state, dirty, problems, onSave, onReload }: {
  state: Pick<BotEditorState, 'save'>;
  dirty: boolean;
  problems: boolean;
  onSave(): void;
  onReload(): void;
}) {
  const { save } = state;
  return <footer className="bots-savebar">
    <div className="bots-save-status">
      {save.kind === 'conflict' ? <p role="alert" className="bots-problem">{tr('bots_conflict')} <button type="button" onClick={onReload}>{tr('bots_reload')}</button></p> : null}
      {save.kind === 'failed' ? <p role="alert" className="bots-problem">{tr('bots_save_failed', save.message)}</p> : null}
      {save.kind === 'saving' ? <p role="status" className="bots-muted">{tr('bots_saving')}</p> : null}
      {save.kind === 'saved' ? <p role="status" className="bots-muted">{tr('bots_saved')}</p> : null}
      {dirty && (save.kind === 'idle' || save.kind === 'failed') ? <p role="status" className="bots-muted">{tr('bots_unsaved')}</p> : null}
    </div>
    <button type="button" data-variant="primary" disabled={!dirty || problems || save.kind === 'saving' || save.kind === 'conflict'} onClick={onSave}>
      {save.kind === 'saving' ? tr('bots_saving') : tr('common_save')}
    </button>
  </footer>;
}

/** What deleting the Bot does to the tasks it is in: the ones still going on are canceled. Nothing is said while that is not known, or when there are none. */
export function BotDeleteTasksNote({ state }: { state: Pick<BotTasksState, 'view' | 'error'> }) {
  const { view } = state;
  if (view !== undefined) {
    return view.active.received > 0 || view.active.sent > 0 ? <p className="bots-hint">{tr('bots_delete_tasks', view.active.received, view.active.sent)}</p> : null;
  }
  return state.error !== undefined ? <p className="bots-hint">{tr('bots_delete_tasks_unknown')}</p> : null;
}

/** What of the Scheduled page's data a Bot's routines panel reads. */
export type BotRoutinesBridge = Pick<UseBridge, 'scheduledScopes' | 'manageScheduled'>;

export function BotDetail({ botId, listed, api, bots, guard, activity, models, pickFolder, style, sessionLoading, routines: routinesBridge, requests, onClose, onOpenChat, onOpenTaskChat, onNewRoutine, onOpenRoutine, onDelete, deleteRequest, devices, sandboxRequest, voiceRequest }: {
  botId: string;
  /** The Bot as the list has it: its name is there to show before the Bot itself has been read. */
  listed: BotUi | undefined;
  api: BotsApi;
  bots: BotsController;
  /** Asked before the page lets go of edits that are not saved: by its Back button, and by whatever else takes the owner away from it. */
  guard: BotLeaveGuard;
  activity: BotActivity;
  models: ModelChoices;
  pickFolder(): Promise<{ path: string } | null>;
  style: CSSProperties;
  sessionLoading: boolean;
  routines: BotRoutinesBridge & BotVoiceBridge;
  /** The folders the Bots asked for and the owner has not answered; the page that lists the Bots reads them. */
  requests: BotWorkspaceRequestsController;
  onClose(): void;
  /** Show a new chat of this Bot in the chat view, in the folder `workspaceId` names (the Bot's own if it is absent). Rejects with the reason it could not start. Its earlier chats are listed in the sidebar. */
  onOpenChat(workspaceId?: string): Promise<void>;
  /** Show the chat that does a task, which is a chat of the Bot that was given the task: this one or another. Rejects with the reason it could not start. */
  onOpenTaskChat(botId: string, sessionId: string): Promise<void>;
  /** Go to the Scheduled page to make a task that runs as this Bot, in the scope the scheduler lists for it. */
  onNewRoutine(scopeId: string): void;
  /** Go to the Scheduled page to see one of this Bot's tasks. */
  onOpenRoutine(scopeId: string, jobId: string): void;
  onDelete(): Promise<void>;
  /** Each new number asks whether to delete the Bot, as the Delete button does: the sidebar's "Delete Bot…" leads here. */
  deleteRequest?: number;
  devices?: boolean;
  /** Each new number shows the Bot's sandbox settings: a chat that could not start for want of a sandbox leads here. */
  sandboxRequest?: number;
  voiceRequest?: number;
}) {
  const [editor] = useState(() => new BotEditorController(api, botId, (bot) => bots.put(bot), () => botPeers(bots.getSnapshot().bots, botId)));
  const [memory] = useState(() => new BotMemoryController(api.memory, botId));
  const [skills] = useState(() => new BotSkillsController(api.skills, botId));
  const [routines] = useState(() => new BotRoutinesController(routinesBridge.manageScheduled));
  const [tasks] = useState(() => new BotTasksController(api.tasks, botId));
  const routineScope = routineScopeOf(routinesBridge.scheduledScopes, botId);
  const state = useObservable(editor);
  const leaving = useObservable(guard);
  const taskState = useObservable(tasks);
  const waiting = requestsOfBot(useObservable(requests), botId).length;
  const known = useObservable(bots);
  const remoteAvailability = botRemoteAvailability(useRemoteControl().status);
  const [tab, setTab] = useState<BotTab>(() => devices ? 'devices' : voiceRequest !== undefined ? 'voice' : sandboxRequest === undefined ? 'general' : 'sandbox');
  const [orientation, setOrientation] = useState<'horizontal' | 'vertical'>('horizontal');
  const tabsId = useId();
  const tabsRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [opening, setOpening] = useState<string | undefined>();
  const [openError, setOpenError] = useState<{ message: string; sandbox: boolean }>();
  const [deleting, setDeleting] = useState<{ busy: boolean; error: string } | undefined>(() => deleteRequest === undefined ? undefined : { busy: false, error: '' });

  useEffect(() => { void editor.load(); }, [editor]);
  useEffect(() => {
    const tabs = tabsRef.current;
    if (!tabs) return;
    const measure = () => {
      const vertical = getComputedStyle(tabs).flexDirection === 'column';
      setOrientation(vertical ? 'vertical' : 'horizontal');
      tabs.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'center' });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(tabs);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
    tabsRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }, [tab]);

  // A request that comes after the page is up asks the question too; one already being answered is not asked again.
  useEffect(() => {
    if (deleteRequest !== undefined) setDeleting((current) => current ?? { busy: false, error: '' });
  }, [deleteRequest]);
  useEffect(() => { if (devices) setTab('devices'); }, [devices]);
  useEffect(() => { if (voiceRequest !== undefined) setTab('voice'); }, [voiceRequest]);
  useEffect(() => { if (sandboxRequest !== undefined) setTab('sandbox'); }, [sandboxRequest]);
  useEffect(() => { if (tab === 'memory') void memory.load(); }, [tab, memory]);
  useEffect(() => {
    if (tab !== 'skills' || !state.bot) return undefined;
    // The empty set is a real draft when removing the last folder.
    skills.setDraftFolders(sameFolders(state.draft.workspaces, state.bot.workspaces)
      ? undefined : state.draft.workspaces.map(({ path, mode, label }) => ({ path, mode, label })));
    const unsubscribe = skills.watch();
    void skills.load();
    return unsubscribe;
  }, [tab, skills, state.bot, state.draft.workspaces]);
  // The tasks are read when their tab is shown, or the question whether to delete the Bot is asked, and then follow the host's word that they changed.
  const watchingTasks = tab === 'tasks' || deleting !== undefined;
  useEffect(() => {
    if (!watchingTasks) return undefined;
    void tasks.load();
    return tasks.watch();
  }, [watchingTasks, tasks]);
  // The routines are read again whenever the page comes back: they run and finish while it is away.
  useEffect(() => {
    if (tab === 'routines' && routineScope !== undefined) void routines.load(routineScope);
  }, [tab, routines, routineScope]);

  const name = state.bot?.name ?? listed?.name ?? '';
  const description = state.bot?.description ?? listed?.description ?? '';
  const peers = botPeers(known.bots, botId);
  const dirty = botEditorDirty(state, peers);
  // The window is told whether there are edits to lose, so that whatever takes the owner away from this page asks first.
  useEffect(() => { guard.hold(dirty); }, [guard, dirty]);
  useEffect(() => () => guard.hold(false), [guard]);
  useEffect(() => {
    if (state.save.kind === 'saved') onClose();
  }, [state.save.kind, onClose]);
  const problems = botDraftProblems(state.draft, peers);
  // The Bot's sandbox is on and this device has none to give it: its chats cannot start until the owner turns the sandbox off.
  const sandbox = sandboxOf(known.availability);
  const unisolated = sandbox?.available === false && (state.bot ?? listed)?.sandbox.enabled === true;

  const openWith = async (key: string, start: () => Promise<void>) => {
    if (opening !== undefined || sessionLoading || state.save.kind === 'saving') return;
    setOpening(key);
    setOpenError(undefined);
    const outcome = await startBotChat(start);
    if (!outcome.ok) setOpenError({ message: outcome.message, sandbox: outcome.sandbox === true });
    setOpening(undefined);
  };
  const startChat = (start: () => void) => {
    if (state.save.kind !== 'saving') guard.leave(start, () => editor.discardDraft());
  };
  const open = () => openWith('new', () => onOpenChat());
  const openIn = (workspaceId: string | undefined) => openWith(`folder:${workspaceId ?? ''}`, () => onOpenChat(workspaceId));
  const remove = async () => {
    setDeleting({ busy: true, error: '' });
    const outcome = await removeBot(onDelete);
    if (!outcome.ok) setDeleting({ busy: false, error: outcome.message });
  };
  const tabKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const vertical = orientation === 'vertical';
    const rtl = !vertical && getComputedStyle(event.currentTarget).direction === 'rtl';
    const to = rovingIndex(TABS.length, TABS.indexOf(tab), event.key, {
      prev: vertical ? 'ArrowUp' : rtl ? 'ArrowRight' : 'ArrowLeft',
      next: vertical ? 'ArrowDown' : rtl ? 'ArrowLeft' : 'ArrowRight',
      wrap: true,
    });
    if (to === undefined) return;
    event.preventDefault();
    setTab(TABS[to]!);
    queueMicrotask(() => document.getElementById(`${tabsId}-tab-${TABS[to]}`)?.focus());
  };

  const showDraft = DRAFT_TABS.has(tab) && state.phase === 'ready';
  const showSaveBar = showDraft || dirty || state.save.kind !== 'idle';
  const closeDisabled = state.save.kind === 'saving' || opening !== undefined || deleting?.busy === true;

  return <>
    <Dialog className="tw-settings-dialog bots-settings-dialog" title={tr('bots_sidebar_settings')}
      subtitle={name} icon={<span aria-hidden="true"><AgentAvatar agentId={botId} size={32} /></span>} closeLabel={tr('common_close')} guarded={dirty} closeDisabled={closeDisabled} onClose={() => guard.leave(onClose)}>
      <div className="tw-settings-dialog-body bots-page bots-page--settings" style={style}>
        <div className="bots-settings-nav">
          <div ref={tabsRef} className="bots-tabs" role="tablist" aria-label={tr('bots_sections_label')} aria-orientation={orientation} onKeyDown={tabKey}>
            {TABS.map((id) => <button key={id} type="button" role="tab" id={`${tabsId}-tab-${id}`} aria-selected={tab === id} data-autofocus={tab === id ? true : undefined} aria-controls={`${tabsId}-panel`} tabIndex={tab === id ? 0 : -1}
              data-section-start={id === 'general' || id === 'folders' || id === 'market' ? '' : undefined} onClick={() => setTab(id)}>
              <span className="bots-tab-icon" aria-hidden="true"><SettingsIcon name={TAB_ICONS[id]} size={16} /></span>{tabLabel(id)}
              {id === 'folders' && waiting > 0 ? <span className="bots-tab-badge" role="img" aria-label={tr('bots_requests_waiting', waiting)}>{waiting}</span> : null}
            </button>)}
          </div>
        </div>
        <div className="bots-settings-content">
          <div className="bots-tabpanel" role="tabpanel" id={`${tabsId}-panel`} aria-labelledby={`${tabsId}-tab-${tab}`} tabIndex={0}>
            <div className="bots-settings-heading">
              <h2 className="bots-detail-section-title" id={`${tabsId}-title`}>{tabLabel(tab)}</h2>
              <div className="bots-detail-actions">
                <button type="button" data-variant="quiet" disabled={opening !== undefined || sessionLoading || state.phase === 'failed' || state.save.kind === 'saving'} aria-busy={opening === 'new' || undefined} onClick={() => startChat(() => void open())}>
                  {opening === 'new' ? tr('bots_chat_opening') : tr('bots_new_chat')}
                </button>
              </div>
            </div>
            <div className="bots-settings-scroll" ref={scrollRef}>
              {tab === 'general' && state.phase !== 'ready' && description ? <p className="bots-detail-description">{description}</p> : null}
              {unisolated ? <p role="alert" className="bots-problem">{tr('bots_sandbox_unavailable')} {tr('bots_sandbox_unavailable_hint')}
                {tab !== 'sandbox' ? <button type="button" onClick={() => setTab('sandbox')}>{tr('bots_sandbox_open_settings')}</button> : null}</p> : null}
              {openError && !(openError.sandbox && unisolated) ? <p role="alert" className="bots-problem">{openError.message}
                {openError.sandbox && tab !== 'sandbox' ? <button type="button" onClick={() => setTab('sandbox')}>{tr('bots_sandbox_open_settings')}</button> : null}</p> : null}
              {state.phase === 'failed' ? <p role="alert" className="bots-problem">{tr('bots_detail_failed', state.loadError ?? '')} <button type="button" onClick={() => void editor.load()}>{tr('common_retry')}</button></p> : null}
              {state.phase === 'loading' ? <p role="status" className="bots-muted">{tr('bots_detail_loading')}</p> : null}
              {tab === 'routines' ? <BotRoutinesPanel controller={routines} scopeId={routineScope} onNew={scope => guard.leave(() => onNewRoutine(scope))} onOpen={(scope, id) => guard.leave(() => onOpenRoutine(scope, id))} /> : null}
              {tab === 'tasks' ? <BotTasksPanel controller={tasks} opening={opening} disabled={sessionLoading}
                onOpen={(task) => startChat(() => void openWith(task.taskId, () => onOpenTaskChat(task.botId, task.sessionId)))} /> : null}
              {tab === 'devices' && state.bot ? <>
                <BotDesktop key={botId} bot={botId} api={api} fullAccess={state.bot.permissionMode === 'bypassPermissions'} />
                <Suspense fallback={<p role="status" className="bots-muted">{tr('desktop_computer_loading')}</p>}>
                  <ComputerUse embedded />
                </Suspense>
              </> : null}
              {tab === 'memory' ? <BotMemoryPanel controller={memory} /> : null}
              {tab === 'market' && state.bot ? <BotMarketPanel api={api} bot={state.bot} titleId={`${tabsId}-title`} upgradeBlocked={dirty || state.save.kind === 'saving'} onInstalled={(bot) => {
                bots.put(bot);
                if (bot.botId === botId) editor.afterUpgrade(peers);
              }} /> : null}
              {tab === 'skills' && showDraft ? <BotSkillsPanel controller={skills} profile={state.draft.skillProfile}
                pending={state.draft.pendingSkills?.map(item => item.skill)}
                drafts={state.draft.pendingSkills?.flatMap(({ request }) => 'instructions' in request ? [request] : [])}
                onAdd={(skill, instructions, previous) => editor.addSkill(skill, instructions, previous)} onRemove={name => editor.removePendingSkill(name)}
                disabled={state.save.kind === 'saving'} onChange={skillProfile => editor.setDraft({ skillProfile })} /> : null}
              {tab === 'folders' ? <BotWorkspaceRequestsPanel controller={requests} botId={botId} onApproved={(bot) => editor.adopt(bot)} /> : null}
              {showDraft ? <>
                {tab === 'general' ? <BotGeneralFields draft={state.draft} problems={problems} models={models} disabled={state.save.kind === 'saving'} onChange={(change) => editor.setDraft(change)} /> : null}
                {tab === 'persona' && state.personaError ? <p role="alert" className="bots-problem">{state.personaError}</p> : null}
                {tab === 'persona' && !state.personaError ? <BotPersonaField draft={state.draft} problems={problems} disabled={state.save.kind === 'saving'} onChange={(change) => editor.setDraft(change)} /> : null}
                {tab === 'folders' ? <BotFoldersField draft={state.draft} problems={problems} disabled={state.save.kind === 'saving'} pickFolder={pickFolder} saved={state.bot?.workspaces}
                  chatDisabled={opening !== undefined || sessionLoading} onNewChat={(workspaceId) => startChat(() => void openIn(workspaceId))} onChange={(change) => editor.setDraft(change)} /> : null}
                {tab === 'permissions' ? <>
                  <BotPermissionField draft={state.draft} disabled={state.save.kind === 'saving'} onChange={(change) => editor.setDraft(change)} />
                  <BotRemoteField draft={state.draft} availability={remoteAvailability} disabled={state.save.kind === 'saving'} onChange={(change) => editor.setDraft(change)} />
                  <BotAcceptField draft={state.draft} problems={problems} peers={peers === undefined ? undefined : known.bots.filter((bot) => bot.botId !== botId)} disabled={state.save.kind === 'saving'} onChange={(change) => editor.setDraft(change)} />
                </> : null}
                {tab === 'sandbox' && sandbox ? <BotSandboxField draft={state.draft} problems={problems} availability={sandbox} disabled={state.save.kind === 'saving'} onChange={(change) => editor.setDraft(change)} /> : null}
                {tab === 'scope' ? <BotScopeTab botId={botId} draft={state.draft} problems={problems} disabled={state.save.kind === 'saving'} onChange={(change) => editor.setDraft(change)} /> : null}
                {tab === 'voice' ? <BotVoiceTab bridge={routinesBridge} value={state.draft.voice} disabled={state.save.kind === 'saving'} onChange={(voice) => editor.setDraft({ voice })} /> : null}
                {tab === 'autoreply' ? <BotAutoReplyTab botId={botId} draft={state.draft} problems={problems} disabled={state.save.kind === 'saving'} onChange={(change) => editor.setDraft(change)} /> : null}
              </> : null}
              {tab === 'general' ? <button type="button" className="bots-detail-delete" data-variant="danger" disabled={state.save.kind === 'saving'} onClick={() => setDeleting({ busy: false, error: '' })}>{tr('bots_delete')}</button> : null}
            </div>
          </div>
          {problems.skills ? <p className="bots-problem" role="alert">{tr('bots_skills_too_large')}</p> : null}
          {showSaveBar ? <BotSaveBar state={state} dirty={dirty} problems={hasBotDraftProblems(problems)} onSave={() => void editor.save()} onReload={() => void editor.load()} /> : null}
        </div>
      </div>
    </Dialog>
    {leaving.asking ? <BotConfirm title={tr('bots_discard_title')} icon="info" danger={false} confirmLabel={tr('bots_discard_confirm')} onCancel={() => guard.cancel()} onConfirm={() => guard.confirm()}>
      <p>{tr('bots_discard_body')}</p>
    </BotConfirm> : null}
    {deleting ? <BotConfirm title={tr('bots_delete_title', name)} confirmLabel={tr('bots_delete')} busyLabel={tr('bots_deleting')} busy={deleting.busy} disabled={activity !== 'idle'}
      error={deleting.error || undefined} onCancel={() => setDeleting(undefined)} onConfirm={() => void remove()}>
      <p>{tr('bots_delete_body')}</p>
      <BotDeleteTasksNote state={taskState} />
      {activity !== 'idle' ? <p className="bots-hint">{tr('bots_delete_busy_hint')}</p> : null}
    </BotConfirm> : null}
  </>;
}
