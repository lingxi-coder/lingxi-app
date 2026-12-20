import { filterSlashCommands, slashMenuLabel } from '../bridge/slashCommands';
import { commandMenuStyle } from './MentionMenu';
import { CommandIcon } from './CommandIdentity';
import { CommandResultPanel } from './CommandResultPanel';
import { PERMISSION_MODE_OPTIONS } from '../model/permissionModes';
import { ComposerPickers, useComposerMenus, type ComposerPickerBridge } from './BetaDesktop';
import type { UseBridge } from '../bridge/bridgeTypes';
import { useI18n } from '../i18n/useI18n';
import { useCallback, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Stage } from './Stage';
import { PermissionPrompt } from './PermissionPrompt';
import { AskUserQuestionPrompt } from './AskUserQuestionPrompt';
import { Icon } from './Icon';
import { useT } from '../theme/ThemeContext';
import { imageFileToAttachment } from '../bridge/imageInput';
import { MAX_IMAGE_ATTACHMENTS } from '../../shared/imageInput';
import type { SideChatsController } from '../bridge/useSideChats';

export function SideChatPanel({ controller, bridge, onOpenProviderSettings }: { controller: SideChatsController; bridge: UseBridge; onOpenProviderSettings(providerId: string, model: string, restoreFocus: () => void): void }) {
  const { tr } = useI18n();
  const t = useT();
  const imageInput = useRef<HTMLInputElement>(null);
  const [width, setWidth] = useState(440);
  const [notice, setNotice] = useState<string>();
  const menus = useComposerMenus();
  const input = useRef<HTMLTextAreaElement>(null);
  const [editing, setEditing] = useState(false);
  const [cursor, setCursor] = useState(0);
  const side = controller.selected;
  if (!controller.open || !side) return null;

  const query = editing && !side.restoring && !side.closing && !menus.modelOpen && !menus.permissionOpen
    ? /^\s*\/([^\s/]*)$/.exec(side.draft)?.[1] : undefined;
  const matches = query === undefined ? [] : filterSlashCommands([
    { name: 'plan', source: 'builtin', description: tr('desktop_chat_permission_plan_description') },
    { name: 'permissions', aliases: ['allowed-tools'], source: 'builtin', description: tr('desktop_change_permissions') },
    { name: 'model', source: 'builtin', description: tr('desktop_chat_model_settings') },
    { name: 'effort', source: 'builtin', description: tr('desktop_reasoning_effort') },
    ...side.desktop.slashCommands,
  ], query);
  const choose = (name: string) => {
    controller.draft(side.id, '/' + name + ' ');
    input.current?.focus();
  };
  const sending = controller.busy;
  const pending = side.conversation.running || side.queued.length > 0;
  const empty = side.conversation.items.length === 0 && !pending;
  const act = (operation: Promise<unknown>) => { void operation.catch((error: Error) => setNotice(error.message)); };
  const attach = async (files: File[]) => {
    if (side.images.length + files.length > MAX_IMAGE_ATTACHMENTS) { setNotice(tr('desktop_chat_image_limit', MAX_IMAGE_ATTACHMENTS)); return; }
    try { const images = await Promise.all(files.map(imageFileToAttachment)); controller.images(side.id, [...side.images, ...images]); }
    catch (error) { setNotice(String(error)); }
  };
  const send = async () => {
    if (!side.draft.trim() || sending || side.restoring || side.closing) return;
    if (pending && side.draft.trimStart().startsWith('/')) return setNotice(tr('desktop_chat_slash_wait'));
    if (pending && side.images.length) return setNotice(tr('desktop_chat_pending_images'));
    setNotice(undefined);
    try {
      const local = /^\/(model|effort|permissions|allowed-tools)(?:\s+([\s\S]+))?$/.exec(side.draft.trim());
      if (local) {
        const [, name, arg] = local;
        if (!arg) {
          if (name === 'model' || name === 'effort') {
            menus.setModelOpen(true);
            menus.setModelSubmenu(name);
          } else menus.setPermissionOpen(true);
          controller.draft(side.id, '');
        } else {
          const mode = PERMISSION_MODE_OPTIONS.find(option => option.id === arg);
          const selection = ['auto', 'unset'].includes(arg) ? { type: 'automatic' } : { type: 'level', id: arg };
          const command = name === 'model' ? { type: 'set_model', model: arg }
            : name === 'effort' ? { type: 'set_reasoning_selection', selection }
            : mode ? { type: 'set_permission_mode', mode: mode.id } : null;
          if (!command) { menus.setPermissionOpen(true); return; }
          await controller.submit(side, command, side.draft);
        }
      } else await controller.sendPrompt(side);
    } catch (error) { setNotice(String(error)); }
  };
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
      </div> : <Stage liveItems={side.queued.length ? [...side.conversation.items, ...side.queued] : side.conversation.items} running={side.conversation.running} apiRetry={side.desktop.apiRetry} sessionKey={`side:${side.id}`} emptyMessage={tr('desktop_navigation_side_empty')} />}
      <div className="side-chat-interactions">
        <PermissionPrompt allowPersistentRules={false} request={side.permissions[0] ?? null} onApprove={(request_id, response) => act(controller.submit(side, { type: 'approve_permission', request_id, response }))} onDeny={(request_id) => act(controller.submit(side, { type: 'deny_permission', request_id }))} />
        {side.questions[0] ? <AskUserQuestionPrompt request={side.questions[0]} onSubmit={(request_id, answers) => act(controller.submit(side, { type: 'answer_ask_user_question', request_id, answers }))} onCancel={(request_id) => act(controller.submit(side, { type: 'cancel_ask_user_question', request_id }))} /> : null}
      </div>
    </div>
    <div className="side-chat-composer-area">
      {(notice || side.error || side.closing) ? <div role="status" className="side-chat-notice">{notice ?? side.error ?? tr('desktop_navigation_closing_side')}</div> : null}
      <div className="side-chat-composer beta-composer">
        {matches.length > 0 ? <div className="slash-command-menu" style={commandMenuStyle(t)}>
          <div className="slash-command-list" role="listbox" aria-label={tr('slash_commands_title')}>
            {matches.map((entry, index) => <button key={entry.name} type="button" className="slash-command-row"
              role="option" aria-selected={index === cursor} onMouseDown={event => event.preventDefault()}
              onClick={() => choose(entry.name)}>
              <CommandIcon command={entry.name} size={32} />
              <span className="slash-command-copy">
                <span className="slash-command-name">/{entry.name}</span>
                <span className="slash-command-description">{slashMenuLabel(entry)}</span>
              </span>
            </button>)}
          </div>
        </div> : side.conversation.commandResult && !menus.modelOpen && !menus.permissionOpen
          ? <CommandResultPanel item={side.conversation.commandResult} onClose={() => controller.dismissResult(side.id)} /> : null}
        <input ref={imageInput} type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden onChange={(event) => { void attach(Array.from(event.target.files ?? [])); event.target.value = ''; }} />
        {side.images.length ? <div className="side-chat-images">{side.images.map((image) => <button key={image.id} title={tr('desktop_chat_remove_named', image.name)} aria-label={tr('desktop_chat_remove_named', image.name)} onClick={() => controller.images(side.id, side.images.filter((entry) => entry.id !== image.id))}><img src={image.previewUrl} alt={image.name} /><span>×</span></button>)}</div> : null}
        <div className="composer-input-view"><textarea ref={input} onFocus={() => setEditing(true)} onBlur={() => setEditing(false)} rows={1} className="beta-rich-prompt" aria-label={tr('desktop_navigation_side_message')} onPaste={(event) => { const files = Array.from(event.clipboardData.files).filter((file) => file.type.startsWith('image/')); if (files.length) { event.preventDefault(); void attach(files); } }} placeholder={tr('desktop_navigation_ask_lingxi')} value={side.draft} disabled={side.closing || side.restoring} onChange={(event) => {
          setEditing(true);
          setCursor(0);
          controller.draft(side.id, event.target.value);
        }} onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.shiftKey) return;
          if (matches.length) {
            if (event.key === 'Escape') { event.preventDefault(); setEditing(false); return; }
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              const next = (cursor + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length;
              setCursor(next);
              event.currentTarget.closest('.side-chat-composer')?.querySelectorAll('.slash-command-row')[next]?.scrollIntoView({ block: 'nearest' });
              return;
            }
            const selected = matches[cursor];
            if (selected && (event.key === 'Tab' || (event.key === 'Enter' && selected.name !== query))) {
              event.preventDefault(); choose(selected.name); return;
            }
          }
          if (event.key === 'Enter') { event.preventDefault(); void send(); }
        }} /></div>
        <div className="side-chat-controls composer-toolbar">
          <button title={tr('desktop_navigation_attach_image')} aria-label={tr('desktop_navigation_attach_side_image')} disabled={side.closing || side.restoring} onClick={() => imageInput.current?.click()}><Icon name="plus" size={20} /></button>
          <SidePickers busy={sending} menus={menus} key={side.id} side={side} bridge={bridge} submit={controller.submit} onOpenProviderSettings={onOpenProviderSettings} />
          {side.conversation.running && !side.draft.trim() ? <button className="side-chat-send" aria-label={tr('desktop_navigation_stop_side')} title={tr('desktop_navigation_stop_side')} disabled={side.closing || side.restoring} onClick={() => act(controller.submit(side, { type: 'cancel' }))}><Icon name="stop" size={16} /></button> : <button className="side-chat-send" aria-label={pending ? tr('desktop_send_pending') : tr('desktop_navigation_send_side')} title={pending ? tr('desktop_send_as_pending') : tr('composer_send')} disabled={sending || side.restoring || side.closing || !side.draft.trim()} onClick={() => void send()}><Icon name="arrowU" size={18} /></button>}
        </div>
      </div>
    </div>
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
      <Icon name="chatPlus" size={16} />
      <select aria-label={tr('desktop_navigation_select_side')} value={side.id} onClick={() => controller.setOpen(true)} onChange={(event) => { controller.select(event.target.value); controller.setOpen(true); setError(undefined); }}>
        {controller.sides.map((entry, index) => <option key={entry.id} value={entry.id}>{tr('desktop_navigation_side_number', index + 1)}</option>)}
      </select>
      <button type="button" title={side.closing ? tr('desktop_navigation_retry_end_side') : tr('desktop_navigation_end_side')} aria-label={tr('desktop_navigation_end_side')} disabled={side.ending || side.restoring} onClick={() => act(controller.end(side))}><Icon name="x" size={12} /></button>
    </div>}
    <button type="button" className="desktop-topbar-action" title={tr('desktop_navigation_new_side')} aria-label={tr('desktop_navigation_new_side')} onClick={() => act(controller.create())}><Icon name="plus" size={18} /></button>
    {error && <span className="side-chat-toolbar-error" role="status" title={error}>{error}</span>}
  </div>;
}

