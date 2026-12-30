import { SIDE_QUESTION_AGENT_PREFIX } from '../bridge/sideQuestion';
import { createPortal } from 'react-dom';
import { useInspectorMotion } from './useInspectorMotion';
import { SideChatTabs } from './SideChatPanel';
import { PlanDocument } from './PlanDocument';
import { GitReview } from './GitReview';
import type { SideChatsController } from '../bridge/useSideChats';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import type { PlanTaskDto, SessionAgentSummaryDto, TaskRowDto } from '@lingxi/bridge-client';

import { conversationFromMessages } from '../bridge/conversation';
import { orderedTasks } from '../bridge/desktopState';
import type { UseBridge } from '../bridge/bridgeTypes.js';
import {
  planRuntimeItemId,
  planRuntimeIndex,
  runtimeCenterItemKey,
  sameRuntimeCenterItem,
  type RuntimeCenterItemRef,
  type RuntimeCenterSection,
  type RuntimeResource,
} from '../bridge/runtimeCenterState';
import { statusLabel } from '../bridge/agentStatus';
import { tr } from '../i18n/locale';
import { ImagePreview, SessionImageThumbnail } from './ImagePreview';
import { useT } from '../theme/ThemeContext';
import { Icon } from './Icon';
import { DesktopIcon } from './DesktopIcon';
import { AgentAvatar } from './AgentAvatar';
import { Stage } from './Stage';
import { TurnFileReview } from './TurnFileSummary';
import type { SubmittedPlan } from '../bridge/submittedPlan';

const SECTION_KEYS: Record<RuntimeCenterSection, string> = {
  tasks: 'session_details_tasks',
  agents: 'plugins_detail_agents',
  todos: 'desktop_runtime_todos',
  resources: 'chat_summary_resources',
  plan: 'chat_plan_document_title',
  review: 'desktop_runtime_review',
};

const statusRank: Record<string, number> = {
  running: 0,
  pending: 1,
  idle: 2,
  failed: 3,
  killed: 4,
  cancelled: 5,
  completed: 6,
};

const IN_FLIGHT_TASK_STATUSES: ReadonlySet<string> = new Set(['pending', 'running', 'paused']);
const SUMMARY_SIDEBAR_MIN_WIDTH = 1_040;

/** The point at which Summary stops reserving message-list width and floats above it. */
export function usesSummaryOverlayLayout(messageRegionWidth: number): boolean {
  return messageRegionWidth < SUMMARY_SIDEBAR_MIN_WIDTH;
}

/**
 * [Finding 5] True when any listed task is still in flight. The desktop
 * client's `TaskRow` (and `task.stage`/`status`/`description`, read by
 * `TaskDetail` and the overview subtitle) is pull-only -- only as fresh as
 * the last `task_list` refresh -- so this drives whether a caller needs to
 * keep re-pulling it. Exported so the wiring below (into
 * `bridge.refreshTasks()`) can be unit-tested without mounting React.
 */
export function hasInFlightTask(tasks: readonly { status: { type: string } }[]): boolean {
  return tasks.some((task) => IN_FLIGHT_TASK_STATUSES.has(task.status.type));
}

/**
 * [R5-14] Whether the OVERVIEW panel should keep pulling `task_list`.
 *
 * The round-3 fix gated that pull on `hasInFlightTask(orderedTasks(...))`
 * -- i.e. on rows the client ALREADY has. That is the wrong question for a
 * panel that is on screen: with a pull-only task map and no server-pushed
 * row (`emit_task_rows` fires only in reply to `RefreshListings{Tasks}` /
 * `TaskList`, and the lone `TaskStatusChanged` push is dropped by the
 * reducer for an id the map does not know), an empty or all-completed list
 * is exactly the state in which nothing can ever re-arm the poll. Open the
 * Runtime Center with no task running, then type `/fusion ...`: the engine
 * spawns the task and drives its stage, every 1.5s tick reads
 * `isActive() === false` and issues nothing, and the panel says "No
 * background tasks." for the whole multi-minute run.
 *
 * So while the overview is OPEN the answer is unconditionally yes -- a task
 * can appear at any moment and only a pull can discover it. The in-flight
 * term is kept for the closed case (the effect early-returns then, and the
 * interval is torn down on close, so it is belt-and-braces rather than a
 * live path). Exported so this predicate can be unit-tested, and asserted
 * by name from `runtime-center-state.test.ts` so a future edit cannot
 * quietly put the "already have a row" gate back.
 */
export function shouldPollOverviewTasks(
  overviewOpen: boolean,
  tasks: readonly { status: { type: string } }[],
): boolean {
  return overviewOpen || hasInFlightTask(tasks);
}

/**
 * [Finding 5] Starts (and returns a stopper for) the interval that keeps a
 * pull-only desktop resource fresh while it is in flight. Before this
 * existed, nothing re-delivered `TaskRow` while a task ran -- a running
 * `/fusion` task's stage line (and the overview subtitle beside it) froze
 * at whatever it read the instant the pane opened, for the task's entire
 * remaining lifetime, no matter how many `set_fusion_stage` updates the
 * engine emitted in the meantime.
 *
 * [Finding 5, rework round 2] `isActive` is a GETTER, read fresh on every
 * tick, not a snapshot captured when the interval was created. The earlier
 * shape took a plain `boolean` and was wired straight from a `useEffect`
 * dependency (`[..., hasActiveTask, ...]`); because `refresh()` cleared the
 * task map before repopulating it (see `requestTaskList`'s now-`preserve`d
 * wipe), `hasActiveTask` flipped false for one render on every single
 * poll, which re-ran the effect and issued another poll -- a
 * self-amplifying `task_list` storm with no interval ticks required at
 * all. Reading `isActive()` per tick, from a ref the caller updates every
 * render, means the interval itself never needs to be torn down and
 * restarted just because the in-flight flag flickered, so nothing about
 * this refresh can ever retrigger the effect that started it. `refresh` is
 * always called with `{ preserve: true }`: a background poll must merge
 * fresh rows over the existing map, never blank it first.
 */
export function startPollingWhileActive(
  isActive: () => boolean,
  refresh: (options?: { preserve?: boolean }) => Promise<void>,
  intervalMs = 1_500,
): () => void {
  const timer = setInterval(() => {
    if (!isActive()) return;
    void refresh({ preserve: true }).catch(() => undefined);
  }, intervalMs);
  return () => clearInterval(timer);
}

function statusColor(t: ReturnType<typeof useT>, status: string): string {
  if (status === 'completed') return t.ok;
  if (status === 'failed' || status === 'killed' || status === 'cancelled') return t.danger;
  if (status === 'running' || status === 'in_progress') return t.accent;
  return t.text4;
}

