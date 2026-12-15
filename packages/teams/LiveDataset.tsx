import { channelWriteScope } from './messages.js';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactElement } from 'react';
import { createCloudProvidersApi, type CloudProvidersApi, type DatasetTransport } from './cloud-providers.js';
import { DestinationPicker, type Target } from './DatasetDestination.js';
import { QueryGrid, liveProviderStateText, nodeStateText, providerErrorText, type GridColumn } from './DatasetProviders.js';
import { datasetErrorText } from './dataset-errors.js';
import { codeOf, datasetRequest, labelOf, randomId, type Described } from './dataset-workspace-model.js';
import type { DataProvidersApi, ProviderRow, QueryPage } from './data-providers.js';
import { dataText, type DataKey, type DataText } from './data-text.js';
import { useTeamsText } from './i18n.js';
import type { TeamSummary, TeamsApi } from './index.js';
import {
  columnKind, partitionList, reportColumns, reportProblem, reportSpecOf, type ProviderNode, type ReportDraft, type ReportProblem,
} from './provider-model.js';

const PROBLEM_KEYS = {
  title: 'rp_problem_title', group: 'rp_problem_group', partition: 'rp_problem_partition', same: 'rp_problem_same', field: 'rp_problem_field',
  scale: 'rp_problem_scale',
} as const satisfies Record<ReportProblem, DataKey>;

/** What the live views read of a described dataset; the Dataset page and a shared card both have it. */
export type LiveView = {
  schemaVersion: number; schema: { title?: string; properties?: Record<string, unknown> };
  backing?: { kind: string; key?: string[]; partition?: string } | null; provider?: Described['provider'];
};

/** The columns of a live dataset as the grid shows them: the schema's fields, titled. */
export function liveColumns(described: Pick<LiveView, 'schema'>): GridColumn[] {
  return Object.entries(described.schema.properties ?? {}).map(([name, shape]) => ({
    name, label: labelOf(name, shape), kind: columnKind(shape as Record<string, unknown>),
  }));
}

/** What a client without the Desktop host shows in place of a live dataset's records. */
export function DesktopOnly({ locale, provider }: { locale: string; provider?: string }): ReactElement {
  const d = dataText(locale);
  return <div className="personal-dataset-notice tw-dp-desktop" role="status">
    <h3>{d('v_desktop_title')}</h3>
    <p>{d('v_desktop_body_fmt', provider ?? '')}</p>
  </div>;
}

/**
 * The records of a live dataset. A dataset of a cloud provider is read by the Data service itself (`queryLive`), for its owner and for a
 * member who holds a share, on Web and Desktop alike. A dataset of a provider on a Mac is read through that Mac's host: locally for the
 * owner, through the owner's Mac for a member (`via`), and only on a Desktop. The owner can filter and sort; a member pages through what
 * the share allows.
 */
export function LiveRecords({ api, locale, dataset, via, described, capabilities, owner }: {
  api: Pick<TeamsApi, 'datasets' | 'providers'>; locale: string; dataset: string; via?: string; described: LiveView;
  capabilities?: ProviderRow['capabilities']['query']; owner: boolean;
}): ReactElement {
  if (described.provider?.plane === 'cloud') {
    return api.datasets
      ? <CloudRecords request={api.datasets} locale={locale} dataset={dataset} via={via} described={described} capabilities={capabilities} owner={owner} />
      : <DesktopOnly locale={locale} provider={described.provider.name} />;
  }
  return api.providers
    ? <DesktopRecords providers={api.providers} locale={locale} dataset={dataset} via={via} described={described} capabilities={capabilities} owner={owner} />
    : <DesktopOnly locale={locale} provider={described.provider?.name} />;
}

type RecordsProps = { locale: string; dataset: string; via?: string; described: LiveView; capabilities?: ProviderRow['capabilities']['query']; owner: boolean };

function DesktopRecords({ providers, ...rest }: RecordsProps & { providers: DataProvidersApi }): ReactElement {
  const { dataset, via } = rest;
  const run = useCallback((query: Parameters<DataProvidersApi['query']>[0]['query']): Promise<QueryPage> =>
    providers.query({ target: 'dataset', dataset, ...(via ? { via } : {}), query }), [providers, dataset, via]);
  return <LiveGrid {...rest} run={run} />;
}

function CloudRecords({ request, ...rest }: RecordsProps & { request: DatasetTransport }): ReactElement {
  const { dataset, via } = rest;
  const cloud = useMemo(() => createCloudProvidersApi(request), [request]);
  const run = useCallback((query: Parameters<CloudProvidersApi['queryLive']>[0]['query']): Promise<QueryPage> =>
    cloud.queryLive({ dataset, ...(via ? { via } : {}), query }), [cloud, dataset, via]);
  return <LiveGrid {...rest} run={run} />;
}

