import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { PermissionMenuChoice } from '../../../../packages/chat-ui/PermissionMenuChoice';
import type { ConversationControlsDto, PermissionModeId, ReasoningSelectionDto } from '@lingxi/bridge-client';
import type { ModelsListResult } from '@lingxi/bridge-client/remote';
import type { Locale } from '../utils/locale';
import { selectablePermissionModes, type RemoteClient, type SessionController } from './remoteClient';
import { ComposerMenuIcon as Icon } from '../../../../packages/chat-ui/ComposerMenuIcon';
import { MODEL_PICKER_MENU_WIDTH, MODEL_PICKER_SUBMENU_GAP, modelPickerSubmenuPlacement } from '../../../../packages/chat-ui/modelPickerPlacement';
import { t, type StringKey } from './strings';
import { displayText } from './text';

const PERMISSIONS = {
  default: ['permissionAsk', 'permissionAskShort', 'permissionAskDescription', 'hand'],
  acceptEdits: ['modeAcceptEdits', 'modeAcceptEdits', 'permissionEditsDescription', 'pencil'],
  plan: ['permissionPlanMenu', 'modePlan', 'permissionPlanDescription', 'file'],
  auto: ['permissionAuto', 'modeAuto', 'permissionAutoDescription', 'shieldCheck'],
  dontAsk: ['modeDontAsk', 'modeDontAsk', 'permissionDontAskDescription', 'lock'],
} as const satisfies Partial<Record<PermissionModeId, readonly [StringKey, StringKey, StringKey, string]>>;

const EFFORT_LEVELS = new Map<string, StringKey>([
  ['minimal', 'effortMinimal'],
  ['low', 'effortLow'],
  ['medium', 'effortMedium'],
  ['high', 'effortHigh'],
  ['xhigh', 'effortExtraHigh'],
  ['extra_high', 'effortExtraHigh'],
  ['max', 'effortMax'],
]);

const MENU_LIFT = 9;
const MODEL_LIST_WIDTH = 390;
const EFFORT_LIST_WIDTH = 300;

function permissionMode(mode: PermissionModeId) {
  return mode in PERMISSIONS ? PERMISSIONS[mode as keyof typeof PERMISSIONS] : undefined;
}

function effortLabel(locale: Locale, selection: ReasoningSelectionDto): string {
  switch (selection.type) {
    case 'automatic': return t(locale, 'effortAutomatic');
    case 'disabled': return t(locale, 'effortDisabled');
    case 'enabled': return t(locale, 'effortEnabled');
    case 'level': {
      const label = EFFORT_LEVELS.get(selection.id);
      return label ? t(locale, label) : displayText(selection.id, 30).replace(/[-_]/g, ' ').replace(/\b\w/g, letter => letter.toUpperCase());
    }
    case 'token_budget': return t(locale, 'effortTokens', { tokens: selection.tokens.toLocaleString(locale) });
  }
}

interface ControlsProps {
  locale: Locale;
  client: RemoteClient;
  controller: SessionController;
  controls: ConversationControlsDto | undefined;
  disabled: boolean;
}

type Menu = 'permission' | 'model';
type Submenu = 'models' | 'effort';

function focusMenuItem(menu: HTMLElement, key: string) {
  const items = [...menu.querySelectorAll<HTMLButtonElement>('button[data-menu-item]:enabled')];
  const index = items.findIndex(item => item === document.activeElement);
  const next = key === 'Home' ? 0 : key === 'End' ? items.length - 1
    : key === 'ArrowUp' ? (index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length)
    : (index + 1) % items.length;
  const item = items[next];
  if (item) item.focus();
  else menu.focus();
}

function menuKeys(event: KeyboardEvent<HTMLElement>) {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  if (event.target instanceof HTMLInputElement && event.key !== 'ArrowDown') return;
  event.preventDefault();
  focusMenuItem(event.currentTarget, event.key);
}