function shorten(value: string, max = 90): string {
  const trimmed = value.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function taskLabel(task: TaskRowDto): string {
  return task.description.trim() || tr('desktop_runtime_task_default', task.task_id);
}

function taskAvatarId(task: TaskRowDto): string | undefined {
  return task.agent_id || (['local_agent', 'remote_agent', 'in_process_teammate'].includes(task.task_type) ? task.task_id : undefined);
}

function standaloneAgents(agents: Record<string, SessionAgentSummaryDto>, tasks: TaskRowDto[]): SessionAgentSummaryDto[] {
  const linkedIds = new Set(tasks.map((task) => task.agent_id).filter(Boolean));
  return Object.values(agents).filter((agent) => agent.agent_id !== 'main' && agent.agent_type !== 'side_question' && !linkedIds.has(agent.agent_id));
}

function EmptyRow({ children }: { children: ReactNode }) {
  const t = useT();
  return <div style={{ padding: '7px 9px 9px', color: t.dark ? t.text2 : t.text3, fontSize: 12 }}>{children}</div>;
}

function OverviewRow({
  icon,
  title,
  subtitle,
  thumbnail,
  sessionId,
  agentId,
  status,
  statusText,
  onClick,
  trailing,
}: {
  icon: string;
  title: string;
  trailing?: string;
  subtitle?: string;
  thumbnail?: string;
  sessionId?: string;
  agentId?: string;
  /** MACHINE status — drives the colour and the running shimmer. */
  status?: string;
  /** What the user reads, when it differs (claude-code shows `done` for `completed`). */
  statusText?: string;
  onClick(): void;
}) {
  const t = useT();
  return (
    <button
      type="button"
      onClick={onClick}
      className="runtime-overview-row"
      title={title}
      style={{
        width: '100%', display: 'flex', alignItems: 'center', gap: 9, minHeight: 42,
        padding: '7px 9px', border: 0, borderRadius: 8, background: 'transparent',
        color: t.text, textAlign: 'left', cursor: 'pointer', font: 'inherit',
      }}
      onMouseEnter={(event) => { event.currentTarget.style.background = t.surfaceHover; }}
      onMouseLeave={(event) => { event.currentTarget.style.background = 'transparent'; }}
    >
      <span style={{ width: 23, height: 23, display: 'grid', placeItems: 'center', flexShrink: 0, color: icon === 'subagent' ? t.accent : t.text3 }}>
        <>{agentId !== undefined ? <AgentAvatar agentId={agentId} size={23} /> : thumbnail ? <SessionImageThumbnail src={thumbnail} alt="" sessionId={sessionId} style={{ width: 23, height: 23, objectFit: 'cover', borderRadius: 4 }} /> : <Icon name={icon} size={16} stroke={1.8} />}</>
      </span>
      <span style={{ minWidth: 0, flex: 1 }}>
        <span style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 14, fontWeight: 400 }}>{title}</span>
        {subtitle && <span style={{ display: 'block', marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: t.dark ? t.text2 : t.text3, fontSize: 12 }}>{subtitle}</span>}
      </span>
      {trailing && <span className="runtime-summary-trailing">{trailing}</span>}
      {status && <span className={status === 'running' ? 'running-sweep' : undefined} style={{ maxWidth: '45%', overflowWrap: 'anywhere', color: statusColor(t, status), fontSize: 12 }}>{statusText ?? runtimeStatusLabel(status)}</span>}
    </button>
  );
}

function SummarySection({ section, label, action, children }: { section?: RuntimeCenterSection; label?: string; action?: ReactNode; children: ReactNode }) {
  const title = label ?? sectionLabel(section!);
  return <section className="runtime-summary-section" aria-label={title}>
    <div className="runtime-summary-heading"><h2>{title}</h2>{action}</div>{children}
  </section>;
}

/**
 * The MACHINE status the counters work on. `agentStatusSummary` and
 * `statusColor` both match on `completed` / `failed` / `running`, so they must
 * never be handed a rendered label — feed them `done` and the summary silently
 * reports "0 done" for a panel full of finished tasks.
 */
function taskSummaryStatus(task: TaskRowDto): string {
  return (task as { awaiting_plan_approval?: boolean }).awaiting_plan_approval
    ? 'awaiting approval'
    : task.status.type;
}

/**
 * A task row's rendered status, including claude-code's `, unread` suffix for a
 * completion the model has not been told about yet (its
 * `status === "completed" && !notified`; the engine already lowers that onto
 * `TaskRowDto.unread`). Before this, `unread` reached the client on every task
 * listing and nothing rendered it.
 */
function taskDisplayStatus(task: TaskRowDto): string {
  if ((task as { awaiting_plan_approval?: boolean }).awaiting_plan_approval) return tr('desktop_runtime_status_awaiting');
  const kind = task.task_type === 'local_bash' ? 'shell' : 'agent';
  const label = runtimeStatusLabel(task.status.type, kind);
  return (task as { unread?: boolean }).unread ? tr('desktop_runtime_unread', label) : label;
}

function agentStatusSummary(statuses: readonly string[]): string {
  const running = statuses.filter((status) => ['running', 'pending', 'paused', 'in_progress'].includes(status)).length;
  const awaiting = statuses.filter((status) => status === 'awaiting approval').length;
  const done = statuses.filter((status) => status === 'completed').length;
  const failed = statuses.filter((status) => ['failed', 'killed', 'cancelled'].includes(status)).length;
  return [running > 0 ? tr('desktop_runtime_count_running', running) : '', awaiting > 0 ? tr('desktop_runtime_count_awaiting', awaiting) : '', done > 0 ? tr('desktop_runtime_count_done', done) : '', failed > 0 ? tr('desktop_runtime_count_failed', failed) : ''].filter(Boolean).join(' · ') || tr('desktop_runtime_count_idle', statuses.length);
}

const PLAN_STATUS_KEYS = { submitted: 'desktop_runtime_plan_submitted', pending: 'desktop_runtime_plan_pending', approved: 'desktop_runtime_plan_approved', rejected: 'desktop_runtime_plan_rejected', failed: 'chat_status_failed' };

