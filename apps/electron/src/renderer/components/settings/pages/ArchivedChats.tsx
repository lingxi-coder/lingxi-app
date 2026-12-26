import { currentLocale, tr } from '../../../i18n/locale';
import { useMemo, useState } from 'react';
import type { ArchivedSessionRecord } from '../../../../shared/settings';
import type { PageContentProps } from '../SettingsScreen';
import { Card } from '../rows';
import { useT } from '../../../theme/ThemeContext';
import { ghostButtonStyle, inputStyle } from './ghostButton';

const PAGE_SIZE = 50;

function archiveIndex(records: readonly ArchivedSessionRecord[], locale: string) {
  return records.map(row => ({
    row,
    key: JSON.stringify([row.projectPath, row.sessionId]),
    fields: [row.title, row.projectPath, row.sessionId].map(value => value?.toLocaleLowerCase(locale)),
  })).sort((a, b) => (b.row.archivedAt ?? '').localeCompare(a.row.archivedAt ?? ''));
}

function filterArchive(records: ReturnType<typeof archiveIndex>, query: string, locale: string) {
  const needle = query.trim().toLocaleLowerCase(locale);
  return needle ? records.filter(entry => entry.fields.some(value => value?.includes(needle))) : records;
}

export function archivedChatRows(records: readonly ArchivedSessionRecord[], query: string) {
  const locale = currentLocale();
  return filterArchive(archiveIndex(records, locale), query, locale).map(entry => entry.row);
}

export function ArchivedChats({ bridge, onClose }: PageContentProps) {
  const t = useT();
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const mode = bridge.bootstrap?.conversationSpaces.activeMode ?? 'chat';
  const spaces = bridge.bootstrap?.conversationSpaces;
  const [page, setPage] = useState(0);
  const locale = currentLocale();
  const archived = bridge.bootstrap?.settings.archivedSessions;
  const records = useMemo(() => archiveIndex((archived ?? []).filter(row => row.mode === mode
    && (row.projectId == null || spaces?.projects[row.projectId]?.includes(mode))), locale),
    [archived, mode, spaces?.projects, locale]);
  const rows = useMemo(() => filterArchive(records, query, locale), [records, query, locale]);
  const pageCount = Math.ceil(rows.length / PAGE_SIZE);
  const current = Math.max(0, Math.min(page, pageCount - 1));
  const formatter = useMemo(() => new Intl.DateTimeFormat(locale, {
    year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
  }), [locale]);
  const visible = useMemo(() => rows.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE).map(({ row, key }) => {
    const at = row.archivedAt && Date.parse(row.archivedAt);
    return { row, key, date: typeof at === 'number' && Number.isFinite(at) ? formatter.format(at) : undefined };
  }), [rows, current, formatter]);
  const restore = async (row: ArchivedSessionRecord) => {
    if (busy) return;
    setBusy(JSON.stringify([row.projectPath, row.sessionId]));
    setError('');
    try { await bridge.openSession(row.projectPath, row.sessionId); onClose(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(null); }
  };
  return <Card title={`${tr('settings_parity_archived')} (${records.length})`}>
    <div style={{ padding: 16 }}>
    <p style={{ color: t.text3, fontSize: 13 }}>{tr('desktop_shell_archived_desc')}</p>
    <input aria-label={tr('desktop_shell_archived_search')} placeholder={tr('desktop_shell_archived_placeholder')} value={query} onChange={(event) => { setQuery(event.target.value); setPage(0); }} style={{ ...inputStyle(t), width: '100%', boxSizing: 'border-box', marginBottom: 12 }} />
    {error && <p role="alert" style={{ color: t.danger }}>{error}</p>}
    {!rows.length && <p role="status" style={{ color: t.text3, fontSize: 13 }}>{records.length ? tr('desktop_shell_no_matching_chat') : tr('desktop_shell_no_archived_chat')}</p>}
    <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
      {visible.map(({ row, key, date }) => {
        return <li key={key} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 0', borderTop: `1px solid ${t.border}` }}>
          <div style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
            <div style={{ color: t.text, fontSize: 14 }}>{row.title || tr('session_untitled')}</div>
            <div style={{ color: t.text3, fontSize: 12, marginTop: 4 }}>{row.projectPath}</div>
            {date && <time dateTime={row.archivedAt} style={{ color: t.text3, fontSize: 12 }}>{date}</time>}
          </div>
          <button type="button" disabled={busy !== null} aria-label={tr('desktop_shell_restore_named', row.title || tr('session_untitled'))} onClick={() => void restore(row)} style={{ ...ghostButtonStyle(t, busy !== null), flexShrink: 0 }}>{busy === key ? tr('desktop_shell_restoring') : tr('desktop_shell_restore_open')}</button>
        </li>;
      })}
    </ul>
    {pageCount > 1 && <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 12 }}>
      <button type="button" disabled={!current} onClick={() => setPage(current - 1)} style={ghostButtonStyle(t, !current)}>{tr('tw_dsw_previous')}</button>
      <span role="status">{current + 1} / {pageCount}</span>
      <button type="button" disabled={current + 1 === pageCount} onClick={() => setPage(current + 1)} style={ghostButtonStyle(t, current + 1 === pageCount)}>{tr('tw_dataset_next')}</button>
    </div>}
    </div>
  </Card>;
}
