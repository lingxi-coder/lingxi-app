import { BetaComposer } from './BetaDesktop';
import type { UseBridge } from '../bridge/bridgeTypes';
import { useI18n } from '../i18n/useI18n';
import { useCallback, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Stage } from './Stage';
import { PermissionPrompt } from './PermissionPrompt';
import { AskUserQuestionPrompt } from './AskUserQuestionPrompt';
import { Icon } from './Icon';
import { useT } from '../theme/ThemeContext';
import type { SideChatsController } from '../bridge/useSideChats';

export function SideChatPanel({ controller, bridge, onOpenSettingsPage, onOpenProviderSettings }: { onOpenSettingsPage(pageId: string): void; controller: SideChatsController; bridge: UseBridge; onOpenProviderSettings(providerId: string, model: string, restoreFocus: () => void): void }) {
  const { tr } = useI18n();
  const t = useT();
  const [width, setWidth] = useState(440);
  const [notice, setNotice] = useState<string>();
  const side = controller.selected;
  const items = side?.conversation.items;
  const queued = side?.queued;
  const start = side?.historyStart ?? 0;
  const history = useMemo(() => ({ before: start > 0, loading: false as const }), [start]);
  const liveItems = useMemo(() => {
    const visible = start ? items?.slice(start) : items;
    return visible && queued?.length ? [...visible, ...queued] : visible ?? [];
  }, [items, queued, start]);
  if (!controller.open || !side) return null;
  const empty = !side.conversation.items.length && !side.conversation.running && !side.queued.length;
  const act = (operation: Promise<unknown>) => { void operation.catch((error: Error) => setNotice(error.message)); };
  return <aside id="side-chat-panel" className="side-chat-panel no-drag" aria-label={tr('desktop_navigation_side_chat')} style={{ width, '--side-bg': t.stageBg, '--side-text': t.text, '--side-muted': t.text3, '--side-border': t.border, '--side-hover': t.surfaceHover, '--side-surface': t.surface, '--side-border-strong': t.borderStrong, '--side-accent': t.accent, '--side-active': t.surfaceActive, '--side-faint': t.text4 } as CSSProperties}>
    <div className="side-chat-resize" role="separator" aria-label={tr('desktop_navigation_resize_side')} aria-orientation="vertical" tabIndex={0} aria-valuemin={320} aria-valuemax={800} aria-valuenow={width}
      onKeyDown={(event) => { if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); setWidth((current) => Math.max(320, Math.min(800, current + (event.key === 'ArrowLeft' ? 16 : -16)))); } }}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        const startX = event.clientX; const startWidth = width; const target = event.currentTarget;
        const move = (next: PointerEvent) => setWidth(Math.max(320, Math.min(800, startWidth + startX - next.clientX)));
        const end = () => { target.removeEventListener('pointermove', move); target.removeEventListener('pointerup', end); target.removeEventListener('pointercancel', end); };
        target.addEventListener('pointermove', move); target.addEventListener('pointerup', end); target.addEventListener('pointercancel', end);
      }} />
    <div className="side-chat-body">
      {empty ? <div className="side-chat-empty" role="status">
        <Icon name="chatPlus" size={32} stroke={1.65} />
        <h2>{tr('desktop_navigation_side_chat')}</h2>
        <p>{tr('desktop_navigation_side_temporary')}</p>
      </div> : <Stage history={history} onLoadMoreHistory={controller.loadMoreHistory} liveItems={liveItems} running={side.conversation.running} apiRetry={side.desktop.apiRetry} sessionKey={`side:${side.id}`} emptyMessage={tr('desktop_navigation_side_empty')} />}
      <div className="side-chat-interactions">
        <PermissionPrompt allowPersistentRules={false} request={side.permissions[0] ?? null} onApprove={(request_id, response) => act(controller.submit(side, { type: 'approve_permission', request_id, response }))} onDeny={(request_id) => act(controller.submit(side, { type: 'deny_permission', request_id }))} />
        {side.questions[0] ? <AskUserQuestionPrompt request={side.questions[0]} onSubmit={(request_id, answers) => act(controller.submit(side, { type: 'answer_ask_user_question', request_id, answers }))} onCancel={(request_id) => act(controller.submit(side, { type: 'cancel_ask_user_question', request_id }))} /> : null}
      </div>
    </div>
    {(notice || side.error || side.closing) && <div role="status" className="side-chat-notice">{notice ?? side.error ?? tr('desktop_navigation_closing_side')}</div>}
    <SideComposer controller={controller} side={side} bridge={bridge} onOpenSettingsPage={onOpenSettingsPage} onOpenProviderSettings={onOpenProviderSettings} />
  </aside>;
}