function planHeading(content: string): string {
  return shorten(content.split('\n').find((line) => line.trim())?.replace(/^#+\s*/, '') ?? tr('desktop_runtime_submitted_plan'), 70);
}

function sideChatTitle(items: UseBridge['conversation']['items']): string {
  const prompt = items.find(item => item.type === 'narration' && item.role === 'user');
  return prompt?.type === 'narration' ? shorten(prompt.text, 80) : tr('desktop_runtime_side_chat');
}

export function RuntimeCenterOverview({ bridge, sideChats, onManageSources }: { bridge: UseBridge; sideChats?: SideChatsController; onManageSources?(): void }) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [isOverlayLayout, setIsOverlayLayout] = useState(false);
  const center = bridge.runtimeCenter;
  const tasks = orderedTasks(bridge.desktop);
  const agents = useMemo(() => standaloneAgents(center.agents, tasks)
    .sort((left, right) => (statusRank[left.status] ?? 99) - (statusRank[right.status] ?? 99) || (right.updated_at_ms ?? 0) - (left.updated_at_ms ?? 0)), [center.agents, tasks]);
  const openerRef = useRef<HTMLElement | null>(null);
  // [Finding 5, rework round 2] Read every poll tick, never a `useEffect`
  // dependency -- see `startPollingWhileActive`'s doc comment for why
  // putting this value in the effect's own dependency array storms.
  //
  // [R5-14] The ref holds the overview's POLL PREDICATE
  // (`shouldPollOverviewTasks`), not merely "is a row I already have in
  // flight": gating on the current map contents meant a task started AFTER
  // the panel opened -- the common `/fusion` case, since the panel is
  // usually opened before there is anything to watch -- was never pulled
  // and never appeared. (The ref keeps its name so the poll-wiring guards
  // in `runtime-center-poll.test.ts` still recognize the call site.)
  const hasActiveTaskRef = useRef(shouldPollOverviewTasks(center.overviewOpen, tasks));
  hasActiveTaskRef.current = shouldPollOverviewTasks(center.overviewOpen, tasks);

  const closeOverview = useCallback((restoreFocus: boolean) => {
    bridge.setRuntimeCenterOverviewOpen(false);
    if (!restoreFocus) return;
    window.requestAnimationFrame(() => {
      const fallback = document.querySelector<HTMLElement>('[data-runtime-center-trigger="true"]');
      (openerRef.current?.isConnected ? openerRef.current : fallback)?.focus();
    });
  }, [bridge.setRuntimeCenterOverviewOpen]);

  useEffect(() => {
    if (!center.overviewOpen) return;
    openerRef.current = document.querySelector<HTMLElement>('[data-runtime-center-trigger="true"]');
  }, [center.overviewOpen]);

  // The summary owns no page-level width itself: its parent is the available
  // message region after sidebars and the inspector have taken their space.
  // Keep this JS threshold aligned with RuntimeCenter.css's container query so
  // the point-outside-to-dismiss behaviour only applies to the floating form.
  useEffect(() => {
    if (!center.overviewOpen) return undefined;
    const layout = ref.current?.parentElement;
    if (!layout || typeof ResizeObserver === 'undefined') return undefined;
    const update = () => setIsOverlayLayout(usesSummaryOverlayLayout(layout.clientWidth));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(layout);
    return () => observer.disconnect();
  }, [center.overviewOpen]);

  useEffect(() => {
    if (!center.overviewOpen || !isOverlayLayout) return undefined;
    const closeOnOutsidePointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || ref.current?.contains(event.target)) return;
      if (event.target instanceof Element && (
        event.target.closest('[data-runtime-summary-owned="true"]')
        || event.target.closest('[data-runtime-center-trigger="true"]')
      )) return;
      closeOverview(false);
    };
    document.addEventListener('pointerdown', closeOnOutsidePointerDown, true);
    return () => document.removeEventListener('pointerdown', closeOnOutsidePointerDown, true);
  }, [center.overviewOpen, closeOverview, isOverlayLayout]);

  // [Finding 5] The desktop client has no server-pushed `TaskRow` update --
  // `bridge.desktop.tasks` (and therefore the `task.stage`/`status`
  // subtitle rendered above) is only as fresh as the last `task_list`
  // pull. Some entry points (the toolbar `+` button, `onClick={() =>
  // bridge.setRuntimeCenterOverviewOpen(true)}`) open this panel without
  // issuing that pull at all, so without this it can render whatever
  // stale row an unrelated earlier refresh happened to leave behind, then
  // stay frozen on it for the rest of a multi-minute run. Fetch once on
  // open, then keep polling while any listed task is still
  // pending/running/paused.
  //
  // [Finding 5, rework round 2] `hasActiveTask` is deliberately NOT a
  // dependency here -- see `hasActiveTaskRef` and
  // `startPollingWhileActive` above. The effect is keyed only on whether
  // the overview is open, so it mounts exactly one interval per open and
  // never tears it down and restarts mid-poll.
  useEffect(() => {
    if (!center.overviewOpen) return undefined;
    void bridge.refreshTasks().catch(() => undefined);
    return startPollingWhileActive(() => hasActiveTaskRef.current, bridge.refreshTasks);
  }, [center.overviewOpen, bridge.refreshTasks]);

  if (!center.overviewOpen) return null;
  const open = (item: RuntimeCenterItemRef) => {
    const key = runtimeCenterItemKey(item);
    bridge.openRuntimeItem(item);
    window.requestAnimationFrame(() => {
      const tabs = document.querySelectorAll<HTMLElement>('[data-runtime-inspector-tab]');
      [...tabs].find((tab) => tab.dataset.runtimeInspectorTab === key)?.focus();
    });
  };
  const createOutput = () => {
    if (!bridge.activeSession) return;
    bridge.offerLinkDraft({ sessionId: bridge.activeSession.sessionId, text: tr('desktop_runtime_create_output_prompt'), requestId: crypto.randomUUID() });
    closeOverview(false);
  };
  return (
    <div ref={ref} id="runtime-center-overview" className="runtime-summary" data-inspector-open={center.inspectorOpen ? 'true' : undefined} role="region" aria-label={tr('desktop_runtime_pinned_summary')}
      onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeOverview(true); } }}
      style={{ '--runtime-border': t.border, '--runtime-hover': t.surfaceHover, '--runtime-pressed': t.surfaceActive, '--runtime-muted': t.dark ? t.text2 : t.text3, background: t.surface, color: t.text } as CSSProperties}>
      <SummarySection label={tr('desktop_runtime_outputs')} action={<button type="button" className="runtime-summary-add" aria-label={tr('desktop_runtime_create_output')} disabled={!bridge.activeSession} onClick={createOutput}><Icon name="plus" size={18} /></button>}>
        {center.submittedPlan && <OverviewRow icon="file" title={planHeading(center.submittedPlan.content)} subtitle={planStatusLabel(center.submittedPlan.status)} onClick={() => open({ kind: 'plan-document', id: center.submittedPlan!.id })} />}
        <button type="button" className="runtime-summary-create" disabled={!bridge.activeSession} onClick={createOutput}>{tr('desktop_runtime_create_output')}</button>
      </SummarySection>
      {Boolean(sideChats?.recoveryFailed || sideChats?.sides.length || Object.values(center.agents).some(agent => agent.agent_type === 'side_question')) && <SummarySection label={tr('desktop_runtime_side_chats')}>
        {sideChats?.recoveryFailed && <OverviewRow icon="chat" title={tr('desktop_history_retry')} onClick={sideChats.retryRecovery} />}
        {sideChats?.sides.map(side => <OverviewRow key={side.id} icon="chat" title={sideChatTitle(side.conversation.items)}
          onClick={() => { sideChats.select(side.id); sideChats.setOpen(true); closeOverview(false); }} />)}
        {Object.values(center.agents).filter(agent => agent.agent_type === 'side_question').map(agent => <OverviewRow key={agent.agent_id} icon="chat" title={agent.name || tr('desktop_runtime_side_chat')} onClick={() => open({ kind: 'agent', id: agent.agent_id })} />)}
      </SummarySection>}
      {agents.length > 0 && <SummarySection section="agents">
        <OverviewRow icon="subagent" title={agents.every(agent => agent.status === 'completed') ? tr('desktop_runtime_count_done', agents.length) : agentStatusSummary(agents.filter(agent => agent.status !== 'completed').map(agent => agent.status))}
          trailing={!agents.every(agent => agent.status === 'completed') && agents.some(agent => agent.status === 'completed') ? tr('desktop_runtime_count_done', agents.filter(agent => agent.status === 'completed').length) : undefined}
          onClick={() => open({ kind: 'section', id: 'agents' })} />
      </SummarySection>}
      {tasks.length > 0 && <SummarySection label={tr('desktop_runtime_background_processes')}>
        {tasks.map(task => <OverviewRow key={task.task_id} icon={task.task_type === 'local_bash' ? 'terminal' : 'activity'} title={taskLabel(task)} status={taskSummaryStatus(task)} statusText={taskDisplayStatus(task)} onClick={() => open({ kind: 'task', id: task.task_id })} />)}
      </SummarySection>}
      {(center.resources.length > 0 || bridge.mcpServersEvent?.servers.length || onManageSources) && <SummarySection label={tr('desktop_runtime_sources')}
        action={onManageSources && <button type="button" className="runtime-summary-add" aria-label={tr('desktop_runtime_manage_sources')} onClick={onManageSources}><Icon name="plus" size={18} /></button>}>
        {(bridge.mcpServersEvent?.servers ?? []).slice(0, 3).map(server => <OverviewRow key={server.name} icon="mcp" title={server.name} onClick={() => onManageSources ? onManageSources() : open({ kind: 'section', id: 'resources' })} />)}
        {center.resources.slice(0, 3).map((resource) => <OverviewRow key={resource.id} icon={resource.kind === 'image' ? 'image' : resource.kind === 'file' ? 'file' : 'resources'} title={resource.name} thumbnail={resource.kind === 'image' ? resource.url : undefined} sessionId={bridge.activeSession?.sessionId} onClick={() => open({ kind: 'resource', id: resource.id })} />)}
        {(center.resources.length > 0 || (bridge.mcpServersEvent?.servers.length ?? 0) > 3) && <OverviewRow icon="resources" title={tr('desktop_runtime_view_all')} onClick={() => center.resources.length > 0 ? open({ kind: 'section', id: 'resources' }) : onManageSources?.()} />}
      </SummarySection>}
    </div>
  );
}