function LiveGrid({ locale, dataset, via, described, capabilities, owner, run }: RecordsProps & { run(query: Parameters<DataProvidersApi['query']>[0]['query']): Promise<QueryPage> }): ReactElement {
  const d = dataText(locale);
  const columns = useMemo(() => liveColumns(described), [described]);
  const keys = useMemo(() => owner && described.backing?.kind === 'table' ? described.backing.key ?? [] : [], [owner, described.backing]);
  return <div className="tw-dp-live">
    <p className="tw-hint">{described.provider ? d('v_source_fmt', described.provider.name) : ''}</p>
    <QueryGrid key={`${dataset}/${via ?? ''}/${described.schemaVersion}`} locale={locale} columns={columns} keys={keys} capabilities={capabilities}
      filterable={owner} caption={described.schema.title || dataset} run={run} />
  </div>;
}

/** The fields of a live dataset, its source table and its key and partition columns. */
export function LiveStructure({ locale, described, node }: { locale: string; described: Described; node?: ProviderNode }): ReactElement {
  const t = useTeamsText(locale), d = dataText(locale);
  const table = described.backing?.kind === 'table' ? described.backing : undefined;
  const required = new Set(described.schema.required ?? []);
  return <div className="tw-dsw-structure tw-dp-structure">
    {described.provider && <dl className="tw-dp-facts">
      <div><dt>{d('v_source_fmt', described.provider.name)}</dt><dd>{node ? nodeStateText(node, d) : liveProviderStateText(described.provider, d)}</dd></div>
      {table?.table && <div><dt>{d('v_table')}</dt><dd>{[table.namespace, table.table].filter(Boolean).join('.')}</dd></div>}
      {table?.partition && <div><dt>{d('v_partition')}</dt><dd>{table.partition}</dd></div>}
    </dl>}
    <div className="tw-data-table-scroll" tabIndex={0} role="region" aria-label={t('tw_dsw_tab_structure')}>
      <table className="tw-data-table">
        <caption className="tw-dsw-sr">{t('tw_dsw_tab_structure')}</caption>
        <thead><tr><th scope="col">{d('t_col_name')}</th><th scope="col">{d('t_col_type')}</th><th scope="col">{d('t_col_null')}</th><th scope="col">{d('t_col_key')}</th></tr></thead>
        <tbody>{liveColumns(described).map(column => <tr key={column.name}>
          <th scope="row" title={column.name}>{column.label}</th>
          <td>{column.kind === 'other' ? t('tw_dsw_kind_other') : t(KIND_TEXT[column.kind])}</td>
          <td>{required.has(column.name) ? t('tw_dsw_no') : t('tw_dsw_yes')}</td>
          <td>{table?.key.includes(column.name) ? '●' : ''}</td>
        </tr>)}</tbody>
      </table>
    </div>
  </div>;
}

const KIND_TEXT = {
  text: 'tw_dsw_kind_string', integer: 'tw_dsw_kind_integer', number: 'tw_dsw_kind_number', boolean: 'tw_dsw_kind_boolean', datetime: 'tw_dsw_kind_datetime',
} as const;

// ------------------------------------------------------------------------------------------------ publish a report

type Attempt = {
  operation: string; shareOperation: string; spec: ReturnType<typeof reportSpecOf>; partitions: string[]; target: Target;
  audience?: { audienceDigest: string }; plan?: Record<string, unknown>; prepared?: { binding: string; spec: ReturnType<typeof reportSpecOf> };
  signed?: { payload: string; signature: string }; release?: unknown; shared?: boolean;
};

/**
 * Publish a report of a live dataset into a conversation (owner only). For a provider on a Mac, that Mac does it: the Data service
 * prepares the capture, the host computes and signs it, the service publishes it. For a cloud provider the service captures the report
 * itself (`captureReport`) from the dataset's own table. Either way the report is then shared as a fixed message. Each step is kept, so
 * a retry continues from the step that failed.
 */
