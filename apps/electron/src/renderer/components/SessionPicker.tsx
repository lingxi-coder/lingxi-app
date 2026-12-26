import { useI18n } from '../i18n/useI18n';
import { currentLocale, tr } from '../i18n/locale';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { SessionCatalogRow, SessionCatalogScope } from '../../shared/sessionWorkspace';
import type { UseBridge } from '../bridge/bridgeTypes';
import { dialogFocusTarget } from '../bridge/bridgeRuntimeState';
import { formatSessionMetadata } from '../bridge/sessionPresentation';
import { DesktopDialog, DesktopDialogButton } from './DesktopDialog';
import { Icon } from './Icon';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SESSION_PICKER_ROW_HEIGHT = 66;
const ROW_OVERSCAN = 3;

/** Keep the active descendant mounted without moving a manually scrolled list. */
export function sessionPickerWindow(count: number, scrollTop: number, height: number, selectedIndex: number): number[] {
  if (!count) return [];
  const visible = Math.max(1, Math.ceil(height / SESSION_PICKER_ROW_HEIGHT) + 1);
  const first = Math.min(Math.max(0, count - visible), Math.max(0, Math.floor(scrollTop / SESSION_PICKER_ROW_HEIGHT)));
  const start = Math.max(0, first - ROW_OVERSCAN);
  const end = Math.min(count, first + visible + ROW_OVERSCAN);
  const indices: number[] = [];
  if (selectedIndex >= 0 && selectedIndex < start) indices.push(selectedIndex);
  for (let index = start; index < end; index++) indices.push(index);
  if (selectedIndex >= end && selectedIndex < count) indices.push(selectedIndex);
  return indices;
}
const SCOPES: readonly { value: SessionCatalogScope; label: string }[] = [
  { value: 'current', label: 'desktop_picker_current' },
  { value: 'repository', label: 'desktop_picker_repository' },
  { value: 'all', label: 'desktop_picker_all' },
];

/** Resolve UUIDs against picker metadata before using the host's slash fallback. */
export function resumeArgumentRow(query: string, sessions: readonly SessionCatalogRow[]): SessionCatalogRow | undefined {
  const argument = query.trim();
  if (UUID.test(argument)) return sessionPickerRows(sessions, '').find((session) => session.uuid.toLowerCase() === argument.toLowerCase());
  if (!argument) return undefined;
  const matches = sessions.filter((session) => session.resume_title?.toLowerCase().trim() === argument.toLowerCase());
  return matches.length === 1 ? matches[0] : undefined;
}

export function resumeArgumentSessionId(query: string, sessions: readonly SessionCatalogRow[] = []): string | undefined {
  const argument = query.trim();
  if (UUID.test(argument)) return argument.toLowerCase();
  return resumeArgumentRow(argument, sessions)?.uuid;
}

interface SessionSearchIndex {
  locale: string;
  rows: { session: SessionCatalogRow; text: string; modified: number }[];
}

// A catalog refresh replaces the array. Keep only its latest localized index.
const searchIndexes = new WeakMap<readonly SessionCatalogRow[], SessionSearchIndex>();

export function sessionPickerRows(sessions: readonly SessionCatalogRow[], query: string, locale = currentLocale()): SessionCatalogRow[] {
  let index = searchIndexes.get(sessions);
  if (index?.locale !== locale) {
    const rows = sessions.map(session => ({
      session,
      modified: Date.parse(session.modified_rfc3339) || 0,
      text: `${session.title}\n${session.resume_title ?? ''}\n${session.uuid}\n${session.path}`.toLocaleLowerCase(locale),
    })).sort((left, right) => right.modified - left.modified);
    index = { locale, rows };
    searchIndexes.set(sessions, index);
  }
  const terms = query.trim().toLocaleLowerCase(locale).split(/\s+/).filter(Boolean);
  const matches: SessionCatalogRow[] = [];
  for (const { session, text } of index.rows) {
    if (!terms.length || terms.every(term => text.includes(term))) matches.push(session);
  }
  return matches;
}

export function sessionPickerShortcutScope(
  key: string,
  scope: SessionCatalogScope,
  previousLocalScope: 'current' | 'repository',
): SessionCatalogScope | undefined {
  if (key.toLowerCase() === 'a') return scope === 'all' ? previousLocalScope : 'all';
  return undefined;
}