function tabLabel(item: RuntimeCenterItemRef, bridge: UseBridge): string {
  if (item.kind === 'turn-review') return item.path?.split(/[\\/]/).at(-1) || tr('desktop_runtime_edited_files');
  if (item.kind === 'section') return sectionLabel(item.id);
  if (item.kind === 'plan-document') {
    const plan = bridge.runtimeCenter.submittedPlanState.calls.find((call) => call.id === item.id);
    return plan ? planHeading(plan.content) : tr('chat_plan_document_title');
  }
  if (item.kind === 'task') {
    const task = bridge.desktop.tasks[item.id];
    return task ? taskLabel(task) : tr('chat_tool_verb_task');
  }
  if (item.kind === 'agent') return bridge.runtimeCenter.agents[item.id]?.name ?? item.id.slice(0, 13);
  if (item.kind === 'resource') return bridge.runtimeCenter.resources.find((resource) => resource.id === item.id)?.name ?? tr('desktop_runtime_resource');
  const plan = bridge.runtimeCenter.plan.length > 0 ? bridge.runtimeCenter.plan : bridge.conversation.plan;
  const task = planRuntimeIndex(plan).byKey.get(item.id);
  return task ? task.subject ?? tr('desktop_runtime_plan_item') : tr('chat_plan_document_title');
}

function tabIcon(item: RuntimeCenterItemRef): string {
  if (item.kind === 'agent' || (item.kind === 'section' && item.id === 'agents')) return 'subagent';
  if (item.kind === 'turn-review') return 'compose';
  if (item.kind === 'task') return 'activity';
  if (item.kind === 'resource' || (item.kind === 'section' && item.id === 'resources')) return 'resources';
  if (item.kind === 'todo' || item.kind === 'plan' || (item.kind === 'section' && item.id === 'todos')) return 'check';
  return 'file';
}

function inspectorNavigationItem(item: RuntimeCenterItemRef, bridge: UseBridge): RuntimeCenterItemRef {
  return item.kind === 'agent' && bridge.runtimeCenter.agents[item.id]?.agent_type !== 'side_question'
    ? { kind: 'section', id: 'agents' } : item;
}

function InspectorTabs({ bridge, inactive = false, onSelect }: { bridge: UseBridge; inactive?: boolean; onSelect: () => void }) {
  const center = bridge.runtimeCenter;
  const tabs = center.tabs.map(item => inspectorNavigationItem(item, bridge))
    .filter((item, index, items) => items.findIndex(other => sameRuntimeCenterItem(item, other)) === index);
  const selected = center.activeItem && inspectorNavigationItem(center.activeItem, bridge);
  const focusTab = (item: RuntimeCenterItemRef) => {
    const key = runtimeCenterItemKey(item);
    const tabs = document.querySelectorAll<HTMLElement>('[data-runtime-inspector-tab]');
    [...tabs].find((tab) => tab.dataset.runtimeInspectorTab === key)?.focus();
  };
  const selectFromKeyboard = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    let target: RuntimeCenterItemRef | undefined;
    if (event.key === 'ArrowLeft') target = tabs[(index - 1 + tabs.length) % tabs.length];
    if (event.key === 'ArrowRight') target = tabs[(index + 1) % tabs.length];
    if (event.key === 'Home') target = tabs[0];
    if (event.key === 'End') target = tabs.at(-1);
    if (!target) return;
    event.preventDefault();
    onSelect();
    bridge.openRuntimeItem(target);
    focusTab(target);
  };
  return (
    <>
    <div className="runtime-inspector-tabs" role="tablist" aria-label={tr('desktop_runtime_inspector_items')}>
      {tabs.map((item, index) => {
        const active = !inactive && sameRuntimeCenterItem(item, selected);
        const key = runtimeCenterItemKey(item);
        return (
          <div key={`${item.kind}:${item.id}`} role="presentation" className="runtime-inspector-tab" data-active={active || undefined}>
            <button type="button" role="tab" id={`runtime-inspector-tab-${encodeURIComponent(key)}`} aria-controls="runtime-inspector-panel" aria-selected={active} tabIndex={active || (inactive && index === 0) ? 0 : -1} data-runtime-inspector-tab={key} data-runtime-inspector-active={active ? 'true' : undefined} onClick={() => { onSelect(); bridge.openRuntimeItem(item); }} onKeyDown={(event) => selectFromKeyboard(event, index)} className="no-drag runtime-inspector-tab-select">{item.kind === 'agent' ? <AgentAvatar agentId={item.id} size={16} /> : <Icon name={item.kind === 'section' && item.id === 'agents' ? 'bot' : tabIcon(item)} size={16} />}<span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{tabLabel(item, bridge)}</span></button>
            <button type="button" className="no-drag runtime-inspector-tab-close" aria-label={tr('desktop_runtime_close_item', tabLabel(item, bridge))} onClick={() => { center.tabs.filter(tab => sameRuntimeCenterItem(inspectorNavigationItem(tab, bridge), item)).forEach(tab => bridge.closeRuntimeItem(tab)); window.requestAnimationFrame(() => (document.querySelector<HTMLElement>('[data-runtime-inspector-active="true"]') ?? document.querySelector<HTMLElement>('.runtime-inspector-landing button') ?? document.querySelector<HTMLElement>('[data-runtime-center-trigger="true"]'))?.focus()); }}><Icon name="x" size={13} /></button>
          </div>
        );
      })}
    </div>
    </>
  );
}

