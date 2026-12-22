import { useState, type ReactNode } from 'react';
import type { BotSkillCatalog, BotSkillEntry, BotSkillProfile, BotSkillUi } from '../../shared/bots';
import { assignSkillNames } from '../../shared/botSkillNames';
import { customSkills, selectedSkills } from '../bridge/botSkills';
import { tr } from '../i18n/locale';
import { Toggle } from './settings/primitives';

function sourceLabel(source: string): string {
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

export function BotSkillSelection({ catalog, profile, disabled, onChange, refresh, importButton, available = [], pending = [], reserved = [], onAdd, onRemove, onEdit }: {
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
}) {
  const [query, setQuery] = useState('');
  const [view, setView] = useState<View>('all');
  const { sessions } = catalog;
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
  const importable = additions.filter(row => !row.requiresPlugin);
  const rename = (row: BotSkillEntry) => {
    const [copy] = assignSkillNames([{
      name: row.name, renameFrom: row.name, description: row.description,
      chat: row.chat, code: row.code, manualOnly: row.manualOnly,
    }], [...reserved, ...all.map(entry => entry.name)], catalog.caseInsensitive);
    if (copy) onAdd?.(copy);
  };
  const missing: BotSkillEntry[] = [...selected].filter(id => !known.has(id)).map(id =>
    ({ id, name: id.split('/').at(-1) || id, source: '', chat: false, code: false, loaded: 0 }));
  // A partial template cannot be safely converted into an explicit list.
  const lockSelection = disabled || (catalog.incomplete && profile.mode !== 'custom') || catalog.pending === 'applying';
  const needle = query.trim().toLowerCase();
  const rows = view === 'available' ? importable : view === 'all' ? [...all, ...missing] : all.filter(row => row[view]);
  const visible = rows.filter(entry =>
    [entry.name, entry.originalName, entry.workspace, entry.description, sourceLabel(entry.source)]
      .some(text => text?.toLowerCase().includes(needle)));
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
      <input type="search" value={query} onChange={event => setQuery(event.target.value)}
        placeholder={tr('bots_skills_search')} aria-label={tr('bots_skills_search')} />
      <select aria-label={tr('bots_skills_filter')} value={view} onChange={event => setView(event.target.value as View)}>
        <option value="all">{tr('bots_skills_show_all')} · {all.length + missing.length}</option>
        <option value="chat">Chat · {all.filter(entry => entry.chat).length}</option>
        <option value="code">Code · {all.filter(entry => entry.code).length}</option>
        <option value="available">{tr('bots_skills_available')} · {importable.length}</option>
      </select>
    </div>
    {view === 'available' ? <p className="bots-hint">{tr('bots_skills_import_body')}</p> : <div className="bots-skills-toolbar">
      <span className="bots-label">{tr('bots_skills_selected', selected.size, selectable.length + missing.length)}</span>
      {!needle && view === 'all' ? <div className="bots-row-actions">
        <button type="button" data-variant="quiet" disabled={lockSelection || catalog.incomplete || selectable.every(row => selected.has(row.id))}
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
      <ul className="bots-rows" aria-label={tr('bots_tab_skills')}>
        {visible.map(entry => <li className="bots-row" key={entry.id}>
          <div className="bots-row-main">
            <span className="bots-row-title">
              <span>{entry.originalName ?? entry.name}</span>
              {entry.originalName && entry.originalName !== entry.name ? <span className="bots-muted">→ {entry.name}</span> : null}
              <span className="bots-tag">{entry.source ? sourceLabel(entry.source) : tr('bots_skills_missing')}</span>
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
          {queued.has(entry.id) && onEdit && pending.some(item => item.name === entry.name && !item.importKey && !item.renameFrom) ?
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
        </li>)}
      </ul>}
  </section>;
}
