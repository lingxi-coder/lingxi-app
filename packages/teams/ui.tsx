import { audioGlyphs } from '../chat-ui/audioGlyphs';
import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode, type RefObject } from 'react';
import type { TeamConversation } from './messages.js';
import { rovingIndex } from './roving.js';
import { conversationParticipants, type Identity, type TeamsSnapshot } from './workspace.js';
import { teamsText, useTeamsText } from './i18n.js';

export { rovingIndex };

/** Layout effects warn on the server; there they are plain effects. */
export const useIsoLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/** Whether the page is visible; true where there is no document. */
export function useDocumentShown(): boolean {
  const [shown, setShown] = useState(() => typeof document === 'undefined' || document.visibilityState !== 'hidden');
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const page = document;
    const change = () => setShown(page.visibilityState !== 'hidden');
    page.addEventListener('visibilitychange', change);
    return () => page.removeEventListener('visibilitychange', change);
  }, []);
  return shown;
}

// ─── Avatars ────────────────────────────────────────────────────────────────

/**
 * Lets the host draw its own avatar for a person or Bot (Desktop reuses its Bot avatar). Return
 * nothing to get the built-in initials avatar. `size` is in CSS pixels.
 */
export type RenderAvatar = (identity: Identity, size: number) => ReactNode;

/**
 * Lets the host render Markdown with the renderer its own chat uses (Desktop: `MarkdownContent`; Web: the remote
 * chat's `Markdown`). Shared Bot messages and Bot documents are Markdown; people's messages never are. Without it
 * they are shown as plain text. The host's renderer must never trust HTML or follow links other than http(s).
 */
export type RenderMarkdown = (text: string) => ReactNode;

/**
 * The avatar scale (U2 of docs/TEAMS-UI-POLISH.md): 20 for chips, 24 for mention rows and pickers, 32 for a message's author and a
 * header, 40 for list rows (conversations, members, friends), 56 for profile and detail headers. There are no other sizes.
 * A person is a circle; a Bot, a channel's `#` tile and a team's mark are rounded squares of 24% of their side (workspace.css).
 */
export const AVATAR_SIZES = [20, 24, 32, 40, 56] as const;

/** Every entry has at least 4.5:1 contrast against the white initials. */
export const AVATAR_COLORS = ['#4a5fc1', '#2e7d6b', '#b04a6e', '#8a5a1f', '#6b4fa3', '#2a7aa3', '#9a4b2d', '#4f7a28', '#a1427d', '#5a6b78', '#3f6fb5', '#a8571a'] as const;

/** The same id always gets the same color (FNV-1a). */
export function avatarColor(id: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) { hash ^= id.charCodeAt(i); hash = Math.imul(hash, 0x01000193) >>> 0; }
  return AVATAR_COLORS[hash % AVATAR_COLORS.length]!;
}
const cjk = /[㐀-鿿豈-﫿぀-ヿ가-힯]/u;
/** One CJK character, or the first letters of the first two words. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/u).filter(Boolean);
  if (!words.length) return '?';
  const first = Array.from(words[0]!)[0]!;
  if (cjk.test(first)) return first;
  const second = words[1] ? Array.from(words[1])[0]! : '';
  return (first + second).toUpperCase();
}

export function Avatar({ identity, size, render, photo }: { identity: Identity; size: number; render?: RenderAvatar; photo?: string | null }): ReactElement {
  const custom = photo ? undefined : render?.(identity, size);
  if (custom !== undefined && custom !== null && custom !== false) {
    return <span className="tw-avatar tw-avatar-custom" data-kind={identity.kind} style={{ width: size, height: size }} aria-hidden="true">{custom}</span>;
  }
  return <span className="tw-avatar" data-kind={identity.kind} aria-hidden="true"
    style={{ width: size, height: size, fontSize: Math.max(10, Math.round(size * 0.42)), backgroundColor: avatarColor(identity.id) }}>
    {initials(identity.name)}
    {photo ? <img key={photo} className="tw-avatar-photo" src={photo} alt="" onError={event => { event.currentTarget.hidden = true; }} /> : null}
  </span>;
}

/** A team's rounded-square mark: its initials on a color that stays the same for the team. 24 pixels unless `size` says otherwise. */
export function TeamMark({ id, name, size, avatar }: { id: string; name: string; size?: number; avatar?: string | null }): ReactElement {
  const [failed, setFailed] = useState<string>();
  return <span className="tw-team-mark" aria-hidden="true" style={{ background: avatarColor(id), ...(size ? { width: size, height: size, fontSize: Math.max(11, Math.round(size * 0.42)) } : {}) }}>
    {avatar && failed !== avatar ? <img alt="" src={`data:image/png;base64,${avatar}`} onError={() => setFailed(avatar)} /> : initials(name)}
  </span>;
}