export function TaskDetail({ task, bridge }: { task: TaskRowDto | undefined; bridge: UseBridge }) {
  const t = useT();
  const output = task ? bridge.desktop.taskOutput[task.task_id] : undefined;
  if (!task) return <EmptyRow>{tr('desktop_runtime_task_missing')}</EmptyRow>;
  return (
    <div style={{ padding: 15, overflowY: 'auto' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: statusColor(t, taskSummaryStatus(task)), fontSize: 11 }}><Icon name="activity" size={14} /><span>{taskDisplayStatus(task)}</span></div>
      {task.stage && <div style={{ marginTop: 6, color: t.text3, fontSize: 11 }}>{task.stage}</div>}
      {task.agent_id && <button type="button" onClick={() => bridge.openRuntimeItem({ kind: 'agent', id: task.agent_id! })}>{tr('desktop_runtime_agent_conversation')}</button>}
      <p style={{ margin: '12px 0', color: t.text, fontSize: 13, lineHeight: 1.55 }}>{task.description}</p>
      {output ? <pre className="mono" style={{ margin: 0, padding: 11, borderRadius: 9, background: t.windowBg, border: `0.5px solid ${t.border}`, color: t.text2, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 12, lineHeight: 1.55 }}>{output.content || tr('desktop_runtime_no_output')}{output.truncated ? `\n\n${tr('desktop_runtime_lines_total', output.totalLines)}` : ''}</pre> : <EmptyRow>{tr('desktop_runtime_loading_output')}</EmptyRow>}
    </div>
  );
}

function AgentDetail({ agent, bridge }: { agent: SessionAgentSummaryDto | undefined; bridge: UseBridge }) {
  const t = useT();
  const center = bridge.runtimeCenter;
  const messages = agent ? center.transcripts[agent.agent_id]?.messages : undefined;
  // `Stage` compares `liveItems` by reference to decide whether to recompute its
  // agent anchors, and that anchor map is a dependency of its transcript `rows`
  // memo — so rebuilding the conversation inline on every render defeated both.
  const conversation = useMemo(() => conversationFromMessages(messages ?? []), [messages]);
  if (!agent) return <EmptyRow>{tr('desktop_runtime_agent_missing')}</EmptyRow>;
  const task = orderedTasks(bridge.desktop).find(task => task.agent_id === agent.agent_id);
  const model = bridge.desktop.modelDetails.find(model => model.reference === agent.model || model.model_id === agent.model)?.display_name ?? agent.model;
  const effort = task?.effort;

  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <header className="runtime-agent-header" style={{ '--agent-header-border': t.border, '--agent-header-muted': t.text3, background: t.transcriptBg } as CSSProperties}>
        <button type="button" className="runtime-agent-back" aria-label={tr('desktop_back')} title={tr('plugins_detail_agents')} onClick={() => {
          bridge.openRuntimeItem({ kind: 'section', id: 'agents' });
          window.requestAnimationFrame(() => document.querySelector<HTMLElement>('#runtime-inspector-panel button')?.focus({ preventScroll: true }));
        }}><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M19 12H5m7-7-7 7 7 7" /></svg></button>
        <AgentAvatar agentId={agent.agent_id} size={24} />
        <strong className="runtime-agent-name" title={agent.name || agent.agent_type}>{agent.name || agent.agent_type}</strong>
        {agent.agent_id.startsWith(SIDE_QUESTION_AGENT_PREFIX) && <span className="runtime-agent-status" role="status">{runtimeStatusLabel(agent.status)}</span>}
        {model && <span className="runtime-agent-model" title={[model, effort].filter(Boolean).join(' · ')}>{model}{effort && ` · ${effort.charAt(0).toUpperCase()}${effort.slice(1)}`}</span>}
      </header>
      <Stage onReviewFiles={(id, files, path) => bridge.openRuntimeItem({ kind: 'turn-review', id: `agent:${agent.agent_id}:${id}`, files, path })} liveItems={conversation.items} running={agent.status === 'running'} sessionKey={`agent:${agent.agent_id}`} emptyMessage={tr('desktop_runtime_agent_waiting')}
        visualizationSessionId={bridge.activeSession?.sessionId.startsWith('pending-new:') ? undefined : bridge.activeSession?.sessionId}
        onVisualizationFollowup={bridge.offerVisualizationFollowup} />
    </div>
  );
}

function ResourceDetail({ resource, bridge }: { resource: RuntimeResource | undefined; bridge: UseBridge }) {
  const t = useT();
  const [preview, setPreview] = useState<Awaited<ReturnType<UseBridge['previewWorkspaceFile']>> | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setPreview(null);
    setError(null);
    if (!resource?.path) return undefined;
    let cancelled = false;
    void bridge.previewWorkspaceFile(resource.path).then((value) => {
      if (!cancelled) setPreview(value);
    }).catch((cause: unknown) => {
      if (!cancelled) setError(cause instanceof Error ? cause.message : 'desktop_runtime_preview_failed');
    });
    return () => { cancelled = true; };
  }, [bridge.previewWorkspaceFile, resource?.id, resource?.path]);
  if (!resource) return <EmptyRow>{tr('desktop_runtime_resource_missing')}</EmptyRow>;
  if (resource.kind === 'image' && resource.url) {
    return <div style={{ padding: 15 }}><ImagePreview src={resource.url} alt={resource.name} sessionId={bridge.activeSession?.sessionId} imageStyle={{ aspectRatio: '4 / 3', maxBlockSize: 500, margin: '0 auto', borderRadius: 10, background: t.windowBg }} /><div style={{ marginTop: 10, color: t.text3, fontSize: 11 }}>{resource.name}</div></div>;
  }
  if (resource.kind === 'file') {
    if (error) return <div role="alert" style={{ padding: 15, color: t.danger, fontSize: 11 }}>{error === 'desktop_runtime_preview_failed' ? tr(error) : error}</div>;
    if (!preview) return <EmptyRow>{tr('desktop_runtime_loading_preview')}</EmptyRow>;
    if (preview.kind === 'binary') return <div style={{ padding: 15, color: t.text3, fontSize: 11 }}>{tr('desktop_runtime_binary_size', (preview.size / 1024).toFixed(1))}</div>;
    return <div style={{ minHeight: 0, flex: 1, overflow: 'auto', padding: 15 }}><pre className="mono" style={{ margin: 0, color: t.text2, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 12, lineHeight: 1.6 }}>{preview.content}{preview.truncated ? `\n\n${tr('desktop_runtime_preview_truncated')}` : ''}</pre></div>;
  }
  return <div style={{ padding: 15, color: t.text3, fontSize: 11 }}>{resource.detail ?? tr('desktop_runtime_attachment_metadata')}</div>;
}