function SidePickers({ busy, menus, side, bridge, submit, onOpenProviderSettings }: {
  busy: boolean;
  menus: ReturnType<typeof useComposerMenus>;
  side: NonNullable<SideChatsController['selected']>;
  bridge: UseBridge;
  submit: SideChatsController['submit'];
  onOpenProviderSettings(providerId: string, model: string, restoreFocus: () => void): void;
}) {
  const { tr } = useI18n();
  const ready = !busy && !side.closing && !side.restoring;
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
  const picker: ComposerPickerBridge = {
    bootstrap: bridge.bootstrap,
    providerAccountsRefreshing: bridge.providerAccountsRefreshing,
    desktop: {
      ...side.desktop,
      currentModel: side.desktop.currentModel ?? side.desktop.conversationControls?.qualified_model ?? null,
      providerModelCatalog: bridge.desktop.providerModelCatalog,
      models, modelDetails,
    },
    refreshModelPicker: refresh,
    setModel: async model => { await submit(side, { type: 'set_model', model }); },
    setPermissionMode: async mode => { await submit(side, { type: 'set_permission_mode', mode }); },
    setReasoningSelection: async selection => { await submit(side, { type: 'set_reasoning_selection', selection }); },
  };
  return <ComposerPickers bridge={picker} ready={ready} modelControlReady={ready} menus={menus} onOpenProviderSettings={onOpenProviderSettings}>
    <span className="side-chat-context" title={tr('desktop_navigation_parent_snapshot_description')} aria-label={tr('desktop_navigation_parent_snapshot')}><Icon name="clock" size={18} /><span className="side-chat-control-label">{tr('desktop_navigation_parent_context')}</span></span>
  </ComposerPickers>;
}
