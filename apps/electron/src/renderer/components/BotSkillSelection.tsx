import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { BotSkillCatalog, BotSkillEntry, BotSkillProfile, BotSkillUi } from '../../shared/bots';
import { assignSkillNames } from '../../shared/botSkillNames';
import { customSkills, selectedSkills } from '../bridge/botSkills';
import { useI18n } from '../i18n/useI18n';
import { Toggle } from './settings/primitives';

type Translate = ReturnType<typeof useI18n>['tr'];

function sourceLabel(source: string, tr: Translate): string {
  switch (source) {
    case 'builtin': case 'bundled': case 'local': case 'project': case 'managed': case 'plugin':
      return tr(`skills_source_${source}`);
    case 'mcp': return 'MCP';
    case 'user': return tr('bots_skills_own');
    case 'account': return 'lingxi.ai';
    case 'workflow': return tr('bots_skills_workflow');
    case 'personal': return tr('bots_skills_personal');
    case 'command': return tr('bots_skills_command');
    default: return source;
  }
}

type View = 'all' | 'chat' | 'code' | 'available';

const PAGE_SIZE = 50;
const EMPTY: readonly never[] = [];

interface SelectionProps {
  catalog: BotSkillCatalog;
  profile: BotSkillProfile;
  disabled: boolean;
  onChange: (profile: BotSkillProfile) => void;
  refresh: () => void;
  importButton: ReactNode;
  available?: readonly BotSkillUi[];
  pending?: readonly BotSkillUi[];
  reserved?: readonly string[];
  onAdd?: (skill: BotSkillUi) => void;
  onRemove?: (name: string) => void;
  onEdit?: (name: string) => void;
}

function prepareSkills(catalog: BotSkillCatalog, profile: BotSkillProfile, pending: readonly BotSkillUi[],
  available: readonly BotSkillUi[], tr: Translate) {
  const queued = new Set(pending.map(skill => 'user/' + skill.name));
  const moving = new Set(pending.flatMap(skill => skill.renameFrom ? ['user/' + skill.renameFrom] : []));
  const entries: BotSkillEntry[] = [...pending.map(skill => ({
    name: skill.name, originalName: skill.originalName, description: skill.description, manualOnly: skill.manualOnly,
    id: 'user/' + skill.name, source: 'user', loaded: 0, chat: skill.chat ?? true, code: skill.code ?? true,
  })), ...catalog.entries.filter(row => !queued.has(row.id) && !moving.has(row.id))];
  const selected = selectedSkills(profile, entries);
  const stored = catalog.incomplete ? selectedSkills(profile, entries, true) : selected;
  const grouped = (entry: BotSkillEntry) => catalog.incomplete && profile.mode === 'custom'
    && (!!entry.previousId && stored.has(entry.previousId) || !!entry.previousIds?.some(id => stored.has(id))
      || entry.source !== 'account' && !entry.name.includes('/') && stored.has(entry.name));
  const known = new Set(entries.map(entry => entry.id));
  const managed = (entry: BotSkillEntry) => catalog.managedOnly && ['user', 'account', 'local', 'project'].includes(entry.source);
  const selectable = entries.filter(entry => !entry.manualOnly && !managed(entry));
  const additions: BotSkillEntry[] = available.map(item => ({
    ...item, importKey: item.importKey ?? item.name, id: 'import/' + (item.importKey ?? item.name),
    source: item.origin ?? 'personal', chat: item.chat ?? true, code: item.code ?? true, loaded: 0,
  }));
  const all = [...entries, ...additions];
  const missing: BotSkillEntry[] = [...selected].filter(id => !known.has(id)).map(id =>
    ({ id, name: id.split('/').at(-1) || id, source: '', chat: false, code: false, loaded: 0 }));
  const editable = new Set(pending.filter(item => !item.importKey && !item.renameFrom).map(item => item.name));
  const index = (entry: BotSkillEntry) => {
    const source = sourceLabel(entry.source, tr);
    const fields = [entry.name, entry.originalName, entry.workspace, entry.description, source]
      .map(text => text?.toLowerCase());
    return { entry, source, fields };
  };
  const indexed = all.map(index);
  const byView = {
    all: [...indexed, ...missing.map(index)],
    chat: indexed.filter(row => row.entry.chat),
    code: indexed.filter(row => row.entry.code),
    available: indexed.slice(entries.length).filter(row => !row.entry.requiresPlugin),
  };
  const allSelected = selectable.every(row => selected.has(row.id));
  return { all, byView, catalog, editable, grouped, known, managed, missing, queued, selectable, selected, stored, allSelected, tr };
}

type SkillSelection = ReturnType<typeof prepareSkills>;
type SkillRowProps = Pick<SelectionProps, 'disabled' | 'onAdd' | 'onRemove' | 'onEdit' | 'onChange'> & {
  row: SkillSelection['byView']['all'][number];
  selection: SkillSelection;
  reserved: readonly string[];
  lockSelection: boolean;
};