function PlanDetail({ selected, plan }: { selected: PlanTaskDto | undefined; plan: readonly PlanTaskDto[] }) {
  const t = useT();
  return (
    <div style={{ minHeight: 0, overflow: 'auto', padding: 15 }}>
      {selected && <div style={{ marginBottom: 16, padding: 12, borderRadius: 10, background: t.surfaceActive, color: t.text, fontSize: 13, lineHeight: 1.5 }}><div style={{ color: t.text3, fontSize: 12, fontWeight: 600, letterSpacing: .15, marginBottom: 5 }}>{runtimeStatusLabel(selected.state)}</div>{selected.subject}</div>}
      <div style={{ color: t.dark ? t.text2 : t.text3, fontSize: 12, fontWeight: 600, letterSpacing: .15, marginBottom: 7 }}>{tr('desktop_runtime_todos')}</div>
      {plan.length === 0 ? <EmptyRow>{tr('desktop_runtime_no_todos')}</EmptyRow> : plan.map((task, index) => <div key={planRuntimeItemId(task, index, plan)} style={{ display: 'flex', gap: 8, padding: '6px 0', color: task.state === 'completed' ? t.text4 : t.text2, fontSize: 12, textDecoration: task.state === 'completed' ? 'line-through' : undefined }}><span style={{ color: task.state === 'completed' ? t.ok : task.state === 'in_progress' ? t.accent : t.text4 }}>●</span><span>{task.subject}</span></div>)}
    </div>
  );
}