/** The Desktop picker layout, wired to the connected session's allowed controls. */
export function Controls({ locale, client, controller, controls, disabled }: ControlsProps) {
  const [models, setModels] = useState<ModelsListResult | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState<Menu | null>(null);
  const [submenu, setSubmenu] = useState<Submenu | null>(null);
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [query, setQuery] = useState('');
  const [geometry, setGeometry] = useState<{ left: number; right: number; boundaryLeft: number; permissionWidth: number; bottom: number; height: number }>();
  const toolbar = useRef<HTMLDivElement>(null);
  const permissionTrigger = useRef<HTMLButtonElement>(null);
  const modelTrigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const detail = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const submenuTrigger = useRef<HTMLButtonElement | null>(null);
  const enterMenu = useRef<string>();
  const menuId = useId();

  useEffect(() => {
    let live = true;
    if (!disabled) void client.models().then(result => live && setModels(result), () => undefined);
    return () => { live = false; };
  }, [client, disabled, catalogRevision]);

  const trigger = open === 'permission' ? permissionTrigger : modelTrigger;
  const dismiss = (restoreFocus = false) => {
    setOpen(null);
    setSubmenu(null);
    setQuery('');
    if (restoreFocus) trigger.current?.focus();
  };

  useLayoutEffect(() => {
    if (open === null) return;
    const measure = () => {
      const anchor = trigger.current;
      if (!anchor) return;
      const bounds = anchor.getBoundingClientRect();
      const workspace = anchor.closest('.rc-device-detail')?.getBoundingClientRect();
      const boundaryLeft = Math.max(12, (workspace?.left ?? 0) + 12);
      const boundaryRight = Math.min(window.innerWidth - 12, (workspace?.right ?? window.innerWidth) - 12);
      const permissionWidth = Math.min(480, boundaryRight - boundaryLeft);
      setGeometry({
        left: Math.max(boundaryLeft, Math.min(bounds.left, boundaryRight - permissionWidth)),
        right: Math.min(bounds.right, boundaryRight),
        boundaryLeft,
        permissionWidth,
        bottom: window.innerHeight - bounds.top + MENU_LIFT,
        height: Math.max(80, bounds.top - 16),
      });
    };
    measure();
    window.addEventListener('resize', measure);
    window.visualViewport?.addEventListener('resize', measure);
    return () => {
      window.removeEventListener('resize', measure);
      window.visualViewport?.removeEventListener('resize', measure);
    };
  }, [open, trigger]);

  useLayoutEffect(() => {
    if (open === null || !geometry) return;
    if (submenu === 'models') search.current?.focus();
    else if (submenu === 'effort' && detail.current) focusMenuItem(detail.current, 'Home');
    else if (enterMenu.current && popup.current) {
      focusMenuItem(popup.current, enterMenu.current);
      enterMenu.current = undefined;
    }
  }, [open, submenu, geometry]);

  useEffect(() => {
    if (open === null) return;
    if (disabled || controls === undefined) { dismiss(); return; }
    const outside = (event: Event) => {
      const target = event.target as Node;
      if (![toolbar.current, popup.current, detail.current].some(element => element?.contains(target))) dismiss();
    };
    const keydown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Tab' && [popup.current, detail.current].some(element => element?.contains(document.activeElement))) {
        dismiss(true);
        return;
      }
      if (event.key !== 'Escape') return;
      event.preventDefault();
      if (submenu === 'models' && query) { setQuery(''); return; }
      if (submenu !== null) back();
      else dismiss(true);
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', keydown);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', keydown);
    };
  }, [open, submenu, query, disabled, controls === undefined]);

  const reference = controls?.qualified_model;
  const details = useMemo(() => new Map(models?.details?.map(detail => [detail.reference, detail])), [models]);
  const modelLabel = (reference: string) => displayText(details.get(reference)?.display_name || reference, 80);
  const needle = query.trim().toLocaleLowerCase();
  const showModels = open === 'model' && submenu === 'models' && !!controls;
  const groups = useMemo(() => {
    const groups = new Map<string, string[]>();
    if (!showModels) return groups;
    const current = reference;
    for (const reference of new Set([...(models?.models ?? []), ...(current ? [current] : [])])) {
      const provider = details.get(reference)?.provider_label || (reference.includes('/') ? reference.split('/')[0] : t(locale, 'otherModels'));
      if (needle && ![reference, modelLabel(reference), provider].some(text => text.toLocaleLowerCase().includes(needle))) continue;
      const group = displayText(provider, 60);
      const entries = groups.get(group);
      if (entries) entries.push(reference);
      else groups.set(group, [reference]);
    }
    return groups;
  }, [showModels, models, details, reference, needle, locale]);

  if (controls === undefined) return null;

  const apply = (action: Promise<void>): void => {
    setFailed(false);
    void action.catch(() => setFailed(true));
  };

  const toggle = (menu: Menu, focus?: string) => {
    if (open === menu) {
      if (focus && popup.current) focusMenuItem(popup.current, focus);
      else dismiss();
      return;
    }
    enterMenu.current = focus;
    setSubmenu(null);
    setQuery('');
    setOpen(menu);
    if (menu === 'model') setCatalogRevision(revision => revision + 1);
  };
  const triggerKeys = (menu: Menu, event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      toggle(menu, event.key === 'ArrowUp' ? 'End' : 'Home');
    }
  };
  const showSubmenu = (next: Submenu, button: HTMLButtonElement) => {
    if (submenu === next) {
      setSubmenu(null);
      return;
    }
    submenuTrigger.current = button;
    setQuery('');
    setSubmenu(next);
  };
  const back = () => {
    setSubmenu(null);
    setQuery('');
    // The trigger is hidden in narrow drill-down until the parent renders again.
    requestAnimationFrame(() => submenuTrigger.current?.focus());
  };

  const reasoning = controls.reasoning;
  const selectedReasoning = reasoning.effective ?? reasoning.requested;
  const effortOptions = reasoning.spec.options.filter(({ selection }) => selection.type !== 'automatic' && selection.type !== 'disabled');
  const current = controls.qualified_model;
  const currentMode = permissionMode(controls.permission.requested);
  const modes = selectablePermissionModes(controls);
  const rootLabel = t(locale, open === 'permission' ? 'permissionMode' : 'modelSettings');
  const placement = geometry && modelPickerSubmenuPlacement(submenu === 'models' ? MODEL_LIST_WIDTH : EFFORT_LIST_WIDTH,
    { anchorRight: geometry.right, boundaryLeft: geometry.boundaryLeft });
  const drillDown = open === 'model' && submenu !== null && placement?.right === 0;

  const selection = (label: string, selected: boolean) => <>
    <span className="rc-menu-text">{label}</span>
    {selected && <Icon name="check" size={14} stroke={2.2} />}
  </>;

  let menus: ReactNode = null;
  if (open !== null && geometry) {
    const style = open === 'permission'
      ? { left: geometry.left, width: geometry.permissionWidth }
      : { left: Math.max(geometry.boundaryLeft, geometry.right - MODEL_PICKER_MENU_WIDTH),
        width: Math.min(MODEL_PICKER_MENU_WIDTH, geometry.right - geometry.boundaryLeft) };
    menus = createPortal(<>
      <div ref={popup} id={menuId} hidden={drillDown} className="rc-picker-menu" aria-label={rootLabel} role="menu"
        style={{ ...style, bottom: geometry.bottom, maxHeight: Math.min(470, geometry.height) }} onKeyDown={menuKeys}>
        {open === 'permission' ? <>
          <strong className="rc-picker-heading">{t(locale, 'approvalQuestion')}</strong>
          <div role="group" aria-label={rootLabel}>
            {modes.map(mode => {
              const presentation = permissionMode(mode);
              if (!presentation) return null;
              const [label, , description, icon] = presentation;
              const selected = controls.permission.requested === mode;
              return <PermissionMenuChoice key={mode} tabIndex={-1} data-menu-item selected={selected}
                label={t(locale, label)} description={t(locale, description)}
                icon={<Icon name={icon} size={19} stroke={1.65} />}
                check={<Icon name="check" size={16} stroke={2.2} />}
                onClick={() => {
                  if (!selected) apply(controller.setPermissionMode(mode));
                  dismiss(true);
                }} />;
            })}
          </div>
        </> : <>
          {(['models', 'effort'] as const).map(which => (
            <button key={which} type="button" role="menuitem" tabIndex={-1} data-menu-item aria-haspopup="menu"
              aria-expanded={submenu === which}
              className="rc-menu-choice rc-submenu-choice"
              onClick={event => showSubmenu(which, event.currentTarget)}
              onKeyDown={event => {
                if (event.key !== 'ArrowRight') return;
                event.preventDefault();
                if (submenu === which) (which === 'models' ? search.current : detail.current?.querySelector<HTMLButtonElement>('[data-menu-item]:enabled'))?.focus();
                else showSubmenu(which, event.currentTarget);
              }}>
              <span>{t(locale, which === 'models' ? 'model' : 'effort')}</span>
              <small>{which === 'models' ? modelLabel(current) : effortLabel(locale, selectedReasoning)}</small>
              <Icon name="chevronR" size={14} stroke={1.8} />
            </button>
          ))}
        </>}
      </div>
      {submenu !== null && placement && (
        <div ref={detail} className="rc-picker-menu rc-picker-submenu" role="menu" tabIndex={-1}
          aria-label={t(locale, submenu === 'models' ? 'model' : 'effort')}
          style={{ left: geometry.right - placement.right - placement.width, width: placement.width,
            bottom: geometry.bottom + (placement.right ? MODEL_PICKER_SUBMENU_GAP : 0),
            maxHeight: Math.min(500, geometry.height - (placement.right ? MODEL_PICKER_SUBMENU_GAP : 0)) }}
          onKeyDown={event => {
            if (event.key === 'ArrowLeft' && !(event.target instanceof HTMLInputElement)) {
              event.preventDefault();
              back();
            } else menuKeys(event);
          }}>
          {drillDown ? <button type="button" className="rc-picker-heading rc-picker-back" aria-label={t(locale, 'backModelSettings')} onClick={back}>
            <Icon name="chevronL" size={13} stroke={2} />{t(locale, submenu === 'models' ? 'model' : 'effort')}
          </button> : <strong className="rc-picker-heading">{t(locale, submenu === 'models' ? 'model' : 'effort')}</strong>}
          {submenu === 'models' ? <>
            <div className="rc-model-search">
              <Icon name="search" size={14} />
              <input ref={search} type="text" value={query} aria-label={t(locale, 'searchModels')} placeholder={t(locale, 'searchModels')}
                autoComplete="off" spellCheck={false} onChange={event => setQuery(event.target.value)}
                onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }} />
              {query && <button type="button" aria-label={t(locale, 'clearModelSearch')} onClick={() => { setQuery(''); search.current?.focus(); }}>
                <Icon name="x" size={13} />
              </button>}
            </div>
            <div className="rc-picker-options">
              {[...groups].map(([provider, references]) => (
                <section key={provider} role="group" aria-label={provider}>
                  <strong className="rc-model-provider">{provider}</strong>
                  {references.map(reference => <button key={reference} type="button" role="menuitemradio" tabIndex={-1}
                    data-menu-item aria-checked={reference === current} title={reference}
                    className="rc-menu-choice" onClick={() => {
                      if (reference !== current) apply(controller.setModel(reference));
                      dismiss(true);
                    }}>{selection(modelLabel(reference), reference === current)}</button>)}
                </section>
              ))}
              {groups.size === 0 && <p className="rc-picker-empty" role="status">{t(locale, needle ? 'noMatchingModels' : models ? 'noAvailableModels' : 'loading')}</p>}
            </div>
          </> : <div className="rc-picker-options" role="group" aria-label={t(locale, 'effort')}>
            {effortOptions.map(({ selection: option }) => {
              const key = JSON.stringify(option);
              const selected = key === JSON.stringify(selectedReasoning);
              return <button key={key} type="button" role="menuitemradio" tabIndex={-1} data-menu-item aria-checked={selected}
                className="rc-menu-choice" disabled={!reasoning.spec.editable} onClick={() => {
                  if (!selected) apply(controller.setReasoning(option));
                }}>{selection(effortLabel(locale, option), selected)}</button>;
            })}
            {effortOptions.length === 0 && <p className="rc-picker-empty" role="status">{t(locale, 'effortUnavailable')}</p>}
          </div>}
        </div>
      )}
    </>, document.body);
  }

  return (
    <div className="rc-controls" ref={toolbar}>
      {modes.length > 0 && <button ref={permissionTrigger} type="button" className="rc-picker-trigger rc-picker-permission"
        aria-label={t(locale, 'permissionMode')} aria-haspopup="menu" aria-expanded={open === 'permission'}
        aria-controls={open === 'permission' ? menuId : undefined} disabled={disabled}
        onKeyDown={event => triggerKeys('permission', event)}
        onClick={event => toggle('permission', event.detail === 0 ? 'Home' : undefined)}>
        <Icon name={currentMode?.[3] ?? 'shield'} size={18} stroke={1.65} />
        <span>{currentMode ? t(locale, currentMode[1]) : t(locale, 'permissionMode')}</span>
        <Icon name="chevron" size={12} stroke={1.8} />
      </button>}
      <button ref={modelTrigger} type="button" className="rc-picker-trigger rc-picker-model"
        aria-label={t(locale, 'modelSettings')} aria-haspopup="menu" aria-expanded={open === 'model'}
        aria-controls={open === 'model' ? menuId : undefined} disabled={disabled}
        onKeyDown={event => triggerKeys('model', event)}
        onClick={event => toggle('model', event.detail === 0 ? 'Home' : undefined)}>
        <span>{modelLabel(current) || t(locale, 'model')}</span>
        <small>{effortLabel(locale, selectedReasoning)}</small>
        <Icon name="chevron" size={14} stroke={1.8} />
      </button>
      {failed && <p className="rc-note rc-danger" role="alert">{t(locale, 'controlsFailed')}</p>}
      {menus}
    </div>
  );
}