const SkillRow = memo(function SkillRow({ row, selection, disabled, lockSelection, reserved, onAdd, onRemove, onEdit, onChange }: SkillRowProps) {
  const { all, catalog, editable, grouped, known, managed, queued, selected, stored, tr } = selection;
  const { sessions } = catalog;
  const { entry } = row;
  const rename = (row: BotSkillEntry) => {
    const [copy] = assignSkillNames([{
      name: row.name, renameFrom: row.name, description: row.description,
      chat: row.chat, code: row.code, manualOnly: row.manualOnly,
    }], [...reserved, ...all.map(entry => entry.name)], catalog.caseInsensitive);
    if (copy) onAdd?.(copy);
  };
  return <li className="bots-row" tabIndex={-1}>
    <div className="bots-row-main">
      <span className="bots-row-title">
        <span>{entry.originalName ?? entry.name}</span>
        {entry.originalName && entry.originalName !== entry.name ? <span className="bots-muted">→ {entry.name}</span> : null}
        <span className="bots-tag">{entry.source ? row.source : tr('bots_skills_missing')}</span>
        {entry.workspace ? <span className="bots-muted">{entry.workspace}</span> : null}
        {entry.chat || entry.code ? <span className="bots-skill-modes">{entry.chat && entry.code ? 'Chat / Code' : entry.chat ? 'Chat' : 'Code'}</span> : null}
        {entry.commandOnly ? <span className="bots-muted">{tr('bots_skills_command_only')}</span> : null}
        {entry.conditional ? <span className="bots-muted">{tr('bots_skills_conditional')}</span> : null}
        {entry.shadowsProject ? <span className="bots-muted">{tr('bots_skills_shadows_project')}</span> : null}
        {entry.manualOnly ? <span className="bots-muted">{tr('bots_skills_manual')}</span> : null}
        {queued.has(entry.id) ? <span className="bots-muted">{tr('bots_skills_pending')}</span> : null}
        {!queued.has(entry.id) && !entry.manualOnly && sessions > 0 && known.has(entry.id) ? <span className="bots-skill-state" data-loaded={entry.loaded > 0}>
          {entry.loaded === 0 ? tr('bots_skills_not_loaded') : entry.listingUnknown ? tr('bots_skills_incomplete') : entry.listed === 0
            ? tr('bots_skills_not_listed') : entry.commandOnly
            ? tr('bots_skills_listed', entry.listed ?? entry.loaded, sessions) : entry.loaded === sessions
            ? tr('bots_skills_loaded') : tr('bots_skills_partial', entry.loaded, sessions)}
          {!entry.listingUnknown && !entry.commandOnly && entry.listed && entry.listed < entry.loaded ? ' · ' + tr('bots_skills_listed', entry.listed, sessions) : null}
          {entry.nameOnly ? ' · ' + tr('bots_skills_name_only', entry.nameOnly) : null}
        </span> : null}
      </span>
      {entry.description ? <span className="bots-row-text" title={entry.description}>{entry.description}</span> : null}
    </div>
    {entry.shadowsProject && entry.canRename !== false && onAdd && !catalog.managedOnly ? <button type="button" data-variant="quiet"
      disabled={disabled} onClick={() => rename(entry)}>{tr('bots_skills_rename_copy')}</button> : null}
    {queued.has(entry.id) && onEdit && editable.has(entry.name) ?
      <button type="button" data-variant="quiet" disabled={disabled} onClick={() => onEdit(entry.name)}>{tr('bots_skills_edit')}</button> : null}
    {queued.has(entry.id) ? <button type="button" data-variant="quiet" disabled={disabled}
      onClick={() => onRemove?.(entry.name)}>{tr('common_cancel')}</button> : null}
    {entry.requiresPlugin ? <span className="bots-muted">{tr(entry.source === 'workflow' ? 'bots_skills_workflow_host' : 'bots_skills_needs_plugin')}</span> :
    entry.importKey ? <button type="button" disabled={disabled || !onAdd || catalog.managedOnly}
      aria-label={`${tr('bots_skills_add')} ${entry.originalName ?? entry.name}`} onClick={() => onAdd?.(entry)}>
      {tr('bots_skills_add')}
    </button> : !entry.manualOnly ?
      <Toggle label={entry.workspace ? `${entry.name} · ${entry.workspace}` : entry.name} value={selected.has(entry.id)} disabled={lockSelection || grouped(entry) || (managed(entry) && !selected.has(entry.id))}
        onChange={() => onChange(customSkills(stored, entry.id))} /> : null}
  </li>;
});