/** Channels use a # tile, groups use the conversation name, and DMs use the peer's avatar. */
export function ConversationLead({ conversation, label, snapshot, locale, size = 40, render }: {
  conversation: TeamConversation; label: string; snapshot: Pick<TeamsSnapshot, 'directory' | 'bots' | 'uid'>; locale: string; size?: number; render?: RenderAvatar;
}): ReactElement {
  if (conversation.kind === 'channel') return <span className="tw-chan" aria-hidden="true" style={{ width: size, height: size, fontSize: Math.round(size * 0.55) }}>#</span>;
  const fallback: Identity = { kind: conversation.kind === 'bot_dm' ? 'bot' : 'user', id: conversation.id, name: label };
  if (conversation.kind === 'group') return <Avatar identity={fallback} size={size} />;

  const people = conversationParticipants(conversation, snapshot.directory, snapshot.bots, snapshot.uid, locale);
  const others = people.filter(person => !person.self);
  const lead = conversation.kind === 'bot_dm' ? people.find(person => person.kind === 'bot') : others[0] ?? people[0];
  return <Avatar identity={lead ?? fallback} size={size} render={render} />;
}

// ─── Icons ──────────────────────────────────────────────────────────────────

const paths = {
  users: 'M12.5 8a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0zM2.5 20a6.5 6.5 0 0 1 13 0M16 5.5a3.5 3.5 0 0 1 0 6.5M17 15a5.5 5.5 0 0 1 4.5 5',
  search: 'M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0zm-1.9 4.6 4.9 4.9',
  chevronDown: 'M6 9l6 6 6-6',
  chevronLeft: 'M15 6l-6 6 6 6',
  chevronRight: 'M9 6l6 6-6 6',
  plus: 'M12 5v14M5 12h14',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  x: 'M6 6l12 12M18 6L6 18',
  info: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11v5M12 8h.01',
  reply: 'M10 5 3 11l7 6v-4c5 0 8 1 11 6-.5-7-4-10-11-10Z',
  comment: 'M20.5 11.5c0 4.6-4 8-9 8-1.2 0-2.4-.2-3.5-.6L3.5 21l1.2-4.4a7.5 7.5 0 0 1-2-5.1c0-4.5 4-8 9-8s8.8 3.5 8.8 8z',
  heart: 'M20.4 5.6a5 5 0 0 0-7.1 0L12 7l-1.3-1.4a5 5 0 0 0-7.1 7.1L12 21l8.4-8.3a5 5 0 0 0 0-7.1z',
  views: 'M4 20V12m5 8V5m5 15V9m5 11V3',
  share: 'M12 15V3m-4 4 4-4 4 4M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7',
  edit: 'M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4',
  trash: 'M5 7h14M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
  computer: 'M4 5h16v11H4zM12 16v3m-4 0h8',
  at: 'M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0zm0 0v1.5a2.5 2.5 0 0 0 5 0V12a9 9 0 1 0-3.5 7.1',
  bell: 'M6 9a6 6 0 0 1 12 0c0 4 1 5.5 2 7a.65.65 0 0 1-.6 1H4.6a.65.65 0 0 1-.6-1c1-1.5 2-3 2-7ZM10 20a2.5 2.5 0 0 0 4 0',
  envelope: 'M5 5h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM4 7l8 6 8-6',
  shieldCheck: 'M12 2.5 20 6v5.5c0 5-4.7 8.6-8 10-3.3-1.4-8-5-8-10V6zM8.5 11.5l2.5 2.6 4.5-5',
  messages: 'M16 10c0 3.5-3 6-7 6l-2-.25L3 17l.9-3.3A5.5 5.5 0 0 1 2 10c0-3.5 3-6 7-6s7 2.5 7 6ZM18.5 9.8A5.7 5.7 0 0 1 22 15a5 5 0 0 1-1.7 3.5L21 21l-3.8-1.2-2.2.2c-2 0-3.8-.7-5-1.8',
  send: 'M22 2L11 13M22 2l-7 20-4-9-9-4 20-7z',
  check: 'M5 12l5 5 9-10',
  checks: 'M2 12l5 5L17 7m-5 10L22 7',
  arrowDown: 'M12 5v14M6 13l6 6 6-6',
  expand: 'M14 4h6v6M20 4l-6.5 6.5M10 20H4v-6M4 20l6.5-6.5',
  collapse: 'M20 10h-6V4M14 10l6-6M4 14h6v6M10 14l-6 6',
  panel: 'M4 5h16v14H4zM15 5v14',
  copy: 'M9 9h11v11H9zM5 15V5h10',
  link: 'M10 14a4.5 4.5 0 0 0 6.4 0l3.2-3.2a4.5 4.5 0 0 0-6.4-6.4L12 5.6M14 10a4.5 4.5 0 0 0-6.4 0l-3.2 3.2a4.5 4.5 0 0 0 6.4 6.4l1.2-1.2',
  bot: 'M12 8V4H8M6 8h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2zM2 14h2M20 14h2M15 13v2M9 13v2',
  // The glyphs of a Bot run's state (U4): a circle or a triangle, then what it says. None of them is told apart by colour alone.
  clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2',
  clockSlash: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2M4.5 4.5l15 15',
  spinner: 'M12 3a9 9 0 1 0 9 9',
  dotsCircle: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM6.9 12a.6.6 0 1 0 1.2 0 .6.6 0 1 0-1.2 0M11.4 12a.6.6 0 1 0 1.2 0 .6.6 0 1 0-1.2 0M15.9 12a.6.6 0 1 0 1.2 0 .6.6 0 1 0-1.2 0',
  checkCircle: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM8 12l3 3 5-6',
  alert: 'M12 3l10 18H2L12 3zM12 10v5M12 18h.01',
  ...audioGlyphs,
  pauseCircle: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM10 9v6M14 9v6',
  playCircle: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM10 8.5l5 3.5-5 3.5z',
  circleAlert: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 8v5M12 16h.01',
  lock: 'M7 11V8a5 5 0 0 1 10 0v3M6 11h12v9H6z',
  ban: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM5.6 5.6l12.8 12.8',
  xCircle: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM9 9l6 6M15 9l-6 6',
  help: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .8-1 1.5M12 17h.01',
  clip: 'M21 11.5l-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l8.6-8.6a3.7 3.7 0 0 1 5.2 5.2l-8.6 8.6a1.8 1.8 0 0 1-2.6-2.6l7.9-7.9',
  dataset: 'M20 6a8 3 0 1 1-16 0 8 3 0 0 1 16 0zM4 6v12a8 3 0 0 0 16 0V6M4 12a8 3 0 0 0 16 0',
  file: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5M9 13h6M9 17h6',
  image: 'M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM9 9.5h.01M20 15l-4.5-4.5L6 20',
  download: 'M12 4v11M7 11l5 5 5-5M5 20h14',
  person: 'M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0zM4 21v-2a8 8 0 0 1 16 0v2',
  gear: 'M10 2h4l.5 3 2 .9 2.5-1.6 2.8 2.8-1.6 2.5.9 2 3 .5v4l-3 .5-.9 2 1.6 2.5-2.8 2.8-2.5-1.6-2 .9-.5 3h-4l-.5-3-2-.9-2.5 1.6-2.8-2.8 1.6-2.5-.9-2-3-.5v-4l3-.5.9-2-1.6-2.5 2.8-2.8L8 5.9l2-.9zM15 14a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
  sliders: 'M4 7h9M17 7h3M4 17h3M11 17h9M13 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0M7 17a2 2 0 1 0 4 0 2 2 0 1 0-4 0',
} as const;
export type IconName = keyof typeof paths;
export function Icon({ name, size = 16, className }: { name: IconName; size?: number; className?: string }): ReactElement {
  return <svg className={className ? `tw-icon ${className}` : 'tw-icon'} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={name === 'more' ? 3 : 2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d={paths[name]} /></svg>;
}

/** The label announces the full count, or a manual reminder with no incoming messages. */
export function UnreadBadge({ count, manual = false, locale }: { count: number; manual?: boolean; locale: string }): ReactElement | null {
  const t = useTeamsText(locale);
  if (count <= 0) return manual ? <span className="tw-badge tw-badge-dot" role="img" aria-label={t('inbox_unread')} /> : null;
  return <span className="tw-badge" role="img" aria-label={t('tw_unread_fmt', count)}>{count > 99 ? '99+' : count}</span>;
}

// ─── Dialog ─────────────────────────────────────────────────────────────────

/**
 * A modal built on the native `<dialog>`: it sits in the top layer (no clipping by an ancestor),
 * keeps focus inside, closes on Escape or a click outside its panel, and gives focus back to what
 * opened it. Render it only while it is open; theme variables still inherit from its parent.
 */
export function Dialog({ id, title, role, description, subtitle, icon, className, closeLabel, guarded, closeDisabled, onClose, children }: {
  id?: string; title: string; role?: 'dialog' | 'alertdialog'; description?: ReactNode; subtitle?: string;
  icon?: ReactNode; className?: string; closeLabel?: string; guarded?: boolean; closeDisabled?: boolean; onClose(): void; children: ReactNode;
}): ReactElement {
  const ref = useRef<HTMLDialogElement>(null), headingId = useId();
  const bodyId = `${headingId}-body`, subtitleId = `${headingId}-subtitle`;
  const close = useRef(onClose);
  const pressedBackdrop = useRef(false);
  close.current = onClose;
  useIsoLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const initial = node.querySelector<HTMLElement>('[data-autofocus]');
    if (initial) initial.autofocus = true;
    if (typeof node.showModal === 'function') {
      if (!node.open) node.showModal();
      return () => { if (node.open) node.close(); };
    }
    const opener = node.ownerDocument.activeElement;
    node.setAttribute('open', '');
    (initial ?? node.querySelector<HTMLElement>('input:not([type=hidden]), textarea, select, button'))?.focus();
    return () => { if (opener instanceof HTMLElement) opener.focus(); };
  }, []);
  const heading = <h1 id={headingId} className="tw-dialog-title">{title}</h1>;
  return <dialog id={id} ref={ref} className={className ? `tw-dialog ${className}` : 'tw-dialog'} role={role} aria-labelledby={headingId}
    aria-describedby={description ? bodyId : subtitle ? subtitleId : undefined}
    {...(guarded || closeDisabled ? { closedby: 'none' } : {})}
    onKeyDown={guarded || closeDisabled ? event => {
      if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
      if (event.target instanceof Element && event.target.closest('dialog') !== event.currentTarget) return;
      // A native close request can be non-cancelable after an earlier Escape.
      event.preventDefault();
      event.stopPropagation();
      if (!closeDisabled) close.current();
    } : undefined}
    onCancel={event => {
      if (event.target !== event.currentTarget) return;
      event.preventDefault();
      event.stopPropagation();
      if (!closeDisabled) close.current();
    }}
    onPointerDown={event => { pressedBackdrop.current = event.target === event.currentTarget && event.button === 0; }}
    onClick={event => {
      if (closeDisabled || !pressedBackdrop.current || event.target !== event.currentTarget) return;
      const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
      if (event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom) close.current();
    }}>
    <div className="tw-dialog-panel">
      {closeLabel ? <div className="tw-dialog-heading">
        {icon}
        <div className="tw-dialog-heading-text">{heading}{subtitle ? <p id={subtitleId}>{subtitle}</p> : null}</div>
        <button type="button" className="tw-icon-btn" aria-label={closeLabel} title={closeLabel} disabled={closeDisabled} onClick={onClose}><Icon name="x" /></button>
      </div> : heading}
      {description ? <p id={bodyId} className="tw-dialog-body">{description}</p> : null}
      {children}
    </div>
  </dialog>;
}