export function PublishReportTab({ api, uid, teams, locale, dataset, described, node }: {
  api: TeamsApi; uid: string; teams: TeamSummary[]; locale: string; dataset: string; described: Described; node?: ProviderNode;
}): ReactElement {
  const t = useTeamsText(locale), d = dataText(locale);
  const id = useId();
  const columns = useMemo(() => reportColumns(described.schema.properties ?? {}), [described.schema]);
  const table = described.backing?.kind === 'table' ? described.backing : undefined;
  const [draft, setDraft] = useState<ReportDraft>(() => ({
    title: described.schema.title ?? '', group: columns.texts.find(name => name !== table?.partition) ?? '', partition: table?.partition ?? '',
    metric: 'count', field: columns.numbers[0]?.name ?? '', scale: '2',
  }));
  const [partitions, setPartitions] = useState('');
  const [target, setTarget] = useState<Target>();
  const [readers, setReaders] = useState<string[]>();
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState('');
  const [problem, setProblem] = useState('');
  const attempt = useRef<Attempt>();
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);
  const providers = api.providers;
  const cloudPlane = described.provider?.plane === 'cloud';
  const hosted = node?.cloud;
  const provider = node?.row;
  const cloud = useMemo(() => api.datasets ? createCloudProvidersApi(api.datasets) : undefined, [api.datasets]);

  useEffect(() => {
    setReaders(undefined);
    if (!target || !api.datasets) return;
    let current = true;
    void api.datasets<{ audience: Record<string, number> }>(datasetRequest(dataset, 'audience', { destination: target.destination }))
      .then(result => { if (current) setReaders(Object.keys(result.audience)); }, () => undefined);
    return () => { current = false; };
  }, [api, dataset, target]);

  const edit = <T,>(set: (value: T) => void) => (value: T) => { set(value); attempt.current = undefined; setDone(false); setError(''); setProblem(''); };

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (busy || !api.datasets || !table?.table || !(cloudPlane ? cloud && hosted && typeof table.namespace === 'string' : providers && provider && table.namespace)) return;
    const bad = reportProblem(draft, columns);
    if (bad) { setProblem(d(PROBLEM_KEYS[bad])); return; }
    if (!target) { setProblem(d('rp_choose')); return; }
    const request = api.datasets;
    // A plan names one provider version. Once the provider has changed, a retry of an unpublished attempt would be refused forever.
    const version = cloudPlane ? hosted?.version : provider?.version;
    if (attempt.current?.plan && attempt.current.release === undefined && attempt.current.plan.providerVersion !== version) attempt.current = undefined;
    const a = attempt.current ??= { operation: randomId('op'), shareOperation: randomId('op'), spec: reportSpecOf(draft, columns), partitions: partitionList(partitions), target };
    setBusy(true); setError(''); setProblem(''); setDone(false);
    try {
      const { destination, generation } = a.target;
      a.audience ??= await request<{ audienceDigest: string }>(datasetRequest(dataset, 'audience', { destination }));
      if (cloud && hosted) {
        if (!a.plan) {
          // The newest published release is the parent of the next one, wherever it was published from.
          const parent = (await request<{ reportHead?: string | null }>(datasetRequest(dataset, 'describe', {}))).reportHead ?? undefined;
          a.plan = { provider: hosted.provider, providerVersion: hosted.version, dataset, spec: a.spec, destination, audienceDigest: a.audience.audienceDigest,
            ...(a.partitions.length ? { partitions: a.partitions } : {}), ...(parent ? { parent } : {}) };
        }
        // The service runs the report's query and writes the release itself; the operation ID makes a retry the same release.
        a.release ??= (await cloud.captureReport({ dataset, operation: a.operation, plan: a.plan })).reference;
      } else if (providers && provider && table.namespace) {
        if (!a.prepared) {
          // The newest published release is the parent of the next one, wherever it was published from.
          const parent = (await request<{ reportHead?: string | null }>(datasetRequest(dataset, 'describe', {}))).reportHead ?? undefined;
          a.plan = { provider: provider.provider, providerVersion: provider.version, dataset, spec: a.spec, destination, audienceDigest: a.audience.audienceDigest,
            ...(a.partitions.length ? { partitions: a.partitions } : {}), ...(parent ? { parent } : {}) };
          a.prepared = await request<{ binding: string; spec: typeof a.spec }>(datasetRequest(dataset, 'prepareCapture', { plan: a.plan }));
        }
        a.signed ??= await providers.capture({ provider: provider.provider, dataset, binding: a.prepared.binding, spec: a.prepared.spec,
          relation: { namespace: table.namespace, table: table.table, key: table.key } });
        a.release ??= (await request<{ reference: unknown }>(datasetRequest(dataset, 'publishCapture', { plan: a.plan, capture: a.signed }, a.operation))).reference;
      }
      if (!a.shared) {
        await request({ action: 'share', dataset, operation: a.shareOperation, destination, generation,
          ...(a.target.channel ? { ...channelWriteScope(a.target.channel.conversation, uid),
            channelMode: a.target.channel.conversation.posting?.mode ?? 'chat' } : {}),
          audienceDigest: a.audience.audienceDigest, mode: 'pinned',
          projection: a.partitions.length ? { partitions: a.partitions } : {}, reference: a.release, text: a.spec.title });
        a.shared = true;
      }
      attempt.current = undefined;
      if (mounted.current) setDone(true);
    } catch (failure) {
      const code = codeOf(failure);
      // A report published meanwhile moved the parent: the next try starts over from a fresh plan.
      if (code === 'DATA_CONFLICT') attempt.current = undefined;
      if (mounted.current) setError(code);
    }
    finally { if (mounted.current) setBusy(false); }
  }

  if (cloudPlane ? !hosted : !providers) return cloudPlane ? <p className="tw-hint">{d('e_gone')}</p> : <DesktopOnly locale={locale} provider={described.provider?.name} />;
  if (!cloudPlane && !provider?.mine) return <p className="tw-hint">{d('rp_other_mac')}</p>;
  if (hosted && !hosted.enabled) return <p className="tw-hint">{d('e_disabled')}</p>;
  if (columns.texts.length < 2) return <p className="tw-hint">{d('rp_no_text')}</p>;
  const textColumn = (name: string) => liveColumns(described).find(column => column.name === name)?.label ?? name;
  return <form className="tw-form tw-dp-report" onSubmit={event => void submit(event)} noValidate aria-labelledby={`${id}-intro`}>
    <p id={`${id}-intro`} className="tw-hint">{d(cloudPlane ? 'rp_intro_cloud' : 'rp_intro')}</p>
    <label>{d('rp_title')}<input value={draft.title} maxLength={160} disabled={busy} onChange={event => edit(setDraft)({ ...draft, title: event.currentTarget.value })} /></label>
    <label>{d('rp_group')}<select value={draft.group} disabled={busy} onChange={event => edit(setDraft)({ ...draft, group: event.currentTarget.value })}>
      <option value="" />{columns.texts.map(name => <option key={name} value={name}>{textColumn(name)}</option>)}
    </select></label>
    <label>{d('rp_partition')}<select value={draft.partition} disabled={busy} onChange={event => edit(setDraft)({ ...draft, partition: event.currentTarget.value })}>
      <option value="" />{columns.texts.map(name => <option key={name} value={name}>{textColumn(name)}</option>)}
    </select><span className="tw-hint">{d('rp_partition_hint')}</span></label>
    <fieldset disabled={busy}>
      <legend>{d('rp_metric')}</legend>
      <label className="tw-check"><input type="radio" name={`${id}-metric`} checked={draft.metric === 'count'} onChange={() => edit(setDraft)({ ...draft, metric: 'count' })} /> {d('rp_count')}</label>
      {columns.numbers.length > 0 && <label className="tw-check"><input type="radio" name={`${id}-metric`} checked={draft.metric === 'sum'} onChange={() => edit(setDraft)({ ...draft, metric: 'sum' })} /> {d('rp_sum')}</label>}
    </fieldset>
    {draft.metric === 'sum' && <>
      <label>{d('rp_field')}<select value={draft.field} disabled={busy} onChange={event => edit(setDraft)({ ...draft, field: event.currentTarget.value })}>
        {columns.numbers.map(column => <option key={column.name} value={column.name}>{textColumn(column.name)}</option>)}
      </select></label>
      {columns.numbers.find(column => column.name === draft.field)?.integer === false && <label>{d('rp_scale')}
        <input inputMode="numeric" value={draft.scale} disabled={busy} onChange={event => edit(setDraft)({ ...draft, scale: event.currentTarget.value })} /></label>}
    </>}
    {!teams.length && <p>{t('tw_dsw_no_teams')}</p>}
    {teams.length > 0 && <DestinationPicker api={api} uid={uid} teams={teams} locale={locale} onChange={next => edit<Target | undefined>(setTarget)(next)} />}
    {readers && target && <p className="tw-hint">{d('rp_audience_fmt', readers.map(reader => reader === uid ? t('teams_you') : target.names.get(reader) ?? reader).join(' · '))}</p>}
    <label>{d('rp_partitions')}<input value={partitions} disabled={busy} onChange={event => edit(setPartitions)(event.currentTarget.value)} />
      <span className="tw-hint">{d('rp_partitions_hint')}</span></label>
    {problem && <p role="alert" className="tw-error">{problem}</p>}
    {error && <p role="alert" className="tw-error">{reportErrorText(error, d, locale)}</p>}
    {busy && <p role="status">{d('rp_working')}</p>}
    {done && <p role="status">{d('rp_done')}</p>}
    <div className="tw-dialog-actions">
      <button type="submit" className="tw-primary" disabled={busy}>{error && attempt.current ? t('common_retry') : d('rp_publish')}</button>
    </div>
  </form>;
}

function reportErrorText(code: string, d: DataText, locale: string): string {
  if (code === 'DATA_CONFLICT') return d('rp_changed');
  if (code === 'DATA_HOST_UNAVAILABLE' || code === 'PROVIDER_NOT_FOUND') return d(code === 'DATA_HOST_UNAVAILABLE' ? 'e_host' : 'e_gone');
  if (code.startsWith('PROVIDER_') || code.startsWith('USE_')) return providerErrorText(code, d);
  return datasetErrorText(code, locale);
}