export function BotSkillSelection({ catalog, profile, disabled, onChange, refresh, importButton,
  available = EMPTY, pending = EMPTY, reserved = EMPTY, onAdd, onRemove, onEdit }: SelectionProps) {
  const { tr } = useI18n();
  const [query, setQuery] = useState('');
  const [view, setView] = useState<View>('all');
  const [limit, setLimit] = useState(PAGE_SIZE);
  const list = useRef<HTMLUListElement>(null);
  const focusIndex = useRef<number>();
  const { sessions } = catalog;
  const selection = useMemo(() => prepareSkills(catalog, profile, pending, available, tr),
    [catalog, profile, pending, available, tr]);
  const { byView, selected, stored, selectable, missing, allSelected } = selection;
  // A partial template cannot be safely converted into an explicit list.
  const lockSelection = disabled || (catalog.incomplete && profile.mode !== 'custom') || catalog.pending === 'applying';
  const needle = query.trim().toLowerCase();
  const visible = useMemo(() => needle
    ? byView[view].filter(row => row.fields.some(text => text?.includes(needle)))
    : byView[view], [byView, view, needle]);

  // Continue keyboard navigation at the first newly revealed skill, including manual-only rows.
  useEffect(() => {
    if (focusIndex.current === undefined) return;
    const row = list.current?.children[focusIndex.current] as HTMLElement | undefined;
    focusIndex.current = undefined;
    (row?.querySelector<HTMLElement>('button:not(:disabled)') ?? row)?.focus();
  }, [limit]);

  return <section className="bots-skill-selection" aria-label={tr('bots_skills_mode')}>
    <div className="bots-skills-toolbar">
      <div className="bots-skills-modes" role="group" aria-label={tr('bots_skills_mode')}>
        {(['chat', 'code', 'custom'] as const).map(mode =>
          <button key={mode} type="button" data-variant="quiet" aria-pressed={profile.mode === mode} disabled={mode === 'custom' ? lockSelection : disabled}
            onClick={() => onChange(mode === 'custom' ? customSkills(stored) : { mode })}>
            {mode === 'chat' ? 'Chat' : mode === 'code' ? 'Code' : tr('bots_skills_custom')}
          </button>)}
      </div>
      <div className="bots-row-actions">
        <button type="button" data-variant="quiet" onClick={refresh} disabled={disabled}>{tr('teams_run_refresh')}</button>
        {importButton}
      </div>
    </div>
    <p className="bots-hint">{tr('bots_skills_hint')}</p>
    <div className="bots-skill-filters">
      <input type="search" value={query} onChange={event => { setQuery(event.target.value); setLimit(PAGE_SIZE); }}
        placeholder={tr('bots_skills_search')} aria-label={tr('bots_skills_search')} />
      <select aria-label={tr('bots_skills_filter')} value={view} onChange={event => { setView(event.target.value as View); setLimit(PAGE_SIZE); }}>
        <option value="all">{tr('bots_skills_show_all')} · {byView.all.length}</option>
        <option value="chat">Chat · {byView.chat.length}</option>
        <option value="code">Code · {byView.code.length}</option>
        <option value="available">{tr('bots_skills_available')} · {byView.available.length}</option>
      </select>
    </div>
    {view === 'available' ? <p className="bots-hint">{tr('bots_skills_import_body')}</p> : <div className="bots-skills-toolbar">
      <span className="bots-label">{tr('bots_skills_selected', selected.size, selectable.length + missing.length)}</span>
      {!needle && view === 'all' ? <div className="bots-row-actions">
        <button type="button" data-variant="quiet" disabled={lockSelection || catalog.incomplete || allSelected}
          onClick={() => onChange(customSkills(new Set([...selected, ...selectable.map(row => row.id)])))}>{tr('bots_skills_all')}</button>
        <button type="button" data-variant="quiet" disabled={lockSelection || !selected.size}
          onClick={() => onChange(customSkills(new Set()))}>{tr('bots_skills_none')}</button>
      </div> : null}
    </div>}
    {catalog.managedOnly ? <p className="bots-muted" role="status">{tr('bots_skills_managed')}</p> : null}
    {catalog.pending ? <p className="bots-muted" role="status">
      {tr(catalog.pending === 'applying' ? 'bots_skills_applying' : 'bots_skills_waiting')}
    </p> : null}
    {catalog.incomplete && catalog.pending !== 'applying' ? <p className="bots-problem" role="alert">{tr('bots_skills_incomplete')}</p> : null}
    {view !== 'available' && (sessions || (!catalog.pending && !catalog.incomplete)) ? <p role="status" className="bots-muted">
      {sessions ? tr('bots_skills_sessions', sessions) : tr('bots_skills_offline')}
    </p> : null}
    {visible.length === 0 ? <p className="bots-empty-line">{needle ? tr('bots_skills_no_results') :
      view === 'available' ? tr('bots_skills_import_empty') : tr('bots_skills_empty')}</p> :
      <ul ref={list} className="bots-rows" aria-label={tr('bots_tab_skills')}>
        {visible.slice(0, limit).map(row => <SkillRow key={row.entry.id} row={row} selection={selection}
          disabled={disabled} lockSelection={lockSelection} reserved={reserved}
          onAdd={onAdd} onRemove={onRemove} onEdit={onEdit} onChange={onChange} />)}
      </ul>}
    {visible.length > limit ? <button type="button" data-variant="quiet" onClick={() => {
      focusIndex.current = limit;
      setLimit(limit + PAGE_SIZE);
    }}>{tr('desktop_show_more')} · {limit} / {visible.length}</button> : null}
  </section>;
}
