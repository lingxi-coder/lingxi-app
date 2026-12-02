import { useEffect, useRef, useState } from 'react';
import { codeOf, datasetRequest, EVENTS_LIMIT, readActivity, type Activity, type EventsPage } from './dataset-workspace-model.js';
import { datasetErrorText } from './dataset-errors.js';
import { intlTag, useTeamsText } from './i18n.js';
import type { TeamsApi } from './index.js';

type AgentKind = 'session' | 'app' | 'task' | 'bot' | 'chat';
/** One query or write an Agent made, as Core's `agentActivity` lists it (`at` in seconds). */
interface AgentEntry { at: number; agent: { kind: AgentKind; id: string }; action: string; rows: number }
interface AgentPage { entries: AgentEntry[]; cursor?: string | null }

const AGENT_PAGE = 25;
const AGENT_LABEL = { session: 'tw_dsw_agent_session', app: 'tw_dsw_agent_app', task: 'tw_dsw_agent_task', bot: 'teams_bot_tag', chat: 'tw_dsw_agent_chat' } as const;

/** What Agents did with the owner's dataset in the last 90 days, newest first. Core answers only the owner, without a share. */
function AgentActivity({ datasets, dataset, locale }: { datasets: NonNullable<TeamsApi['datasets']>; dataset: string; locale: string }) {
  const t = useTeamsText(locale);
  const [entries, setEntries] = useState<AgentEntry[]>();
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const sequence = useRef(0);

  async function read(after: string | null): Promise<void> {
    const current = ++sequence.current;
    setBusy(true); setError('');
    try {
      const page = await datasets<AgentPage>(datasetRequest(dataset, 'agentActivity', { limit: AGENT_PAGE, ...(after ? { after } : {}) }));
      if (current !== sequence.current) return;
      setEntries(previous => after ? [...(previous ?? []), ...page.entries] : page.entries);
      setCursor(page.cursor ?? null);
    } catch (failure) { if (current === sequence.current) setError(codeOf(failure)); }
    finally { if (current === sequence.current) setBusy(false); }
  }

  useEffect(() => {
    void read(null);
    return () => { ++sequence.current; };
    // `read` only closes over the dataset.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dataset, datasets]);

  const format = new Intl.DateTimeFormat(intlTag(locale), { dateStyle: 'medium', timeStyle: 'medium' });
  return <section className="tw-dsw-activity" aria-label={t('tw_dsw_agent_title')} aria-busy={busy}>
    <h4>{t('tw_dsw_agent_title')}</h4>
    <div className="tw-dsw-bar">
      <button type="button" disabled={busy} onClick={() => void read(null)}>{t('tw_dataset_refresh')}</button>
      {cursor && <button type="button" disabled={busy} onClick={() => void read(cursor)}>{t('tw_dsw_activity_more')}</button>}
    </div>
    {error && <p role="alert">{datasetErrorText(error, locale)}</p>}
    {busy && !entries && <p role="status">{t('tw_dsw_loading')}</p>}
    {entries && !entries.length && !busy && <p className="tw-hint">{t('tw_dsw_agent_empty')}</p>}
    {entries && entries.length > 0 && <ol className="tw-dsw-events">{entries.map((entry, index) => {
      const who = t(AGENT_LABEL[entry.agent.kind] ?? 'tw_dsw_agent_session');
      return <li key={`${entry.at}:${index}`}>
        <time dateTime={new Date(entry.at * 1000).toISOString()}>{format.format(new Date(entry.at * 1000))}</time>
        <span>{entry.action === 'put' || entry.action === 'patch' ? t('tw_dsw_agent_wrote_fmt', who) : t('tw_dsw_agent_read_fmt', who, entry.rows)}</span>
      </li>;
    })}</ol>}
  </section>;
}

/** The change events of a dataset across its shards, newest first, with a cursor per shard; for its owner, also Agent activity. */
export function DatasetActivity({ api, dataset, via, locale, lazy, owner }: {
  api: Pick<TeamsApi, 'datasets'>; dataset: string; via?: string | null; locale: string; lazy?: boolean; owner?: boolean;
}) {
  const t = useTeamsText(locale);
  const [activity, setActivity] = useState<Activity>();
  const [open, setOpen] = useState(!lazy);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const sequence = useRef(0);
  const datasets = api.datasets;

  async function read(from?: Activity): Promise<void> {
    if (!datasets) return;
    const current = ++sequence.current;
    setBusy(true); setError('');
    try {
      const next = await readActivity((shard, after) => datasets<EventsPage>(datasetRequest(dataset, 'events',
        { shard, limit: EVENTS_LIMIT, ...(after ? { after } : {}) }, undefined, via)), from);
      if (current === sequence.current) setActivity(next);
    } catch (failure) { if (current === sequence.current) setError(codeOf(failure)); }
    finally { if (current === sequence.current) setBusy(false); }
  }

  useEffect(() => {
    if (open) void read();
    return () => { ++sequence.current; };
    // Reads start when the section opens or the dataset changes; `read` only closes over them.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, dataset, via, datasets]);

  if (!datasets) return null;
  if (!open) return <button type="button" className="tw-link" onClick={() => setOpen(true)}>{t('tw_dsw_activity_show')}</button>;
  const format = new Intl.DateTimeFormat(intlTag(locale), { dateStyle: 'medium', timeStyle: 'medium' });
  return <section className="tw-dsw-activity" aria-label={t('tw_dsw_tab_activity')} aria-busy={busy}>
    <div className="tw-dsw-bar">
      <button type="button" disabled={busy} onClick={() => void read(activity)}>{t('tw_dataset_refresh')}</button>
      {activity?.more && <button type="button" disabled={busy} onClick={() => void read(activity)}>{t('tw_dsw_activity_more')}</button>}
    </div>
    {error && <p role="alert">{datasetErrorText(error, locale)}</p>}
    {activity?.state === 'nearingRetention' && <p className="tw-hint">{t('tw_dsw_activity_retention')}</p>}
    {busy && !activity && <p role="status">{t('tw_dsw_loading')}</p>}
    {activity && !activity.events.length && !busy && <p className="tw-hint">{t('tw_dsw_activity_empty')}</p>}
    {activity && activity.events.length > 0 && <ol className="tw-dsw-events">{activity.events.map(event => <li key={`${event.shard}:${event.id}`}>
      <time dateTime={event.committedAt}>{format.format(new Date(event.committedAt))}</time>
      <span>{event.archived ? t('tw_dsw_event_archived_fmt', event.reference?.record ?? '') : t('tw_dsw_event_changed_fmt', event.reference?.record ?? '', event.reference?.revision ?? 0)}</span>
    </li>)}</ol>}
    {owner && !via && <AgentActivity datasets={datasets} dataset={dataset} locale={locale} />}
  </section>;
}
