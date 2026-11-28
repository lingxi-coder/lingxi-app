import { useEffect, useRef, useState } from 'react';
import { codeOf, datasetRequest, EVENTS_LIMIT, readActivity, type Activity, type EventsPage } from './dataset-workspace-model.js';
import { datasetErrorText } from './dataset-errors.js';
import { intlTag, useTeamsText } from './i18n.js';
import type { TeamsApi } from './index.js';

/** The change events of a dataset across its shards, newest first, with a cursor per shard. */
export function DatasetActivity({ api, dataset, via, locale, lazy }: {
  api: Pick<TeamsApi, 'datasets'>; dataset: string; via?: string | null; locale: string; lazy?: boolean;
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
  </section>;
}