// ─── Menus ──────────────────────────────────────────────────────────────────

export interface MenuItem { id: string; label: string; onSelect(): void; danger?: boolean; disabled?: boolean; /** A radio choice: `checked` says which. */ radio?: boolean; checked?: boolean; detail?: ReactNode; icon?: IconName; separated?: boolean }

/** Index of the next enabled item in a direction, wrapping around. `-1` when none is enabled. */
export function nextEnabled(items: readonly Pick<MenuItem, 'disabled'>[], from: number, step: 1 | -1): number {
  const count = items.length;
  for (let i = 1; i <= count; i++) {
    const index = ((from + step * i) % count + count) % count;
    if (!items[index]!.disabled) return index;
  }
  return -1;
}

/**
 * A menu opened from a trigger. Arrow keys, Home and End move, Enter or Space choose, Escape closes
 * and asks the host to focus the trigger again; a click or Tab elsewhere closes it without that.
 * Place it inside a `position: relative` wrapper; it opens downward and flips up near the window's bottom edge.
 */
export function PopupMenu({ label, items, onClose, anchor, align = 'start' }: {
  label: string; items: MenuItem[]; onClose(restoreFocus: boolean): void; anchor?: RefObject<HTMLElement | null>; align?: 'start' | 'end';
}): ReactElement {
  const ref = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState('');
  const close = useRef(onClose);
  close.current = onClose;
  useIsoLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const box = node.getBoundingClientRect();
    setPlacement(`${box.bottom > window.innerHeight - 8 && box.top > box.height ? ' tw-menu-up' : ''}${box.right > window.innerWidth - 8 ? ' tw-menu-left' : ''}`);
  }, []);
  useEffect(() => {
    const buttons = ref.current?.querySelectorAll<HTMLElement>('[role^=menuitem]');
    const start = items.findIndex(item => item.checked && !item.disabled);
    buttons?.[start >= 0 ? start : Math.max(0, items.findIndex(item => !item.disabled))]?.focus();
    const outside = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (ref.current?.contains(target) || anchor?.current?.contains(target))) return;
      close.current(false);
    };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  // The first focus and the outside-click listener belong to opening, not to every change of the items.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const buttons = [...(ref.current?.querySelectorAll<HTMLElement>('[role^=menuitem]') ?? [])];
    const current = buttons.indexOf(document.activeElement as HTMLElement);
    let target = -1;
    if (event.key === 'ArrowDown') target = nextEnabled(items, current, 1);
    else if (event.key === 'ArrowUp') target = nextEnabled(items, current < 0 ? 0 : current, -1);
    else if (event.key === 'Home') target = nextEnabled(items, -1, 1);
    else if (event.key === 'End') target = nextEnabled(items, 0, -1);
    else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close.current(true); return; }
    else if (event.key === 'Tab') { close.current(false); return; }
    else return;
    event.preventDefault();
    if (target >= 0) buttons[target]?.focus();
  };
  const choose = (item: MenuItem) => { if (item.disabled) return; close.current(true); item.onSelect(); };
  return <div ref={ref} role="menu" aria-label={label} className={`tw-menu${align === 'end' ? ' tw-menu-end' : ''}${placement}`} onKeyDown={move}>
    {items.map(item => <Fragment key={item.id}>
      {item.separated ? <div role="separator" className="tw-menu-sep" /> : null}
      <button type="button" role={item.radio ? 'menuitemradio' : 'menuitem'} aria-checked={item.radio ? !!item.checked : undefined} tabIndex={-1}
        className={`tw-menu-item${item.danger ? ' tw-danger' : ''}`} disabled={item.disabled} onClick={() => choose(item)}>
        {item.icon ? <Icon name={item.icon} /> : <span className="tw-menu-gap">{item.checked ? <Icon name="check" /> : null}</span>}
        <span className="tw-menu-label">{item.label}</span>
        {item.detail ? <span className="tw-menu-detail">{item.detail}</span> : null}
      </button>
    </Fragment>)}
  </div>;
}