export function RuntimeCenterInspector({ bridge, sideChats }: { bridge: UseBridge; sideChats?: SideChatsController }) {
  const t = useT();
  const center = bridge.runtimeCenter;
  const [panelWidth, setPanelWidth] = useState(() => { try { return Math.max(320, Math.min(960, Number(localStorage.getItem('lingxi.inspector.width')) || 390)); } catch { return 390; } });
  const [expanded, setExpanded] = useState(false);
  const [topbarControls, setTopbarControls] = useState<HTMLElement | null>(null);
  useEffect(() => { setTopbarControls(document.getElementById('runtime-inspector-topbar-controls')); }, []);
  const drag = useRef<{ pointerId: number; origin: number; width: number } | null>(null);
  const resize = (width: number, persist = true) => {
    const next = Math.max(320, Math.min(960, window.innerWidth - 280, width));
    setPanelWidth(next);
    if (persist) {
      try { localStorage.setItem('lingxi.inspector.width', String(next)); } catch { /* Storage can be disabled. */ }
    }
    return next;
  };
  const active = center.activeItem;
  const sideOpen = Boolean(sideChats?.open && sideChats.selected);
  const selectInspector = () => { sideChats?.setOpen(false); bridge.setRuntimeInspectorOpen(true); };
  const motion = useInspectorMotion(center.inspectorOpen && !sideOpen, active ? runtimeCenterItemKey(active) : 'landing', bridge.conversation.sessionKey);
  const previousItem = useRef(center.activeItem);
  useEffect(() => {
    if (previousItem.current !== center.activeItem && center.inspectorOpen) sideChats?.setOpen(false);
    previousItem.current = center.activeItem;
  }, [center.activeItem, center.inspectorOpen, sideChats?.setOpen]);
  const plan = center.plan.length > 0 ? center.plan : bridge.conversation.plan;
  const resource = active?.kind === 'resource' ? center.resources.find((entry) => entry.id === active.id) : undefined;
  const task = active?.kind === 'task' ? bridge.desktop.tasks[active.id] : undefined;
  const agent = active?.kind === 'agent' ? center.agents[active.id] : undefined;
  const selectedPlan = (active?.kind === 'plan' || active?.kind === 'todo') ? planRuntimeIndex(plan).byKey.get(active.id) : undefined;
  // [Finding 5, rework round 2] Same ref treatment as the overview panel's
  // `hasActiveTaskRef` -- `task?.status.type` must not sit in the
  // row-refresh effect's dependency array below, or a background poll
  // that ever wiped the map (the pre-`preserve` shape) flips this every
  // cycle and storms. Read fresh on every poll tick instead.
  const taskInFlightRef = useRef(false);
  taskInFlightRef.current = !!task && hasInFlightTask([task]);

  useEffect(() => {
    if (sideOpen || !center.inspectorOpen || !active || active.kind !== 'agent') return undefined;
    const refresh = () => { void bridge.loadSessionAgentTranscript(active.id).catch(() => undefined); };
    refresh();
    if (agent?.status !== 'running') return undefined;
    const timer = setInterval(refresh, 1_500);
    return () => clearInterval(timer);
  }, [sideOpen, center.inspectorOpen, active?.kind, active?.id, agent?.status, bridge.conversation.sessionKey, bridge.loadSessionAgentTranscript]);

  useEffect(() => {
    if (sideOpen || !center.inspectorOpen || !active || active.kind !== 'task' || !task || !bridge.connected) return undefined;
    // Read a complete snapshot on open, resume, reconnect and completion.
    // Paused tasks still need status updates, but their output is stationary.
    const refresh = (incremental = false) => { void bridge.taskOutput(active.id, incremental).catch(() => undefined); };
    refresh(false);
    if (task.status.type !== 'pending' && task.status.type !== 'running') return undefined;
    const timer = setInterval(() => refresh(true), 1_500);
    return () => clearInterval(timer);
  }, [sideOpen, center.inspectorOpen, active?.kind, active?.id, bridge.taskOutput, task?.status.type,
    bridge.connected, bridge.conversation.sessionKey, task?.started_at_ms]);

  // [Finding 5] `task.stage`/`task.status`/`task.description` (rendered by
  // `TaskDetail` and the overview subtitle) only ever change when a fresh
  // `TaskRow` arrives, and the desktop client has no server-pushed row
  // update while a task runs -- `bridge.desktop.tasks[id]` is only as
  // fresh as the last `task_list` pull. Without this, opening a running
  // task's detail pane freezes its stage line at whatever it read on open
  // for the task's entire remaining lifetime, even though the output pane
  // right next to it (the effect above) keeps ticking.
  //
  // [Finding 5, rework round 2] `task?.status.type` is deliberately NOT a
  // dependency here (see `taskInFlightRef` above) -- the effect mounts
  // once per selected task and the interval itself decides per tick
  // whether to poll, so a background refresh flipping the status can never
  // retrigger the effect that issued it.
  //
  // [Finding 22] `!!task` IS a dependency, unlike `task?.status.type`
  // above: the effect body early-returns on `!task`, so if the row is
  // still absent from `bridge.desktop.tasks` the moment this effect last
  // ran (e.g. a task tab selected during the one round-trip window a
  // non-preserve `task_list` refresh empties that map), no interval is
  // ever started, and nothing re-runs this effect when the row lands --
  // `task.stage` then freezes for the rest of the run while the output
  // poll effect above keeps ticking. `!!task` only flips on that one
  // arrival (or a genuine non-preserve wipe), so it cannot reintroduce the
  // per-tick storm `task?.status.type` was excluded to prevent.
  useEffect(() => {
    if (sideOpen || !center.inspectorOpen || center.overviewOpen || !active || active.kind !== 'task' || !task) return undefined;
    return startPollingWhileActive(() => taskInFlightRef.current, bridge.refreshTasks);
  }, [sideOpen, center.inspectorOpen, center.overviewOpen, active?.kind, active?.id, !!task, bridge.refreshTasks]);

  useEffect(() => {
    // The pinned overview already owns discovery polling when both are open.
    if (sideOpen || !center.inspectorOpen || center.overviewOpen || active?.kind !== 'section' || active.id !== 'agents') return undefined;
    void bridge.refreshTasks({ preserve: true }).catch(() => undefined);
    return startPollingWhileActive(() => true, bridge.refreshTasks);
  }, [sideOpen, center.inspectorOpen, center.overviewOpen, active?.kind, active?.id, bridge.refreshTasks]);

  return (
    <>
      {topbarControls && createPortal(<>
        <div className="desktop-toolbar-tabs" style={{ '--inspector-bg': t.stageBg, '--inspector-text': t.text, '--inspector-muted': t.text3, '--inspector-active': t.surfaceHover } as CSSProperties}>
          {center.tabs.length > 0 && <InspectorTabs bridge={bridge} inactive={sideOpen || !center.inspectorOpen} onSelect={selectInspector} />}
          {sideChats && <SideChatTabs controller={sideChats} />}
        </div>
        {center.inspectorOpen && !sideOpen && <button type="button" aria-label={expanded ? tr('desktop_runtime_restore_panel') : tr('desktop_runtime_expand_panel')} className="no-drag desktop-topbar-action" onClick={() => setExpanded(!expanded)} title={expanded ? tr('desktop_runtime_restore_panel') : tr('desktop_runtime_expand_panel')} aria-pressed={expanded}><DesktopIcon name={expanded ? 'collapse' : 'expand'} size={17} /></button>}
      </>, topbarControls)}
    {motion.present && <aside ref={motion.ref} aria-hidden={!center.inspectorOpen || undefined} id="runtime-inspector" className="runtime-inspector" aria-label={tr('desktop_runtime_inspector')} style={{ display: sideOpen ? 'none' : undefined, position: expanded ? 'absolute' : undefined, inset: expanded ? '0 0 0 0' : undefined, zIndex: expanded ? 46 : undefined, width: expanded ? '100%' : panelWidth, minWidth: expanded ? 0 : Math.min(panelWidth, 320), '--inspector-bg': t.stageBg, '--inspector-surface': t.surface, '--inspector-active': t.surfaceActive, '--inspector-text': t.text, '--inspector-muted': t.text3, '--inspector-border': t.border, background: t.stageBg, borderLeft: `1px solid ${t.border}` } as CSSProperties}>
      {!expanded && <div className="no-drag runtime-inspector-resize" role="separator" aria-label={tr('desktop_runtime_resize_panel')} aria-orientation="vertical" aria-valuenow={panelWidth} aria-valuemin={320} aria-valuemax={960} tabIndex={0} onKeyDown={(e) => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); resize(panelWidth + (e.key === 'ArrowLeft' ? 24 : -24)); } }} onPointerDown={(e) => {
        if (!e.isPrimary || e.button !== 0 || (drag.current && e.currentTarget.hasPointerCapture(drag.current.pointerId))) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        // Preserve the grab offset even when the workspace is inset from the window.
        const width = motion.ref.current?.getBoundingClientRect().width ?? panelWidth;
        drag.current = { pointerId: e.pointerId, origin: e.clientX + width, width };
      }} onPointerMove={(e) => {
        const current = drag.current;
        if (current?.pointerId === e.pointerId) current.width = resize(current.origin - e.clientX, false);
      }} onLostPointerCapture={(e) => {
        if (drag.current?.pointerId !== e.pointerId) return;
        resize(drag.current.width);
        drag.current = null;
      }} />}
      <div id="runtime-inspector-panel" className="runtime-inspector-content" data-kind={active?.kind} role={active ? 'tabpanel' : 'region'} aria-label={active ? undefined : tr('session_details_button')} aria-labelledby={active ? `runtime-inspector-tab-${encodeURIComponent(runtimeCenterItemKey(inspectorNavigationItem(active, bridge)))}` : undefined} style={{ minHeight: 0, flex: 1, display: 'flex', flexDirection: 'column', overflow: 'auto' }}>
        {!active && <InspectorTools bridge={bridge} /> }
        {active?.kind === 'turn-review' && <TurnFileReview key={`${active.id}:${active.path ?? ''}`} files={active.files} path={active.path} />}
        {active?.kind === 'section' && <SectionDetail section={active.id} bridge={bridge} />}
        {active?.kind === 'task' && <TaskDetail task={task} bridge={bridge} />}
        {active?.kind === 'agent' && <AgentDetail agent={agent} bridge={bridge} />}
        {active?.kind === 'resource' && <ResourceDetail resource={resource} bridge={bridge} />}
        {(active?.kind === 'plan' || active?.kind === 'todo') && <PlanDetail selected={selectedPlan} plan={plan} />}
        {active?.kind === 'plan-document' && <SubmittedPlanDetail plan={center.submittedPlanState.calls.find((call) => call.id === active.id) ?? (center.submittedPlan?.id === active.id ? center.submittedPlan : undefined)} />}
      </div>
    </aside>}
    </>
  );
}

function InspectorTools({ bridge }: { bridge: UseBridge }) {
  const tools = [
    { id: 'review', icon: 'file', detail: tr('desktop_runtime_tool_review_description') },
    { id: 'agents', icon: 'subagent', detail: tr('desktop_runtime_tool_agents_description') },
    { id: 'todos', icon: 'check', detail: tr('desktop_runtime_tool_todos_description') },
    { id: 'resources', icon: 'resources', detail: tr('desktop_runtime_tool_resources_description') },
    { id: 'plan', icon: 'file', detail: tr('desktop_runtime_tool_plan_description') },
  ] as const;
  return <div className="runtime-inspector-landing">
    <section aria-labelledby="inspector-tools-heading">
      <h2 id="inspector-tools-heading">{tr('apps_category_tools')}</h2>
      <div className="runtime-inspector-tool-grid">
        {tools.map(({ id, icon, detail }) => <button key={id} type="button" className="runtime-inspector-tool" onClick={() => bridge.openRuntimeItem({ kind: 'section', id })}>
          <Icon name={icon} size={20} /><span><strong>{sectionLabel(id)}</strong><small>{detail}</small></span>
        </button>)}
        <button type="button" className="runtime-inspector-tool" aria-label={tr('desktop_runtime_open_summary')} onClick={() => bridge.setRuntimeCenterOverviewOpen(true)}><Icon name="summary-list" size={20} /><span><strong>{tr('desktop_runtime_summary')}</strong><small>{tr('desktop_runtime_summary_description')}</small></span></button>
      </div>
    </section>
    <section aria-labelledby="inspector-resources-heading">
      <h2 id="inspector-resources-heading">{tr('desktop_runtime_session_resources')}</h2>
      {bridge.runtimeCenter.resources.length ? <div className="runtime-inspector-resource-grid">{bridge.runtimeCenter.resources.slice(0, 6).map(resource => <button type="button" key={resource.id} title={resource.path ?? resource.name} onClick={() => bridge.openRuntimeItem({ kind: 'resource', id: resource.id })}><Icon name={resource.kind === 'image' ? 'image' : 'file'} size={24} /><span>{resource.name}</span></button>)}</div> : <p className="runtime-inspector-resource-empty">{tr('desktop_runtime_resources_empty')}</p>}
    </section>
  </div>;
}

