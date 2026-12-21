import { useState, type ReactNode } from 'react';
import type { BotSkillCatalog, BotSkillEntry, BotSkillProfile } from '../../shared/bots';
import { customSkills, selectedSkills } from '../bridge/botSkills';
import { tr } from '../i18n/locale';
import { Toggle } from './settings/primitives';

function sourceLabel(source: string): string {
  switch (source) {
    case 'builtin': case 'bundled': case 'local': case 'project': case 'managed': case 'plugin':
      return tr(`skills_source_${source}`);
    case 'mcp': return 'MCP';
    case 'user': return tr('bots_skills_own');
    default: return source;
  }
}

export function BotSkillSelection({ catalog, profile, disabled, onChange, refresh, importButton }: {
  catalog: BotSkillCatalog;
  profile: BotSkillProfile;
  disabled: boolean;
  onChange: (profile: BotSkillProfile) => void;
  refresh: () => void;
  importButton: ReactNode;
}) {
  const [query, setQuery] = useState('');
  const { entries, sessions } = catalog;
  const selected = selectedSkills(profile, entries);
  const known = new Set(entries.map(entry => entry.id));
  const missing: BotSkillEntry[] = [...selected].filter(id => !known.has(id)).map(id =>
    ({ id, name: id.split('/').at(-1) || id, source: '', chat: false, code: false, loaded: 0 }));
  // A partial template cannot be safely converted into an explicit list.
  const lockSelection = disabled || catalog.incomplete || catalog.pending === 'applying';
  const needle = query.trim().toLowerCase();
  const visible = [...entries, ...missing].filter(entry =>
    [entry.name, entry.workspace, entry.description, sourceLabel(entry.source)].some(text => text?.toLowerCase().includes(needle)));
  return <section className="bots-skill-selection" aria-label={tr('bots_skills_mode')}>
    <div className="bots-skills-toolbar">
      <div className="bots-skills-modes" role="group" aria-label={tr('bots_skills_mode')}>
        {(['chat', 'code', 'custom'] as const).map(mode =>
          <button key={mode} type="button" data-variant="quiet" aria-pressed={profile.mode === mode} disabled={mode === 'custom' ? lockSelection : disabled}
            onClick={() => onChange(mode === 'custom' ? customSkills(selected) : { mode })}>
            {mode === 'chat' ? 'Chat' : mode === 'code' ? 'Code' : tr('bots_skills_custom')}
          </button>)}
      </div>
      <div className="bots-row-actions">
        <button type="button" data-variant="quiet" onClick={refresh} disabled={disabled}>{tr('teams_run_refresh')}</button>
        {importButton}
      </div>
    </div>
    <p className="bots-hint">{tr('bots_skills_hint')}</p>
    <input type="search" value={query} onChange={event => setQuery(event.target.value)}
      placeholder={tr('bots_skills_search')} aria-label={tr('bots_skills_search')} />
    <div className="bots-skills-toolbar">
      <span className="bots-label">{tr('bots_skills_selected', selected.size, entries.length + missing.length)}</span>
      {!needle ? <div className="bots-row-actions">
        <button type="button" data-variant="quiet" disabled={lockSelection || selected.size === entries.length + missing.length}
          onClick={() => onChange(customSkills(new Set([...selected, ...known])))}>{tr('bots_skills_all')}</button>
        <button type="button" data-variant="quiet" disabled={lockSelection || !selected.size}
          onClick={() => onChange(customSkills(new Set()))}>{tr('bots_skills_none')}</button>
      </div> : null}
    </div>
    {catalog.pending ? <p className="bots-muted" role="status">
      {tr(catalog.pending === 'applying' ? 'bots_skills_applying' : 'bots_skills_waiting')}
    </p> : null}
    {catalog.incomplete && catalog.pending !== 'applying' ? <p className="bots-problem" role="alert">{tr('bots_skills_incomplete')}</p> : null}
    {sessions || (!catalog.pending && !catalog.incomplete) ? <p role="status" className="bots-muted">
      {sessions ? tr('bots_skills_sessions', sessions) : tr('bots_skills_offline')}
    </p> : null}
    {visible.length === 0 ? <p className="bots-empty-line">{needle ? tr('bots_skills_no_results') : tr('bots_skills_empty')}</p> :
      <ul className="bots-rows" aria-label={tr('bots_tab_skills')}>
        {visible.map(entry => <li className="bots-row" key={entry.id}>
          <div className="bots-row-main">
            <span className="bots-row-title">
              <span>{entry.name}</span>
              <span className="bots-tag">{known.has(entry.id) ? sourceLabel(entry.source) : tr('bots_skills_missing')}</span>
              {entry.workspace ? <span className="bots-muted">{entry.workspace}</span> : null}
              {sessions > 0 && known.has(entry.id) ? <span className="bots-skill-state" data-loaded={entry.loaded > 0}>
                {entry.loaded === 0 ? tr('bots_skills_not_loaded') : entry.loaded === sessions
                  ? tr('bots_skills_loaded') : tr('bots_skills_partial', entry.loaded, sessions)}
              </span> : null}
            </span>
            {entry.description ? <span className="bots-row-text" title={entry.description}>{entry.description}</span> : null}
          </div>
          <Toggle label={entry.workspace ? `${entry.name} · ${entry.workspace}` : entry.name} value={selected.has(entry.id)} disabled={lockSelection}
            onChange={() => onChange(customSkills(selected, entry.id))} />
        </li>)}
      </ul>}
  </section>;
}