// ─── Keyboard ───────────────────────────────────────────────────────────────

/**
 * The key handler of a list of rows (`[data-row]` buttons) inside the element it is set on: the arrow keys, Home and End move focus
 * to the neighbouring row, and Tab leaves the list from its one tab stop. The Teams and Friends sidebars use it on their `.tw-sections`.
 * The rule itself, `rovingIndex`, is in `roving.ts`.
 */
export function rovingKeys(event: KeyboardEvent<HTMLElement>, selector = '[data-row]'): void {
  const target = event.target as HTMLElement;
  if (!target.matches?.(selector)) return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>(selector)];
  const to = rovingIndex(rows.length, rows.indexOf(target), event.key);
  if (to === undefined) return;
  event.preventDefault();
  rows[to]?.focus();
}

// ─── Shared wording ─────────────────────────────────────────────────────────

/** Which tab of the details drawer to show. */

/** Who can read Team data. Shown wherever a person creates, joins or opens a team, and in the details panel. */
export const platformNotice = (locale: string): string => teamsText(locale)('teams_disclosure');

/** Stands where markup goes in a translated sentence: `withSlot(t('teams_replying_to_fmt', SLOT), <b>{name}</b>)` puts the node where the language says the name. */
export const SLOT = '\uE000';
export function withSlot(sentence: string, node: ReactNode): ReactElement {
  const [before = '', after = ''] = sentence.split(SLOT);
  return <>{before}{node}{after}</>;
}