export function restoreSessionPickerFocus(opener: HTMLElement | null, fallback: HTMLElement | null): void {
  const target = opener?.isConnected && !opener.closest('[inert]') && opener.getClientRects().length ? opener : fallback;
  target?.focus({ preventScroll: true });
}

export interface SessionPickerProps {
  projectPath?: string;
  mode: 'chat' | 'code';
  initialQuery?: string;
  activeSessionId?: string;
  suspended?: boolean;
  listProjectSessions: UseBridge['listProjectSessions'];
  openSession: UseBridge['openSession'];
  onOpened(): void;
  onClose(): void;
}

export function SessionPicker({ projectPath, mode, initialQuery = '', activeSessionId, suspended = false, listProjectSessions, openSession, onOpened, onClose }: SessionPickerProps) {
  const { locale } = useI18n();
  const dialog = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const mounted = useRef(false);
  const requestGeneration = useRef(0);
  const opening = useRef(false);
  const firstRequest = useRef(true);
  const initialArgument = useRef(initialQuery.trim());
  const previousLocalScope = useRef<'current' | 'repository'>('repository');
  const [scope, setScope] = useState<SessionCatalogScope>('repository');
  const [query, setQuery] = useState(initialQuery);
  const [sessions, setSessions] = useState<SessionCatalogRow[]>([]);
  const [selectedPath, setSelectedPath] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [openingUuid, setOpeningUuid] = useState<string>();
  const [error, setError] = useState('');
  const [viewport, setViewport] = useState({ scrollTop: 0, height: 380 });
  const listId = useId();
  const titleId = useId();
  const descriptionId = useId();
  const modeSessions = useMemo(() => sessions.filter(session => session.mode === mode), [sessions, mode]);
  const rows = useMemo(() => sessionPickerRows(modeSessions, query, locale), [modeSessions, query, locale]);
  const selectedIndex = useMemo(() => Math.max(0, rows.findIndex((session) => session.path === selectedPath)), [rows, selectedPath]);
  const selected = rows[selectedIndex];
  const selectedOptionId = !loading && selected ? `${listId}-${selectedIndex}` : undefined;
  const resumeId = selected?.uuid ?? resumeArgumentSessionId(query);
  const visibleIndices = useMemo(() => sessionPickerWindow(rows.length, viewport.scrollTop, viewport.height, selectedIndex),
    [rows.length, viewport.scrollTop, viewport.height, selectedIndex]);

  useEffect(() => {
    mounted.current = true;
    dialog.current?.setAttribute('aria-modal', 'true');
    input.current?.focus({ preventScroll: true });
    input.current?.select();
    return () => { mounted.current = false; requestGeneration.current++; };
  }, []);

  const openChat = useCallback(async (sessionId: string, row?: SessionCatalogRow) => {
    if (!mounted.current || opening.current) return;
    if (!projectPath) { setError(tr('desktop_picker_select_project')); return; }
    opening.current = true;
    setOpeningUuid(sessionId);
    setError('');
    try {
      if (!row) throw new Error(tr('desktop_picker_open_error'));
      const opened = await openSession(projectPath, sessionId, { scope, transcriptPath: row.path });
      if (!mounted.current) return;
      if (!opened) throw new Error(tr('desktop_picker_open_error'));
      onOpened();
      onClose();
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      opening.current = false;
      if (mounted.current) setOpeningUuid(undefined);
    }
  }, [onClose, onOpened, openSession, projectPath, scope]);

  const loadSessions = useCallback(async () => {
    if (opening.current) return;
    const generation = ++requestGeneration.current;
    const isCurrent = () => mounted.current && generation === requestGeneration.current;
    const automatic = firstRequest.current;
    setError('');
    if (!projectPath) { setLoading(false); setError(tr('desktop_picker_select_project')); return; }
    setLoading(true);
    setLoaded(false);
    setSessions([]);
    try {
      let catalog = await listProjectSessions(projectPath, scope);
      if (!isCurrent()) return;
      // A sidebar refresh can supersede the current-scope request. Retry once
      // rather than presenting a canceled response as an empty catalog.
      if (!catalog) catalog = await listProjectSessions(projectPath, scope);
      if (!isCurrent()) return;
      if (!catalog) throw new Error(tr('desktop_picker_list_changed'));
      const autoResume = automatic && firstRequest.current;
      firstRequest.current = false;
      setSessions(catalog.sessions);
      setLoaded(true);
      setSelectedPath(undefined);
      if (catalog.error) { setError(catalog.error); return; }
      const exactRow = autoResume ? resumeArgumentRow(initialArgument.current, catalog.sessions.filter((session) => session.mode === mode)) : undefined;
      if (exactRow) await openChat(exactRow.uuid, exactRow);
      else if (autoResume) {
        const fallbackId = resumeArgumentSessionId(initialArgument.current);
        if (fallbackId) await openChat(fallbackId);
      }
    } catch (cause) {
      if (isCurrent()) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [listProjectSessions, mode, openChat, projectPath, scope]);

  useEffect(() => {
    void loadSessions();
    return () => { requestGeneration.current++; };
  }, [loadSessions]);

  useEffect(() => {
    if (suspended) {
      document.querySelector<HTMLElement>('.permission-prompt-inline button')?.focus({ preventScroll: true });
      return;
    }
    dialog.current?.setAttribute('aria-modal', 'true');
    if (openingUuid) dialog.current?.focus({ preventScroll: true });
    else input.current?.focus({ preventScroll: true });
  }, [openingUuid, suspended]);

  useEffect(() => {
    const element = list.current;
    if (!element) return;
    const measure = () => setViewport((previous) => {
      const next = { scrollTop: element.scrollTop, height: element.clientHeight };
      return previous.scrollTop === next.scrollTop && previous.height === next.height ? previous : next;
    });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [suspended]);

  useEffect(() => {
    const element = list.current;
    if (!element || !selectedOptionId) return;
    const top = selectedIndex * SESSION_PICKER_ROW_HEIGHT + 3;
    const bottom = top + SESSION_PICKER_ROW_HEIGHT;
    if (top < element.scrollTop) element.scrollTop = top;
    else if (bottom > element.scrollTop + element.clientHeight) element.scrollTop = bottom - element.clientHeight;
    setViewport((previous) => previous.scrollTop === element.scrollTop ? previous : { ...previous, scrollTop: element.scrollTop });
  }, [selectedOptionId, selectedIndex, rows, suspended]);

  const changeScope = (next: SessionCatalogScope) => {
    if (opening.current) return;
    firstRequest.current = false;
    if (next !== 'all') previousLocalScope.current = next;
    setScope(next);
    input.current?.focus({ preventScroll: true });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Tab') {
      const controls = Array.from(dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)') ?? []);
      const target = dialogFocusTarget(controls, document.activeElement as HTMLElement | null, event.shiftKey);
      if (target || !controls.length) {
        event.preventDefault();
        (target ?? dialog.current)?.focus({ preventScroll: true });
      }
      return;
    }
    if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
      const next = sessionPickerShortcutScope(event.key, scope, previousLocalScope.current);
      if (next) { event.preventDefault(); event.stopPropagation(); changeScope(next); return; }
    }
    if (event.target !== input.current || opening.current) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (rows.length) setSelectedPath(rows[Math.max(0, Math.min(rows.length - 1, selectedIndex + (event.key === 'ArrowDown' ? 1 : -1)))]!.path);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (!loading && resumeId) void openChat(resumeId, selected);
    }
  };

  const description = scope === 'all' ? tr('desktop_picker_all_desc')
    : scope === 'repository' ? tr('desktop_picker_repository_desc')
    : projectPath ?? tr('desktop_picker_no_project');

  if (suspended) return null;

  return <DesktopDialog ref={dialog} tabIndex={-1} title={tr('desktop_picker_resume_chat')} titleId={titleId} summary={description} summaryId={descriptionId}
    ariaLabelledBy={titleId} ariaDescribedBy={descriptionId} icon="chat" size="wide" className="session-picker" zIndex={100}
    onEscape={() => { if (!opening.current) onClose(); }} onKeyDown={handleKeyDown}
    footer={<div className="session-picker-footer">
      <span className="session-picker-shortcuts"><span><kbd>↑</kbd><kbd>↓</kbd> {tr('desktop_picker_select')}</span><span><kbd>Ctrl A</kbd> {tr('desktop_picker_all')}</span></span>
      <DesktopDialogButton variant="primary" disabled={loading || Boolean(openingUuid) || !resumeId} onClick={() => { if (resumeId) void openChat(resumeId, selected); }}>
        {openingUuid ? tr('desktop_opening') : tr('desktop_picker_resume')}
      </DesktopDialogButton>
    </div>}>
    <button type="button" className="session-picker-close" aria-label={tr('desktop_picker_close')} disabled={Boolean(openingUuid)} onClick={onClose}><Icon name="x" size={18} /></button>
    <div className="session-picker-controls">
      <div className="session-picker-scopes" role="group" aria-label={tr('desktop_picker_scope')}>
        {SCOPES.map(({ value, label }) => <button key={value} type="button" aria-pressed={scope === value} disabled={Boolean(openingUuid)}
          aria-keyshortcuts={value === 'all' ? 'Control+A' : undefined}
          onClick={() => changeScope(value)}>{tr(label)}</button>)}
      </div>
      <div className="session-picker-search">
        <Icon name="search" size={17} />
        <input ref={input} type="search" role="combobox" aria-label={tr('desktop_search_chats')} aria-expanded="true" aria-controls={listId}
          aria-autocomplete="list" aria-activedescendant={selectedOptionId} value={query} disabled={Boolean(openingUuid)}
          placeholder={tr('desktop_picker_search')} spellCheck={false}
          onChange={(event) => { firstRequest.current = false; setQuery(event.target.value); setSelectedPath(undefined); setError(''); }} />
      </div>
    </div>
    {error && <div className="session-picker-error" role="alert"><span>{error}</span><button type="button" disabled={Boolean(openingUuid)} onClick={() => { void loadSessions(); }}>{tr('settings_linux_refresh_button')}</button></div>}
    <div ref={list} id={listId} role="listbox" aria-label={tr('desktop_picker_saved')} aria-busy={loading || Boolean(openingUuid)} className="session-picker-list"
      onScroll={(event) => {
        const { scrollTop, clientHeight } = event.currentTarget;
        setViewport((previous) => previous.scrollTop === scrollTop && previous.height === clientHeight ? previous : { scrollTop, height: clientHeight });
      }}>
      {loading ? <p role="status" className="session-picker-empty">{tr('desktop_picker_loading')}</p>
        : rows.length ? <div className="session-picker-window" style={{ height: rows.length * SESSION_PICKER_ROW_HEIGHT }}>
          {visibleIndices.map((index) => { const session = rows[index]!; return <div key={session.path} id={`${listId}-${index}`} role="option" aria-selected={selected?.path === session.path}
          aria-posinset={index + 1} aria-setsize={rows.length} style={{ top: index * SESSION_PICKER_ROW_HEIGHT, height: SESSION_PICKER_ROW_HEIGHT }}
          aria-disabled={Boolean(openingUuid)} className="session-picker-row" title={session.path}
          onPointerMove={() => { if (!opening.current) setSelectedPath(session.path); }}
          onPointerDown={(event) => event.preventDefault()} onClick={() => { void openChat(session.uuid, session); }}>
          <span className="session-picker-row-icon" aria-hidden="true"><Icon name="chat" size={18} /></span>
          <span className="session-picker-row-copy"><strong>{session.title || 'Untitled chat'}</strong>
            <span>{formatSessionMetadata(session.modified_rfc3339, session.message_count)}<code>{session.uuid.slice(0, 8)}</code></span>
          </span>
          {activeSessionId === session.uuid && <span className="session-picker-current">{tr('desktop_picker_current')}</span>}
        </div>; })}</div>
          : <p role="status" className="session-picker-empty">{loaded ? query.trim() ? tr('desktop_picker_no_match') : tr('desktop_picker_empty_scope') : error ? tr('desktop_picker_refresh_hint') : tr('desktop_picker_choose')}</p>}
    </div>
    <div className="session-picker-count" aria-live="polite">{!loading && loaded ? tr(rows.length === 1 ? 'desktop_picker_count_one' : 'desktop_picker_count', rows.length) : openingUuid ? tr('desktop_picker_opening') : ''}</div>
  </DesktopDialog>;
}