/** Side-chat navigation shares the window toolbar with resource tabs. */
export function SideChatTabs({ controller }: { controller: SideChatsController }) {
  const { tr } = useI18n();
  const [error, setError] = useState<string>();
  const side = controller.selected;
  const act = (operation: Promise<unknown>) => { setError(undefined); void operation.catch((cause: Error) => setError(cause.message)); };
  return <div className="side-chat-toolbar no-drag">
    {side && <div className="side-chat-tab" data-active={controller.open || undefined}>
      <span aria-label={tr('desktop_navigation_parent_context')} title={tr('desktop_navigation_parent_snapshot_description')}><Icon name="chatPlus" size={16} /></span>
      <select aria-label={tr('desktop_navigation_select_side')} value={side.id} onClick={() => controller.setOpen(true)} onChange={(event) => { controller.select(event.target.value); controller.setOpen(true); setError(undefined); }}>
        {controller.sides.map((entry, index) => <option key={entry.id} value={entry.id}>{tr('desktop_navigation_side_number', index + 1)}</option>)}
      </select>
      {side.restoreFailed && <button type="button" disabled={side.ending} onClick={() => act(controller.retrySide(side))}>{tr('desktop_history_retry')}</button>}
      <button type="button" title={side.closing ? tr('desktop_navigation_retry_end_side') : tr('desktop_navigation_end_side')} aria-label={tr('desktop_navigation_end_side')} disabled={side.ending || (side.restoring && !side.restoreFailed)} onClick={() => act(controller.end(side))}><Icon name="x" size={12} /></button>
    </div>}
    <button type="button" className="desktop-topbar-action" title={tr('desktop_navigation_new_side')} aria-label={tr('desktop_navigation_new_side')} onClick={() => act(controller.create())}><Icon name="plus" size={18} /></button>
    {error && <span className="side-chat-toolbar-error" role="status" title={error}>{error}</span>}
  </div>;
}

function SideComposer({ controller, side, bridge, onOpenSettingsPage, onOpenProviderSettings }: {
  controller: SideChatsController;
  onOpenSettingsPage(pageId: string): void;
  side: NonNullable<SideChatsController['selected']>;
  bridge: UseBridge;
  onOpenProviderSettings(providerId: string, model: string, restoreFocus: () => void): void;
}) {
  const { tr } = useI18n();
  const { submit } = controller;
  const ready = !controller.busy && !side.closing && !side.restoring;
  const [cancelling, setCancelling] = useState(false);
  const { refreshModelPicker } = bridge;
  const latest = useRef(side);
  latest.current = side;
  const refresh = useCallback(async () => {
    await Promise.all([
      refreshModelPicker(),
      submit(latest.current, { type: 'list_models' }),
      submit(latest.current, { type: 'get_conversation_controls' }),
    ]);
  }, [refreshModelPicker, submit]);
  const models = useMemo(() => [...new Set([...side.desktop.models, ...bridge.desktop.models])],
    [side.desktop.models, bridge.desktop.models]);
  const modelDetails = useMemo(() => [...bridge.desktop.modelDetails, ...side.desktop.modelDetails],
    [bridge.desktop.modelDetails, side.desktop.modelDetails]);
  const refreshSlashCommands = useCallback(async () => {
    await submit(latest.current, { type: 'refresh_listings', which: [{ type: 'slash_commands' }] });
  }, [submit]);
  const child: UseBridge = {
    ...bridge,
    conversation: side.conversation,
    running: side.conversation.running || side.queued.length > 0,
    isCancelling: cancelling,
    linkDraft: null, visualizationFollowup: null, usage: side.conversation.usage,
    refreshSlashCommands,
    dismissCommandResult: () => controller.dismissResult(side.id),
    cancel: async () => {
      if (cancelling) return;
      setCancelling(true);
      try { await submit(side, { type: 'cancel' }); }
      finally { setCancelling(false); }
    },
    desktop: {
      ...side.desktop,
      slashCommands: [
        { name: 'plan', source: 'builtin', description: tr('desktop_chat_permission_plan_description') },
        { name: 'permissions', aliases: ['allowed-tools'], source: 'builtin', description: tr('desktop_change_permissions') },
        { name: 'model', source: 'builtin', description: tr('desktop_chat_model_settings') },
        { name: 'effort', source: 'builtin', description: tr('desktop_reasoning_effort') },
        ...side.desktop.slashCommands,
      ],
      currentModel: side.desktop.currentModel ?? side.desktop.conversationControls?.qualified_model ?? null,
      providerModelCatalog: bridge.desktop.providerModelCatalog,
      models, modelDetails,
    },
    refreshModelPicker: refresh,
    setModel: async model => { await submit(side, { type: 'set_model', model }); },
    setPlanMode: async enabled => { await submit(side, { type: 'set_plan_mode', enabled }); },
    setPermissionMode: async mode => { await submit(side, { type: 'set_permission_mode', mode }); },
    setReasoningSelection: async selection => { await submit(side, { type: 'set_reasoning_selection', selection }); },
  };
  return <BetaComposer bridge={child} ready={ready} sideChat={{ controller, side }}
    onOpenSettingsPage={onOpenSettingsPage} onOpenSettings={() => onOpenSettingsPage('general')}
    onOpenProviderSettings={onOpenProviderSettings} onSetTheme={() => onOpenSettingsPage('appearance')} />;
}