function SubmittedPlanDetail({ plan }: { plan: SubmittedPlan | null | undefined }) {
  return plan ? <PlanDocument key={plan.id} content={plan.content} status={planStatusLabel(plan.status)}/> : <div className="runtime-section-detail"><EmptyRow>{tr('desktop_runtime_no_plan')}</EmptyRow></div>;
}

function SubagentGroups({ agents, bridge }: { agents: SessionAgentSummaryDto[]; bridge: UseBridge }) {
  const t = useT();
  const doneStatuses = new Set(['completed', 'failed', 'killed', 'cancelled', 'idle']);
  const sorted = [...agents].sort((a, b) => (b.updated_at_ms ?? 0) - (a.updated_at_ms ?? 0));
  const groups = [
    { label: tr('cron_task_status_active'), agents: sorted.filter((agent) => !doneStatuses.has(agent.status)), empty: tr('desktop_runtime_active_subagents_empty') },
    { label: tr('chat_tool_status_completed'), agents: sorted.filter((agent) => doneStatuses.has(agent.status)), empty: tr('desktop_runtime_done_subagents_empty') },
  ];
  return <div style={{ display: 'grid', gap: 22 }}>
    {groups.map((group) => <section key={group.label} aria-label={tr('desktop_runtime_subagent_group', group.label)}>
      <h3 style={{ margin: '0 9px 8px', color: t.text3, fontSize: 13, fontWeight: 400, fontVariantNumeric: 'tabular-nums' }}>{group.label} · {group.agents.length}</h3>
      {group.agents.length === 0 ? <EmptyRow>{group.empty}</EmptyRow> : group.agents.map((agent) => <OverviewRow
        key={agent.agent_id} icon="subagent" agentId={agent.agent_id} title={agent.name || agent.agent_type}
        subtitle={agent.latest_activity}
        status={agent.status} statusText={runtimeStatusLabel(agent.status, 'agent')}
        onClick={() => bridge.openRuntimeItem({ kind: 'agent', id: agent.agent_id })}
      />)}
    </section>)}
  </div>;
}

function SectionDetail({ section, bridge }: { section: RuntimeCenterSection; bridge: UseBridge }) {
  const center = bridge.runtimeCenter;
  const tasks = orderedTasks(bridge.desktop);
  const agents = standaloneAgents(center.agents, tasks);
  const todos = center.plan.length > 0 ? center.plan : bridge.conversation.plan;
  if (section === 'review') return <GitReview />;
  if (section === 'plan') return <SubmittedPlanDetail plan={center.submittedPlan} />;
  return <div className="runtime-section-detail">
    <h2>{sectionLabel(section)}</h2>
    {section === 'todos' && (todos.length === 0 ? <EmptyRow>{tr('desktop_runtime_no_todos')}</EmptyRow> : todos.map((todo, index) => <OverviewRow key={planRuntimeItemId(todo, index, todos)} icon={todo.state === 'completed' ? 'check' : 'goal'} title={todo.subject} status={todo.state} onClick={() => bridge.openRuntimeItem({ kind: 'todo', id: planRuntimeItemId(todo, index, todos) })} />))}
    {section === 'agents' && <>
      <SubagentGroups agents={agents} bridge={bridge} />
      {tasks.map((task) => {
        const agent = task.agent_id ? center.agents[task.agent_id] : undefined;
        const typeLabel = task.task_type === 'local_bash' ? tr('desktop_runtime_background_shell') : taskAvatarId(task) ? tr('desktop_runtime_background_agent') : tr('desktop_runtime_background_task');
        const subtitle = [typeLabel, agent?.name || agent?.agent_type, task.status.type === 'running' ? task.stage : undefined].filter(Boolean).join(' · ');
        return <OverviewRow key={task.task_id} icon={task.task_type === 'local_bash' ? 'terminal' : 'activity'} agentId={taskAvatarId(task)} title={taskLabel(task)} subtitle={subtitle} status={taskSummaryStatus(task)} statusText={taskDisplayStatus(task)} onClick={() => bridge.openRuntimeItem({ kind: 'task', id: task.task_id })} />;
      })}
    </>}
    {section === 'resources' && (center.resources.length === 0 ? <EmptyRow>{tr('desktop_runtime_input_resources_empty')}</EmptyRow> : center.resources.map((resource) => <OverviewRow key={resource.id} icon={resource.kind === 'image' ? 'image' : 'file'} title={resource.name} subtitle={resource.path ?? resource.detail} onClick={() => bridge.openRuntimeItem({ kind: 'resource', id: resource.id })} />))}
  </div>;
}

export function RuntimeCenter({ bridge }: { bridge: UseBridge }) {
  return <><RuntimeCenterOverview bridge={bridge} /><RuntimeCenterInspector bridge={bridge} /></>;
}

export function runtimeCenterButtonStyle(t: ReturnType<typeof useT>, active: boolean): CSSProperties {
  return { width: 32, height: 32, flexShrink: 0, display: 'grid', placeItems: 'center', borderRadius: 10, border: 0, background: active ? t.surfaceActive : 'transparent', color: active ? t.text : t.text3, cursor: 'pointer' };
}

function sectionLabel(section: RuntimeCenterSection): string { return tr(SECTION_KEYS[section]); }
function planStatusLabel(status: keyof typeof PLAN_STATUS_KEYS): string { return tr(PLAN_STATUS_KEYS[status]); }
function runtimeStatusLabel(status: string, kind: 'agent' | 'shell' = 'agent'): string {
  const label = statusLabel(status, kind);
  const keys: Record<string, string> = {
    pending: 'desktop_runtime_status_pending', running: 'desktop_runtime_status_running', idle: 'desktop_runtime_status_idle',
    done: 'desktop_runtime_status_done', error: 'desktop_runtime_status_error', stopped: 'desktop_runtime_status_stopped',
    failed: 'desktop_runtime_status_failed', killed: 'desktop_runtime_status_killed', cancelled: 'desktop_runtime_status_cancelled',
    in_progress: 'desktop_runtime_status_in_progress', paused: 'desktop_runtime_status_paused', 'awaiting approval': 'desktop_runtime_status_awaiting',
  };
  return keys[label] ? tr(keys[label]!) : label;
}
