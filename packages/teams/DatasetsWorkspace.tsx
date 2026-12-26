import { teamsFeatures } from './releaseFeatures.js';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactElement, type ReactNode } from 'react';
import { DatasetActivity } from './DatasetActivity.js';
import { DatasetShareForm } from './DatasetConversation.js';
import { Confirm, Modal } from './DatasetDialog.js';
import { DestinationPicker, type Target } from './DatasetDestination.js';
import { DatasetPagePublisher } from './DatasetPage.js';
import { ProviderDialog, ProviderPage, TableBrowser, providerLine } from './DatasetProviders.js';
import { createCloudProvidersApi } from './cloud-providers.js';
import { LiveRecords, LiveStructure, PublishReportTab } from './LiveDataset.js';
import { datasetErrorText } from './dataset-errors.js';
import type { CloudProviderRow, ProviderRow } from './data-providers.js';
import { dataText } from './data-text.js';
import {
  discoveredDataset, parseSelection, providerNodes, selectionKey, type LiveProvider, type ProviderNode, type Selection,
} from './provider-model.js';
import {
  DEFAULT_PARTITION, IMPORT_CONCURRENCY, LIST_LIMIT, changedFields, cellText, classify, codeOf, datasetRequest, defaultsNeeded, discoverRequest,
  fieldProblem, fieldsOf, foldPreview, importOperation, importRecords, inBatches, inferCsv, labelOf, mappingOf, migrationOperation, newField,
  randomId, schemaOf, withIds, cellValue, draftFromSchema,
  type CsvImport, type Described, type FieldDraft, type FieldKind, type MigrationAttempt, type MigrationState, type ObjectShape,
  type PreviewPage, type RecordPage, type Row, type Preview,
} from './dataset-workspace-model.js';
import { tk, useTeamsText, type TeamsText } from './i18n.js';
import type { TeamSummary, TeamsApi } from './index.js';
import { rovingIndex } from './roving.js';

type Call = <T>(dataset: string, action: string, fields?: Record<string, unknown>, operation?: string) => Promise<T>;
type Status = 'loading' | 'ready' | 'error';

/** One line of the left list; `key` is what `onSelect` gets back (`selectionKey`). */
export type DatasetItem = { key: string; title: string };
/**
 * One provider's entries in the left list: "LingXi Cloud" (the stored datasets) first, then each provider with its live datasets and,
 * once shown, its tables.
 */
export type DatasetGroup = {
  id: string; label: string; status: Status; items: DatasetItem[]; hasMore: boolean;
  /** Absent for LingXi Cloud. */
  provider?: { node: ProviderNode; key: string; expanded: boolean; tables: { status: Status; items: DatasetItem[] } };
};
export type DatasetCatalog = {
  groups: DatasetGroup[]; selected: string; busy: boolean;
  onAddProvider?(): void;
  onSelect(key: string): void; onRetry(group: string): void; onMore(group: string): void; onToggle(group: string): void;
};

export type DatasetsPage = {
  heading?: ReactNode;
  icon?: ReactNode;
  actions?: ReactNode;
  /** Wraps the create form, for a host that offers more providers than LingXi Cloud. */
  renderCreate?(options: { form: ReactNode; busy: boolean; close(): void }): ReactNode;
  /** Takes the dataset list out of the workspace, for a host with its own sidebar. */
  renderCatalog?(catalog: DatasetCatalog): ReactNode;
  /** Renders the workspace actions in a host toolbar. */
  renderActions?(actions: ReactNode): ReactNode;
};

const FIELD_KINDS: FieldKind[] = ['string', 'integer', 'number', 'boolean', 'datetime'];
const KIND_KEYS = {
  string: tk('tw_dsw_kind_string'), integer: tk('tw_dsw_kind_integer'), number: tk('tw_dsw_kind_number'), boolean: tk('tw_dsw_kind_boolean'),
  datetime: tk('tw_dsw_kind_datetime'), other: tk('tw_dsw_kind_other'),
} as const;
const TAB_KEYS = {
  records: tk('tw_dsw_tab_records'), structure: tk('tw_dsw_tab_structure'), activity: tk('tw_dsw_tab_activity'), share: tk('tw_dsw_tab_share'),
  pages: tk('tw_dsw_tab_pages'),
} as const;
const CELL_KEYS = {
  required: tk('tw_dsw_cell_required'), number: tk('tw_dsw_cell_number'), integer: tk('tw_dsw_cell_integer'), boolean: tk('tw_dsw_cell_boolean'),
  datetime: tk('tw_dsw_cell_datetime'), json: tk('tw_dsw_cell_json'),
} as const;
const CSV_KEYS = {
  empty: tk('tw_dsw_csv_empty'), noHeader: tk('tw_dsw_csv_no_header'), tooManyColumns: tk('tw_dsw_csv_too_many_columns'),
  tooManyRows: tk('tw_dsw_csv_too_many_rows'), tooLarge: tk('tw_dsw_csv_too_large'),
} as const;

// ---------------------------------------------------------------------------------------------------- list

/** The provider groups with their datasets. A host with a sidebar renders this inside it. */
export function DatasetList({ catalog, icon, locale, className }: { catalog: DatasetCatalog; icon?: ReactNode; locale: string; className?: string }): ReactElement {
  const t = useTeamsText(locale), d = dataText(locale);
  const heading = useId();
  const unavailable = catalog.busy;
  const item = (entry: DatasetItem, live?: boolean) => <li key={entry.key}>
    <button type="button" className="tw-dsw-item" title={entry.title} data-live={live || undefined}
      aria-current={catalog.selected === entry.key ? 'page' : undefined} aria-disabled={unavailable || undefined}
      onClick={() => { if (!unavailable && catalog.selected !== entry.key) catalog.onSelect(entry.key); }}>
      {icon}<span>{entry.title}</span>
    </button>
  </li>;
  return <nav className={className ?? 'tw-dsw-list'} aria-label={t('tw_dsw_list_label')}>
    {catalog.groups.map(group => {
      const provider = group.provider;
      return <section key={group.id} aria-labelledby={`${heading}-${group.id}`} data-provider={provider ? provider.node.state : undefined}>
        {provider ? <div className="tw-dp-group-head">
          <button type="button" className="tw-dp-toggle" aria-expanded={provider.expanded} disabled={!provider.node.browsable}
            aria-label={d(provider.expanded ? 'hide_fmt' : 'show_fmt', group.label)} onClick={() => catalog.onToggle(group.id)}>{provider.expanded ? '▾' : '▸'}</button>
          <h3 id={`${heading}-${group.id}`}>
            <button type="button" className="tw-dp-head-item" title={group.label} aria-current={catalog.selected === provider.key ? 'page' : undefined}
              aria-disabled={unavailable || undefined} onClick={() => { if (!unavailable && catalog.selected !== provider.key) catalog.onSelect(provider.key); }}>
              <span>{group.label}</span><small>{providerLine(provider.node, d)}</small>
            </button>
          </h3>
        </div> : <h3 id={`${heading}-${group.id}`}>{group.label}</h3>}
        {group.status === 'loading' && catalog.selected && !group.items.length && <p role="status">{t('tw_dsw_loading')}</p>}
        {group.status === 'error' && catalog.selected && <div className="tw-dsw-list-error">
          <p role="alert">{t('tw_dsw_load_failed')}</p>
          <button type="button" disabled={catalog.busy} onClick={() => catalog.onRetry(group.id)}>{t('common_retry')}</button>
        </div>}
        {!provider && group.status === 'ready' && !group.items.length && <p>{t('tw_dsw_none')}</p>}
        {group.items.length > 0 && <ul>{group.items.map(entry => item(entry, !!provider))}</ul>}
        {group.hasMore && <button type="button" className="tw-dsw-more" disabled={unavailable || group.status !== 'ready'} onClick={() => catalog.onMore(group.id)}>{t('tw_dataset_more')}</button>}
        {provider?.expanded && <div className="tw-dp-tables">
          <h4>{d('group_tables')}</h4>
          {provider.tables.status === 'loading' && <p role="status">{d('tables_loading')}</p>}
          {provider.tables.status === 'error' && <p role="alert">{d('tables_failed')}</p>}
          {provider.tables.status === 'ready' && !provider.tables.items.length && <p>{d('tables_none')}</p>}
          {provider.tables.items.length > 0 && <ul>{provider.tables.items.map(entry => item(entry))}</ul>}
        </div>}
      </section>;
    })}
  </nav>;
}

// ------------------------------------------------------------------------------------------------ workspace

/**
 * The signed-in person's datasets in LingXi Cloud (Dataset v2): create from fields or a CSV file, and for the selected dataset its
 * records, structure, activity, sharing into a Team conversation, interactive pages and deletion.
 */
export function DatasetsWorkspace({ api, uid, teams, locale, page, schemaDraft }: {
  api: TeamsApi; uid: string; teams: TeamSummary[]; locale: string; page?: DatasetsPage;
  /** A JSON Schema the latest assistant reply offered (`schemaFromReply`); the New dataset dialog can fill the fields from it. */
  schemaDraft?: string;
}): ReactElement | null {
  const datasets = teamsFeatures.datasetManagement && api.datasets;
  return datasets ? <WorkspaceBody key={uid} api={api} request={datasets} uid={uid} teams={teams} locale={locale} page={page} schemaDraft={schemaDraft} /> : null;
}

type Tables = { status: Status; items: DatasetItem[] };

function WorkspaceBody({ api, request, uid, teams, locale, page, schemaDraft }: {
  api: TeamsApi; request: NonNullable<TeamsApi['datasets']>; uid: string; teams: TeamSummary[]; locale: string; page?: DatasetsPage; schemaDraft?: string;
}): ReactElement {
  const t = useTeamsText(locale), d = dataText(locale);
  const providers = api.providers;
  const cloud = useMemo(() => createCloudProvidersApi(request), [request]);
  const life = useRef(0);
  const discovery = useRef(0);
  const selection = useRef('');
  const [ids, setIds] = useState<string[]>([]);
  const [titles, setTitles] = useState<Record<string, string>>({});
  /** The provider each live dataset reads through. */
  const [liveOf, setLiveOf] = useState<Record<string, LiveProvider>>({});
  const [cursor, setCursor] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>('loading');
  const [failedAfter, setFailedAfter] = useState<string>();
  const [selected, setSelected] = useState('');
  const [creating, setCreating] = useState(false);
  const [adding, setAdding] = useState(false);
  const [locked, setLocked] = useState(false);
  const [rows, setRows] = useState<ProviderRow[]>();
  const [cloudRows, setCloudRows] = useState<CloudProviderRow[]>();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [tables, setTables] = useState<Record<string, Tables>>({});
  const [fresh, setFresh] = useState('');
  const heading = useId();

  const call = useCallback<Call>((dataset, action, fields, operation) => request(datasetRequest(dataset, action, fields, operation)), [request]);
  const describeDataset = useMemo(() => {
    // The detail view and sidebar can need the same metadata while a read is in flight.
    const pending = new Map<string, Promise<Described>>();
    return (dataset: string, fresh = false): Promise<Described> => {
      const existing = pending.get(dataset);
      if (existing && !fresh) return existing;
      const read = call<Described>(dataset, 'describe').finally(() => {
        if (pending.get(dataset) === read) pending.delete(dataset);
      });
      pending.set(dataset, read);
      return read;
    };
  }, [call]);
  const updateTitle = useCallback((dataset: string, title: string): void => {
    setTitles(previous => previous[dataset] === title ? previous : { ...previous, [dataset]: title });
  }, []);

  const choose = useCallback((key: string) => { selection.current = key; setSelected(key); }, []);
  const chooseDataset = useCallback((dataset: string) => choose(selectionKey({ kind: 'dataset', dataset })), [choose]);

  const load = useCallback(async (after?: string, keep = false): Promise<void> => {
    const mark = life.current;
    const run = ++discovery.current;
    setStatus('loading');
    try {
      const result = await request<{ resources: { reference: { kind: string; dataset: string }; via?: string | null; mode?: string; provider?: Partial<LiveProvider> | null }[]; cursor: string | null }>(discoverRequest(after));
      if (life.current !== mark || discovery.current !== run) return;
      const own = result.resources.flatMap(resource => { const found = discoveredDataset(resource); return found ? [found] : []; });
      const found = own.map(entry => entry.dataset);
      setIds(previous => after ? [...previous, ...found.filter(id => !previous.includes(id))] : found);
      setLiveOf(previous => ({ ...(after ? previous : {}), ...Object.fromEntries(own.flatMap(entry => entry.provider ? [[entry.dataset, entry.provider] as const] : [])) }));
      setCursor(result.cursor);
      setStatus('ready');
      if (!keep && !selection.current && found[0]) chooseDataset(found[0]);
      void inBatches(found, IMPORT_CONCURRENCY, async dataset => {
        if (life.current !== mark || discovery.current !== run || selection.current === selectionKey({ kind: 'dataset', dataset })) return;
        try {
          const described = await describeDataset(dataset);
          if (life.current === mark && discovery.current === run) updateTitle(dataset, described.schema.title || dataset);
        } catch { /* The list falls back to the ID. */ }
      });
    } catch {
      if (life.current === mark && discovery.current === run) {
        setFailedAfter(after);
        setStatus('error');
      }
    }
  }, [request, describeDataset, chooseDataset, updateTitle]);

  useEffect(() => {
    life.current++;
    void load();
    return () => { life.current++; };
  }, [load]);

  /** The providers on this computer (Desktop) and the ones the Data service runs (Web and Desktop), read side by side. */
  const refreshProviders = useCallback(async (): Promise<void> => {
    const mark = life.current;
    await Promise.all([
      providers ? providers.list().then(
        list => { if (life.current === mark) setRows(list.providers); },
        () => { if (life.current === mark) setRows(previous => previous ?? []); }) : undefined,
      cloud.list().then(
        list => { if (life.current === mark) setCloudRows(list); },
        () => { if (life.current === mark) setCloudRows(previous => previous ?? []); }),
    ]);
  }, [providers, cloud]);
  useEffect(() => { void refreshProviders(); }, [refreshProviders]);

  const loadTables = useCallback(async (provider: string, plane: ProviderNode['plane']): Promise<void> => {
    const mark = life.current;
    const loading: Tables = { status: 'loading', items: [] };
    setTables(previous => ({ ...previous, [provider]: loading }));
    const finish = (result: Tables) => {
      if (life.current === mark) setTables(previous => previous[provider] === loading ? { ...previous, [provider]: result } : previous);
    };
    try {
      const catalog = await (plane === 'cloud' ? cloud.discover(provider) : providers!.discover(provider));
      if (life.current !== mark) return;
      const qualify = new Set(catalog.namespaces.filter(space => space.tables.length).map(space => space.name)).size > 1;
      const items = catalog.namespaces.flatMap(({ name: namespace, tables }) => tables.map(({ name: table }) => ({
        key: selectionKey({ kind: 'table', provider, namespace, table }),
        title: qualify && namespace ? `${namespace}.${table}` : table,
      })));
      finish({ status: 'ready', items });
    } catch { finish({ status: 'error', items: [] }); }
  }, [providers, cloud]);

  const seen = useMemo(() => new Map(Object.values(liveOf).map(provider => [provider.id, provider])), [liveOf]);
  const nodes = useMemo(() => providerNodes(rows, cloudRows, seen), [rows, cloudRows, seen]);
  const nodeOf = (id: string): ProviderNode | undefined => nodes.find(node => node.id === id);
  const current: Selection | undefined = parseSelection(selected);

  const byProvider = useMemo(() => {
    const buckets = new Map<string | undefined, DatasetItem[]>();
    for (const dataset of ids) {
      const provider = liveOf[dataset]?.id;
      let items = buckets.get(provider);
      if (!items) buckets.set(provider, items = []);
      items.push({ key: selectionKey({ kind: 'dataset', dataset }), title: titles[dataset] ?? dataset });
    }
    return buckets;
  }, [ids, liveOf, titles]);
  const cloudLabel = t('tw_dsw_provider_cloud');
  const groups = useMemo<DatasetGroup[]>(() => [
    { id: 'cloud', label: cloudLabel, status, hasMore: cursor !== null, items: byProvider.get(undefined) ?? [] },
    ...nodes.map((node): DatasetGroup => ({
      id: `provider:${node.id}`, label: node.name, status: 'ready', hasMore: false,
      items: byProvider.get(node.id) ?? [],
      provider: { node, key: selectionKey({ kind: 'provider', provider: node.id }), expanded: expanded.has(node.id) && node.browsable,
        tables: tables[node.id] ?? { status: 'loading', items: [] } },
    })),
  ], [byProvider, cloudLabel, status, cursor, nodes, expanded, tables]);
  const onAddProvider = cloudRows !== undefined && (!providers || rows !== undefined) && !locked
    ? () => setAdding(true)
    : undefined;
  const catalog: DatasetCatalog = {
    groups, selected, busy: locked,
    onAddProvider,
    onSelect: choose,
    onRetry: () => void load(failedAfter),
    onMore: () => { if (cursor && status === 'ready') void load(cursor); },
    onToggle: group => {
      const id = group.replace(/^provider:/u, '');
      const open = !expanded.has(id);
      setExpanded(previous => { const next = new Set(previous); if (open) next.add(id); else next.delete(id); return next; });
      const plane = nodeOf(id)?.plane;
      if (open && plane) void loadTables(id, plane);
    },
  };
  const left = page?.renderCatalog ? page.renderCatalog(catalog)
    : <DatasetList catalog={catalog} locale={locale} icon={page?.icon} />;

  function created(dataset: string, title: string): void {
    setTitles(previous => ({ ...previous, [dataset]: title }));
    setIds(previous => previous.includes(dataset) ? previous : [dataset, ...previous]);
    chooseDataset(dataset);
  }

  function removed(dataset: string): void {
    setIds(previous => previous.filter(id => id !== dataset));
    selection.current = '';
    setSelected('');
    void load();
  }

  async function registered(dataset: string): Promise<void> {
    await load(undefined, true);
    chooseDataset(dataset);
  }

  const createForm = <CreateDataset call={call} locale={locale} schemaDraft={schemaDraft} onLock={setLocked} onChanged={() => void load(undefined, true)}
    onCreated={(dataset, title) => { setCreating(false); created(dataset, title); }} onCancel={() => setCreating(false)} />;

  const title = page?.heading ?? <h2 id={heading}>{t('tw_dsw_title')}</h2>;
  const actions = <div className="personal-dataset-header-actions">
    {page?.actions}
    {!page?.renderCatalog && <button type="button" disabled={!onAddProvider} onClick={onAddProvider}><span aria-hidden="true">+</span>{d('add_provider')}</button>}
    <button type="button" className="personal-dataset-primary tw-primary" disabled={status === 'loading' && !ids.length}
      onClick={() => setCreating(true)}><span aria-hidden="true">+</span>{t('tw_dsw_new')}</button>
  </div>;
  const node = current && current.kind !== 'dataset' ? nodeOf(current.provider) : undefined;
  return <div className="tw-dsw" aria-labelledby={page?.heading ? undefined : heading}>
    {page?.renderActions
      ? <>{title}{page.renderActions(actions)}</>
      : <header className="personal-dataset-header">{title}{actions}</header>}
    <div className="tw-dsw-body">
      {!page?.renderCatalog && <aside className="tw-dsw-aside">{left}</aside>}
      {page?.renderCatalog && left}
      <main className="tw-dsw-main">
        {!current && status === 'loading' && <p className="tw-dsw-status" role="status">{t('tw_dsw_loading')}</p>}
        {!current && status === 'ready' && <div className="personal-dataset-empty">
          {page?.icon && <span className="personal-dataset-empty-icon">{page.icon}</span>}
          {nodes.length ? <h2>{d('choose_dataset')}</h2> : <><h2>{t('tw_dsw_empty')}</h2><p>{t('tw_dsw_empty_hint')}</p></>}
        </div>}
        {!current && status === 'error' && <div className="personal-dataset-notice tw-dsw-recovery">
          <p role="alert">{t('tw_dsw_load_failed')}</p>
          <button type="button" onClick={() => catalog.onRetry('cloud')}>{t('common_retry')}</button>
        </div>}
        {current?.kind === 'dataset' && <DatasetDetail key={current.dataset} api={api} call={call} uid={uid} teams={teams} locale={locale} dataset={current.dataset}
          title={titles[current.dataset] ?? current.dataset} source={liveOf[current.dataset]?.name ?? t('tw_dsw_provider_cloud')} icon={page?.icon}
          nodes={nodes} describeDataset={describeDataset} onTitle={updateTitle}
          onDeleted={() => removed(current.dataset)} />}
        {current?.kind === 'provider' && node && <ProviderPage key={node.id} providers={providers} cloud={cloud} locale={locale} node={node} autoTest={fresh === node.id}
          onChanged={() => void refreshProviders()}
          onRemoved={() => { selection.current = ''; setSelected(''); void refreshProviders(); }} />}
        {current?.kind === 'table' && node && (node.plane === 'cloud' || providers) && <TableBrowser key={selected} providers={providers} cloud={cloud} locale={locale} node={node}
          namespace={current.namespace} table={current.table} onRegistered={dataset => void registered(dataset)} />}
      </main>
    </div>
    {creating && <Modal title={t('tw_dsw_new')} locked={locked} onClose={() => setCreating(false)}>
      {page?.renderCreate ? page.renderCreate({ form: createForm, busy: locked, close: () => setCreating(false) }) : createForm}
    </Modal>}
    {adding && <ProviderDialog providers={providers} cloud={cloud} locale={locale} onClose={() => setAdding(false)}
      onSaved={provider => {
        setAdding(false); setFresh(provider);
        void refreshProviders();
        choose(selectionKey({ kind: 'provider', provider }));
      }} />}
  </div>;
}

// ---------------------------------------------------------------------------------------------------- shared

function FieldEditor({ fields, onChange, disabled, locked, t }: {
  fields: FieldDraft[]; onChange(next: FieldDraft[]): void; disabled?: boolean; locked?: boolean; t: TeamsText;
}): ReactElement {
  const edit = (key: string, patch: Partial<FieldDraft>) => onChange(fields.map(field => field.key === key ? { ...field, ...patch } : field));
  return <div className="tw-dsw-fields" role="group" aria-label={t('tw_dsw_fields')}>
    <div className="tw-dsw-field tw-dsw-field-head" aria-hidden="true">
      <span>{t('tw_dsw_field_name')}</span><span>{t('tw_dsw_field_type')}</span><span>{t('tw_dsw_field_required')}</span><span />
    </div>
    {fields.map((field, index) => <div className="tw-dsw-field" key={field.key}>
      <input value={field.label} maxLength={80} disabled={disabled} aria-label={`${t('tw_dsw_field_name')} ${index + 1}`}
        onChange={event => edit(field.key, { label: event.currentTarget.value })} />
      <select value={field.kind} disabled={disabled || field.kind === 'other'} aria-label={`${t('tw_dsw_field_type')} ${index + 1}`}
        onChange={event => edit(field.key, { kind: event.currentTarget.value as FieldKind })}>
        {field.kind === 'other' ? <option value="other">{t(KIND_KEYS.other)}</option>
          : FIELD_KINDS.map(kind => <option key={kind} value={kind}>{t(KIND_KEYS[kind])}</option>)}
      </select>
      <label className="tw-check"><input type="checkbox" checked={field.required} disabled={disabled}
        onChange={event => edit(field.key, { required: event.target.checked })} />
        <span className="tw-dsw-sr">{t('tw_dsw_field_required')} {index + 1}</span></label>
      {!locked ? <button type="button" className="tw-icon-btn" disabled={disabled} aria-label={t('tw_dsw_field_remove_fmt', field.label || String(index + 1))}
        onClick={() => onChange(fields.filter(other => other.key !== field.key))}>×</button> : <span />}
    </div>)}
    {!locked && <button type="button" className="tw-link tw-dsw-add" disabled={disabled}
      onClick={() => onChange([...fields, newField()])}>{t('tw_dsw_field_add')}</button>}
  </div>;
}

function fieldProblemText(problem: ReturnType<typeof fieldProblem>, t: TeamsText): string {
  switch (problem) {
    case 'empty': return t('tw_dsw_problem_empty');
    case 'tooMany': return t('tw_dsw_problem_many');
    case 'blankLabel': return t('tw_dsw_problem_blank');
    case 'longLabel': return t('tw_dsw_problem_long');
    default: return '';
  }
}

// ---------------------------------------------------------------------------------------------------- create

export function CreateDataset({ call, locale, schemaDraft, onLock, onChanged, onCreated, onCancel }: {
  call: Call; locale: string; schemaDraft?: string; onLock(locked: boolean): void; onChanged(): void; onCreated(dataset: string, title: string): void; onCancel(): void;
}): ReactElement {
  const t = useTeamsText(locale);
  const nameInput = useId(), fileInput = useId();
  const [source, setSource] = useState<'fields' | 'csv'>('fields');
  const [name, setName] = useState('');
  const [fields, setFields] = useState<FieldDraft[]>(() => [newField()]);
  const [csv, setCsv] = useState<CsvImport>();
  const [csvProblem, setCsvProblem] = useState('');
  const [progress, setProgress] = useState<{ done: number; total: number }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [problem, setProblem] = useState('');
  /** Save acknowledgements by original CSV position, including lanes that finish after another lane fails. */
  const attempt = useRef<{ dataset: string; token: string; created: boolean; confirmed: Set<number> }>();
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const draft = useMemo(() => schemaDraft ? draftFromSchema(schemaDraft) : undefined, [schemaDraft]);
  const touch = () => { attempt.current = undefined; setProgress(undefined); setError(''); setProblem(''); };
  const lock = (value: boolean) => { setBusy(value); onLock(value); };
  const columns = source === 'csv' ? csv?.fields : fields;

  async function readFile(file: File | undefined): Promise<void> {
    touch(); setCsv(undefined); setCsvProblem('');
    if (!file) return;
    if (!name.trim()) setName(file.name.replace(/\.[^.]+$/u, '').slice(0, 80));
    const result = file.size > 4 * 1024 * 1024 ? { problem: 'tooLarge' as const } : inferCsv(await file.text());
    if ('problem' in result) setCsvProblem(t(CSV_KEYS[result.problem]));
    else setCsv({ ...result, fields: withIds(result.fields) });
  }

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (busy || !columns) return;
    const bad = fieldProblem(columns);
    if (bad) { setProblem(fieldProblemText(bad, t)); return; }
    if (!name.trim()) { setProblem(t('tw_dsw_problem_name')); return; }
    const typed = source === 'csv' ? withIds(columns) : columns;
    const records = source === 'csv' && csv ? importRecords(typed, csv.rows) : { records: [] };
    if ('line' in records) {
      setProblem(records.code === 'size' ? t('tw_dsw_csv_row_size_fmt', records.line)
        : t('tw_dsw_csv_row_fmt', records.line, records.field, t(CELL_KEYS[records.code])));
      return;
    }
    const schema = schemaOf(name, typed);
    const current = attempt.current ??= {
      dataset: randomId('ds'), token: crypto.randomUUID().replace(/-/gu, ''), created: false, confirmed: new Set<number>(),
    };
    lock(true); setError(''); setProblem('');
    try {
      if (!current.created) {
        await call(current.dataset, 'create', { schema }, importOperation(current.token, 'create'));
        current.created = true;
      }
      const total = records.records.length;
      if (total) {
        const pending: number[] = [];
        for (let index = 0; index < total; index++) if (!current.confirmed.has(index)) pending.push(index);
        setProgress({ done: current.confirmed.size, total });
        await inBatches(pending, IMPORT_CONCURRENCY, async index => {
          const row = records.records[index]!;
          await call(current.dataset, 'put', { record: row.record, expectedRevision: 0, schemaVersion: 1, partition: DEFAULT_PARTITION, value: row.value },
            importOperation(current.token, index));
          current.confirmed.add(index);
          if (mounted.current) setProgress({ done: current.confirmed.size, total });
        });
      }
      attempt.current = undefined;
      onCreated(current.dataset, name.trim());
    } catch (failure) {
      if (mounted.current) setError(codeOf(failure));
      if (current.created) onChanged();
    } finally { if (mounted.current) lock(false); else onLock(false); }
  }

  return <form className="tw-form tw-dsw-create" onSubmit={event => void submit(event)} noValidate>
    <div className="tw-segment" role="radiogroup" aria-label={t('tw_dsw_create_from')}>
      {(['fields', 'csv'] as const).map(value => <label key={value} className="tw-segment-option" data-checked={source === value}>
        <input type="radio" name="source" value={value} checked={source === value} disabled={busy}
          onChange={() => { touch(); setSource(value); }} />{t(value === 'fields' ? 'tw_dsw_create_fields' : 'tw_dsw_create_csv')}
      </label>)}
    </div>
    {draft && source === 'fields' && <button type="button" className="tw-link tw-dsw-draft" disabled={busy}
      onClick={() => { touch(); setName(draft.title); setFields(draft.fields.map(field => ({ ...field }))); }}>{t('tw_dsw_use_reply_schema')}</button>}
    <label htmlFor={nameInput}>{t('tw_dsw_name')}</label>
    <input id={nameInput} value={name} maxLength={80} disabled={busy} autoFocus onChange={event => { touch(); setName(event.currentTarget.value); }} />
    {source === 'csv' && <>
      <label htmlFor={fileInput}>{t('tw_dsw_csv_file')}</label>
      <input id={fileInput} type="file" accept=".csv,.tsv,.txt,text/csv,text/plain" disabled={busy}
        aria-describedby={`${fileInput}-hint`} onChange={event => void readFile(event.currentTarget.files?.[0])} />
      <p id={`${fileInput}-hint`} className="tw-hint">{t('tw_dsw_csv_hint')}</p>
      {csvProblem && <p role="alert" className="tw-error">{csvProblem}</p>}
    </>}
    {columns && (source === 'fields' || csv) && <>
      <FieldEditor fields={columns} disabled={busy} locked={source === 'csv'} t={t}
        onChange={next => { touch(); if (source === 'csv') setCsv(csv && { ...csv, fields: next }); else setFields(next); }} />
      {source === 'csv' && csv && <>
        <p className="tw-hint">{t('tw_dsw_csv_rows_fmt', csv.rows.length)}</p>
        <div className="tw-data-table-scroll" tabIndex={0} role="region" aria-label={t('tw_dsw_csv_preview')}>
          <table className="tw-data-table">
            <caption>{t('tw_dsw_csv_preview')}</caption>
            <thead><tr>{csv.fields.map(field => <th key={field.key} scope="col">{field.label}</th>)}</tr></thead>
            <tbody>{csv.rows.slice(0, 5).map((row, at) => <tr key={at}>{row.map((cell, column) => <td key={column}>{cell}</td>)}</tr>)}</tbody>
          </table>
        </div>
      </>}
    </>}
    {progress && <p role="status"><progress value={progress.done} max={progress.total} aria-label={t('tw_dsw_importing')} /> {t('tw_dsw_import_progress_fmt', progress.done, progress.total)}</p>}
    {problem && <p role="alert" className="tw-error">{problem}</p>}
    {error && <p role="alert" className="tw-error">{datasetErrorText(error, locale)}{attempt.current?.created && ` ${t('tw_dsw_import_retry')}`}</p>}
    <div className="tw-dialog-actions personal-dataset-form-actions">
      <button type="button" disabled={busy} onClick={onCancel}>{t('common_cancel')}</button>
      <button type="submit" className="tw-primary personal-dataset-primary" disabled={busy || (source === 'csv' && !csv)}>
        {error && attempt.current?.created ? t('common_retry') : t('tw_dsw_create')}
      </button>
    </div>
  </form>;
}

// ---------------------------------------------------------------------------------------------------- detail

type Tab = 'records' | 'structure' | 'activity' | 'share' | 'pages' | 'report';
const STORED_TABS: Tab[] = ['records', 'structure', 'activity', 'share', 'pages'];

/**
 * The tabs of a dataset. A live dataset has no editable structure and no interactive pages; its owner, on the Mac that can run the
 * provider, publishes reports instead.
 */
function tabsOf(described: Described | undefined, desktopReports: boolean): Tab[] {
  if (described?.mode !== 'live') return STORED_TABS;
  // A cloud dataset's report is captured by the service, so any client can publish it; the others need the Mac that holds the provider.
  const reports = described.provider?.plane === 'cloud' || desktopReports;
  return reports && described.canManage ? ['records', 'structure', 'activity', 'share', 'report'] : ['records', 'structure', 'activity', 'share'];
}

function DatasetDetail({ api, call, uid, teams, locale, dataset, title, source, icon, nodes, describeDataset, onTitle, onDeleted }: {
  api: TeamsApi; call: Call; uid: string; teams: TeamSummary[]; locale: string; dataset: string; title: string; source: string; icon?: ReactNode;
  nodes: ProviderNode[]; describeDataset(dataset: string, fresh?: boolean): Promise<Described>; onTitle(dataset: string, title: string): void; onDeleted(): void;
}): ReactElement {
  const t = useTeamsText(locale), d = dataText(locale);
  const id = useId();
  const [tab, setTab] = useState<Tab>('records');
  const [focusedTab, setFocusedTab] = useState<Tab>();
  const [described, setDescribed] = useState<Described>();
  const [status, setStatus] = useState<Status>('loading');
  const [loadError, setLoadError] = useState('');
  const [deleteError, setDeleteError] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const tabs = useRef<Partial<Record<Tab, HTMLButtonElement | null>>>({});
  const retryButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const life = useRef(0);
  const live = described?.mode === 'live';
  const availableTabs = tabsOf(described, !!api.providers);
  const activeTab = availableTabs.includes(tab) ? tab : 'records';
  const tabStop = focusedTab && availableTabs.includes(focusedTab) ? focusedTab : activeTab;
  const node = live ? nodes.find(entry => entry.id === described?.provider?.id) : undefined;
  const name = described?.schema.title || title;

  const describe = useCallback(async (fresh = false): Promise<void> => {
    const mark = ++life.current;
    setStatus('loading');
    try {
      const result = await describeDataset(dataset, fresh);
      if (life.current !== mark) return;
      const datasetTitle = result.schema.title || dataset;
      restoreFocus.current = retryButton.current === retryButton.current?.ownerDocument.activeElement;
      setDescribed(result); setLoadError(''); setStatus('ready');
      onTitle(dataset, datasetTitle);
    } catch (failure) {
      if (life.current === mark) { setLoadError(codeOf(failure)); setStatus('error'); }
    }
  }, [describeDataset, dataset, onTitle]);

  useEffect(() => { void describe(); return () => { life.current++; }; }, [describe]);
  useEffect(() => {
    if (status !== 'ready' || !restoreFocus.current) return;
    restoreFocus.current = false;
    tabs.current[activeTab]?.focus();
  }, [status, activeTab]);

  async function remove(): Promise<void> {
    setDeleting(true); setDeleteError('');
    try { await call(dataset, 'delete'); onDeleted(); }
    catch (failure) { setDeleteError(codeOf(failure)); setDeleting(false); }
  }

  function keys(event: KeyboardEvent<HTMLButtonElement>, index: number): void {
    const next = rovingIndex(availableTabs.length, index, event.key, { prev: 'ArrowLeft', next: 'ArrowRight', wrap: true });
    if (next === undefined) return;
    event.preventDefault();
    tabs.current[availableTabs[next]!]?.focus();
  }

  return <section className="tw-dsw-detail" aria-labelledby={`${id}-title`}>
    <header className="tw-dsw-detail-head">
      <div className="tw-dsw-detail-identity">
        {icon && <span aria-hidden="true" className="tw-dsw-detail-icon">{icon}</span>}
        <div>
          <h2 id={`${id}-title`}>{name}</h2>
          <p className="tw-dsw-detail-meta tw-hint">
            <span>{node?.name ?? described?.provider?.name ?? source}</span>
            {described && <><span aria-hidden="true">·</span><span>{t('tw_dsw_version_fmt', described.schemaVersion)}</span></>}
          </p>
        </div>
      </div>
      {described?.canManage && status === 'ready' && <button type="button" className="tw-dsw-delete tw-danger-btn"
        onClick={() => { setDeleteError(''); setConfirm(true); }}>{t('tw_dsw_delete')}</button>}
    </header>
    {described && <div role="tablist" aria-labelledby={`${id}-title`} className="tw-dsw-tabs"
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocusedTab(undefined); }}>
      {availableTabs.map((value, index) => <button key={value} ref={element => { tabs.current[value] = element; }} type="button" role="tab" className="tw-dsw-tab"
        id={`${id}-tab-${value}`} aria-selected={activeTab === value} tabIndex={tabStop === value ? 0 : -1}
        onFocus={() => setFocusedTab(value)} onKeyDown={event => keys(event, index)} onClick={() => setTab(value)}>
        {value === 'report' ? d('v_tab_report') : t(TAB_KEYS[value])}
      </button>)}
    </div>}
    {loadError ? <div className="personal-dataset-notice tw-dsw-recovery" data-retrying={status === 'loading' || undefined}>
      {status === 'loading'
        ? <p role="status">{t('tw_dsw_opening')}</p>
        : <p role="alert">{datasetErrorText(loadError, locale, d('dataset_open_failed'))}</p>}
      <button ref={retryButton} type="button" aria-disabled={status === 'loading' || undefined}
        onClick={() => { if (status !== 'loading') void describe(); }}>{t('common_retry')}</button>
    </div> : status === 'loading' && <p className="tw-dsw-status" role="status">{t('tw_dsw_opening')}</p>}
    {described && <div role="tabpanel" aria-labelledby={`${id}-tab-${activeTab}`} className="tw-dsw-panel"
      tabIndex={live && activeTab === 'structure' ? 0 : undefined}>
      {live && activeTab === 'records' && <LiveRecords api={api} locale={locale} dataset={dataset} described={described}
        capabilities={(node?.row ?? node?.cloud)?.capabilities.query} owner={described.canManage} />}
      {live && activeTab === 'structure' && <LiveStructure locale={locale} described={described} node={node} />}
      {live && activeTab === 'report' && <PublishReportTab api={api} uid={uid} teams={teams} locale={locale} dataset={dataset} described={described} node={node} />}
      {!live && activeTab === 'records' && <RecordsTab call={call} locale={locale} dataset={dataset} described={described} onStale={() => void describe(true)} />}
      {!live && activeTab === 'structure' && <StructureTab call={call} uid={uid} locale={locale} dataset={dataset} described={described} onChanged={() => void describe(true)} />}
      {activeTab === 'activity' && <DatasetActivity api={api} dataset={dataset} locale={locale} owner={described.canManage} />}
      {activeTab === 'share' && <ShareTab api={api} uid={uid} teams={teams} locale={locale} dataset={dataset} described={described} />}
      {!live && activeTab === 'pages' && <PagesTab api={api} uid={uid} teams={teams} locale={locale} dataset={dataset} />}
    </div>}
    {confirm && <Confirm title={t('tw_dsw_delete_title_fmt', name)} body={live ? d('v_delete_body') : t('tw_dsw_delete_body')} action={t('tw_dsw_delete')} danger busy={deleting}
      error={deleteError} locale={locale} onConfirm={() => void remove()} onClose={() => setConfirm(false)} />}
  </section>;
}

// --------------------------------------------------------------------------------------------------- records

type RecordPosition = { after?: string; back: (string | undefined)[] };

function RecordsTab({ call, locale, dataset, described, onStale }: {
  call: Call; locale: string; dataset: string; described: Described; onStale(): void;
}): ReactElement {
  const t = useTeamsText(locale);
  const d = dataText(locale);
  const fields = useMemo(() => fieldsOf(described.schema), [described.schema]);
  const editable = described.access === 'edit';
  const [rows, setRows] = useState<Row[]>();
  const [next, setNext] = useState<string | null>(null);
  const [{ after, back }, setPosition] = useState<RecordPosition>({ back: [] });
  const [failedRead, setFailedRead] = useState<RecordPosition>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [form, setForm] = useState<{ row?: Row }>();
  const [archiving, setArchiving] = useState<Row>();
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');
  const life = useRef(0);

  const read = useCallback(async (after?: string, before: (string | undefined)[] = []): Promise<void> => {
    const mark = ++life.current;
    setBusy(true); setError(''); setFailedRead(undefined);
    try {
      const result = await call<RecordPage>(dataset, 'list', { limit: LIST_LIMIT, ...(after ? { after } : {}) });
      if (life.current === mark) {
        setRows(result.records); setNext(result.cursor);
        setPosition({ after, back: before });
      }
    } catch (failure) {
      if (life.current === mark) {
        setError(codeOf(failure));
        setFailedRead({ after, back: before });
      }
    }
    finally { if (life.current === mark) setBusy(false); }
  }, [call, dataset]);

  useEffect(() => { void read(); return () => { life.current++; }; }, [read, described.schemaVersion]);

  async function save(row: Row | undefined, texts: Record<string, string>): Promise<string | undefined> {
    setSaving(true); setFormError('');
    try {
      if (!row) {
        const value: Record<string, unknown> = {};
        for (const field of fields) {
          const parsed = cellValue(field.kind, texts[field.id] ?? '', field.required);
          if (parsed.error) return `${field.label}: ${t(CELL_KEYS[parsed.error])}`;
          if (parsed.value !== undefined) value[field.id] = parsed.value;
        }
        await call(dataset, 'put', { record: randomId('rec'), expectedRevision: 0, schemaVersion: described.schemaVersion, partition: DEFAULT_PARTITION, value },
          randomId('op'));
      } else {
        const { changes, cleared, error: invalid } = changedFields(fields, texts, row.value);
        if (invalid) return `${fields.find(field => field.id === invalid.field)?.label ?? invalid.field}: ${t(CELL_KEYS[invalid.code])}`;
        const common = { record: row.reference.record, expectedRevision: row.reference.revision, schemaVersion: described.schemaVersion, partition: row.partition };
        if (cleared.length) {
          const value = { ...row.value, ...changes };
          for (const id of cleared) delete value[id];
          await call(dataset, 'put', { ...common, value }, randomId('op'));
        } else if (Object.keys(changes).length) await call(dataset, 'patch', { ...common, changes }, randomId('op'));
      }
      setForm(undefined);
      await read(after, back);
      return undefined;
    } catch (failure) {
      const code = codeOf(failure);
      if (code === 'DATA_CONFLICT') onStale();
      setFormError(code);
      return undefined;
    } finally { setSaving(false); }
  }

  async function archive(row: Row): Promise<void> {
    setSaving(true); setFormError('');
    try {
      await call(dataset, 'put', { record: row.reference.record, expectedRevision: row.reference.revision, schemaVersion: described.schemaVersion,
        partition: row.partition, value: row.value, archive: true }, randomId('op'));
      setArchiving(undefined);
      await read(after, back);
    } catch (failure) { setFormError(codeOf(failure)); }
    finally { setSaving(false); }
  }

  async function open(row: Row): Promise<void> {
    setError(''); setFailedRead(undefined);
    try {
      const fresh = await call<Row>(dataset, 'latest', { record: row.reference.record });
      setFormError(''); setForm({ row: fresh });
    } catch (failure) { setError(codeOf(failure)); }
  }

  return <div className="tw-dsw-records">
    <div className="tw-dsw-bar">
      {editable && <button type="button" className="tw-primary" disabled={busy} onClick={() => { setFormError(''); setForm({}); }}>{t('tw_dsw_record_add')}</button>}
      {(rows || !failedRead) && <button type="button" disabled={busy} onClick={() => void read(after, back)}>{t('tw_dataset_refresh')}</button>}
    </div>
    {failedRead ? <div className="personal-dataset-notice tw-dsw-recovery">
      <p role="alert">{datasetErrorText(error, locale, d('records_load_failed'))}</p>
      <button type="button" onClick={() => void read(failedRead.after, failedRead.back)}>{t('common_retry')}</button>
    </div> : error && <p role="alert" className="tw-error">{datasetErrorText(error, locale)}</p>}
    {busy && !rows && <p role="status" className="tw-dsw-status">{t('tw_dsw_loading')}</p>}
    {rows && !rows.length && <p className="tw-hint">{t('tw_dsw_records_empty')}</p>}
    {rows && rows.length > 0 && <div className="tw-data-table-scroll tw-dsw-table" tabIndex={0} role="region" aria-label={t('tw_dsw_tab_records')}>
      <table className="tw-data-table" aria-busy={busy}>
        <caption className="tw-dsw-sr">{t('tw_dsw_tab_records')}</caption>
        <thead><tr><th scope="col">ID</th>{fields.map(field => <th key={field.key} scope="col">{field.label}</th>)}{editable && <th scope="col"><span className="tw-dsw-sr">{t('tw_dsw_actions')}</span></th>}</tr></thead>
        <tbody>{rows.map(row => <tr key={row.reference.record}>
          <th scope="row" title={row.reference.record}><span className="tw-dsw-id">{row.reference.record}</span></th>
          {fields.map(field => <td key={field.key}>{cellText(row.value[field.id]) || '—'}</td>)}
          {editable && <td className="tw-dsw-row-actions">
            <button type="button" className="tw-link" aria-label={t('tw_dsw_record_edit_fmt', row.reference.record)} onClick={() => void open(row)}>{t('tw_dataset_edit_record')}</button>
            <button type="button" className="tw-link" aria-label={t('tw_dsw_record_archive_fmt', row.reference.record)} onClick={() => { setFormError(''); setArchiving(row); }}>{t('tw_dsw_record_archive')}</button>
          </td>}
        </tr>)}</tbody>
      </table>
    </div>}
    {(back.length > 0 || next) && <div className="tw-dsw-bar">
      <button type="button" disabled={busy || !back.length} onClick={() => void read(back.at(-1), back.slice(0, -1))}>{t('tw_dsw_previous')}</button>
      <button type="button" disabled={busy || !next} onClick={() => void read(next!, [...back, after])}>{t('tw_dataset_next')}</button>
    </div>}
    {form && <RecordDialog fields={fields} row={form.row} saving={saving} error={formError} locale={locale} onSave={save} onClose={() => setForm(undefined)} />}
    {archiving && <Confirm title={t('tw_dsw_record_archive')} body={t('tw_dsw_record_archive_body')} action={t('tw_dsw_record_archive')} busy={saving} error={formError}
      locale={locale} onConfirm={() => void archive(archiving)} onClose={() => setArchiving(undefined)} />}
  </div>;
}

function RecordDialog({ fields, row, saving, error, locale, onSave, onClose }: {
  fields: FieldDraft[]; row?: Row; saving: boolean; error: string; locale: string;
  onSave(row: Row | undefined, texts: Record<string, string>): Promise<string | undefined>; onClose(): void;
}): ReactElement {
  const t = useTeamsText(locale);
  const [texts, setTexts] = useState<Record<string, string>>(() => Object.fromEntries(fields.map(field => [field.id, cellText(row?.value[field.id])])));
  const [problem, setProblem] = useState('');
  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    setProblem(await onSave(row, texts) ?? '');
  }
  return <Modal title={row ? t('tw_dataset_edit_record') : t('tw_dsw_record_add')} locked={saving} onClose={onClose}>
    <form className="tw-form" onSubmit={event => void submit(event)} noValidate>
      {fields.map(field => {
        const value = texts[field.id] ?? '';
        const set = (next: string) => setTexts(previous => ({ ...previous, [field.id]: next }));
        const label = <>{field.label}{field.required && <span aria-hidden="true"> *</span>}</>;
        if (field.kind === 'boolean') return <label key={field.key}>{label}
          <select value={value} disabled={saving} onChange={event => set(event.currentTarget.value)}>
            {!field.required && <option value="" />}<option value="true">{t('tw_dsw_yes')}</option><option value="false">{t('tw_dsw_no')}</option>
          </select></label>;
        if (field.kind === 'other') return <label key={field.key}>{label}
          <textarea rows={3} spellCheck={false} value={value} disabled={saving} onChange={event => set(event.currentTarget.value)} /></label>;
        return <label key={field.key}>{label}
          <input value={value} disabled={saving} inputMode={field.kind === 'integer' || field.kind === 'number' ? 'decimal' : undefined}
            placeholder={field.kind === 'datetime' ? '2026-01-31T09:00:00Z' : undefined} onChange={event => set(event.currentTarget.value)} /></label>;
      })}
      {problem && <p role="alert" className="tw-error">{problem}</p>}
      {error && <p role="alert" className="tw-error">{datasetErrorText(error, locale)}</p>}
      <div className="tw-dialog-actions">
        <button type="button" disabled={saving} onClick={onClose}>{t('common_cancel')}</button>
        <button type="submit" className="tw-primary" disabled={saving}>{t('tw_dataset_save_record')}</button>
      </div>
    </form>
  </Modal>;
}

// ------------------------------------------------------------------------------------------------ structure

function attemptKey(uid: string, dataset: string): string { return `lingxi.datasets.migration.${uid}.${dataset}`; }
function readAttempt(uid: string, dataset: string): MigrationAttempt | undefined {
  try {
    const text = window.localStorage.getItem(attemptKey(uid, dataset));
    return text ? JSON.parse(text) as MigrationAttempt : undefined;
  } catch { return undefined; }
}
function storeAttempt(uid: string, dataset: string, attempt: MigrationAttempt | undefined, expectedOperation?: string): void {
  try {
    // Another tab may already have moved on to a different plan.
    if (expectedOperation && readAttempt(uid, dataset)?.operation !== expectedOperation) return;
    if (attempt) window.localStorage.setItem(attemptKey(uid, dataset), JSON.stringify(attempt));
    else window.localStorage.removeItem(attemptKey(uid, dataset));
  } catch { /* The migration still runs in this window. */ }
}

function StructureTab({ call, uid, locale, dataset, described, onChanged }: {
  call: Call; uid: string; locale: string; dataset: string; described: Described; onChanged(): void;
}): ReactElement {
  const t = useTeamsText(locale);
  const [draftTitle, setTitle] = useState<string>();
  const [draftFields, setFields] = useState<FieldDraft[]>();
  const title = draftTitle ?? described.schema.title ?? '';
  const fields = useMemo(() => draftFields ?? fieldsOf(described.schema), [draftFields, described.schema]);
  const [defaults, setDefaults] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<Preview>();
  const [state, setState] = useState<MigrationState>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [problem, setProblem] = useState('');
  const [resume, setResume] = useState(() => readAttempt(uid, dataset));
  const cancelling = useRef(false);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const before = described.schema;
  const next = useMemo((): ObjectShape | undefined => fieldProblem(fields) ? undefined : schemaOf(title, fields), [title, fields]);
  const change = next ? classify(before, next) : 'none';
  const needed = next ? defaultsNeeded(before, next) : [];
  // A new row has no ID until `schemaOf` derives it from the label; look rows up by that same ID.
  const resolved = useMemo(() => withIds(fields), [fields]);
  const dropped = next ? Object.keys(before.properties).filter(id => !(id in next.properties)) : [];
  const edited = <T,>(set: (value: T) => void) => (value: T) => { set(value); setPreview(undefined); setState(undefined); setError(''); setProblem(''); };

  /** Typed defaults for the fields that need one; a message names the first that does not parse. */
  function typedDefaults(): Record<string, unknown> | undefined {
    const result: Record<string, unknown> = {};
    for (const id of needed) {
      const field = resolved.find(item => item.id === id);
      const parsed = cellValue(field?.kind ?? 'other', defaults[id] ?? '', true);
      if (parsed.error || parsed.value === undefined) { setProblem(`${field?.label ?? id}: ${t(CELL_KEYS[parsed.error ?? 'required'])}`); return undefined; }
      result[id] = parsed.value;
    }
    return result;
  }

  async function run(work: () => Promise<void>): Promise<void> {
    setBusy(true); setError(''); setProblem('');
    try { await work(); } catch (failure) { if (live.current) setError(codeOf(failure)); }
    finally { if (live.current) setBusy(false); }
  }

  async function apply(): Promise<void> {
    if (!next) return;
    await run(async () => {
      await call(dataset, 'schema', { expectedVersion: described.schemaVersion, schema: next, defaults: {} }, randomId('op'));
      onChanged();
    });
  }

  async function check(): Promise<void> {
    if (!next) return;
    const values = typedDefaults();
    if (!values) return;
    await run(async () => {
      const mapping = mappingOf(before, next, values);
      const pages: PreviewPage[] = [];
      let after: string | undefined;
      do {
        const page = await call<PreviewPage>(dataset, 'previewMigration', { expectedVersion: described.schemaVersion, schema: next, mapping, ...(after ? { after } : {}) });
        pages.push(page);
        after = page.next ?? undefined;
      } while (after && live.current);
      setPreview(foldPreview(pages));
    });
  }

  /** Begin (or pick up again) a migration, then advance it page by page until it ends. */
  async function advance(attempt: MigrationAttempt, cancel = false): Promise<void> {
    cancelling.current = cancel;
    const saved = readAttempt(uid, dataset);
    if (saved && saved.operation !== attempt.operation) {
      setResume(saved);
      throw new Error('DATA_CONFLICT');
    }
    if (!resume) {
      storeAttempt(uid, dataset, attempt);
      setResume(attempt);
    }
    let migration = attempt.migration ?? saved?.migration;
    let current: MigrationState = { state: 'building' };
    if (!migration) {
      // Protocol 5 looks up an existing build by operation before checking the schema version.
      // After an ambiguous failure, replay only that exact operation until we have its migration ID.
      try {
        const begun = await call<MigrationState & { migration: string }>(dataset, 'beginMigration', {
          expectedVersion: attempt.expectedVersion, schema: attempt.schema, mapping: attempt.mapping, planDigest: attempt.planDigest }, attempt.operation);
        migration = begun.migration;
        current = begun;
      } catch (failure) {
        if (codeOf(failure) === 'DATA_CONFLICT') {
          storeAttempt(uid, dataset, undefined, attempt.operation);
          if (live.current) {
            setResume(readAttempt(uid, dataset)); setState(undefined); setPreview(undefined);
            setFields(undefined); setTitle(undefined); setDefaults({});
            onChanged();
          }
        }
        throw failure;
      }
      if (current.state === 'building') {
        const started = { ...attempt, migration };
        storeAttempt(uid, dataset, started, attempt.operation);
        if (live.current) setResume(started);
      }
    }
    while (current.state === 'building' && live.current) {
      current = await call<MigrationState>(dataset, cancelling.current ? 'cancelMigration' : 'advanceMigration', { migration });
      if (live.current) setState(current);
    }
    if (!['published', 'failed', 'cancelled'].includes(current.state)) return;
    storeAttempt(uid, dataset, undefined, attempt.operation);
    if (live.current) { setResume(readAttempt(uid, dataset)); setState(current); if (current.state === 'published') onChanged(); }
  }

  async function migrate(): Promise<void> {
    if (!next || !preview || preview.invalid.length) return;
    const values = typedDefaults();
    if (!values) return;
    await run(() => advance({ operation: migrationOperation(preview.planDigest, crypto.randomUUID().replace(/-/gu, '').slice(0, 12)),
      expectedVersion: described.schemaVersion, schema: next, mapping: mappingOf(before, next, values), planDigest: preview.planDigest }));
  }

  const result = state?.state;
  return <div className="tw-dsw-structure">
    {resume && <div className="personal-dataset-notice" role="status">
      <p>{t('tw_dsw_migration_resume')}</p>
      <button type="button" disabled={busy} onClick={() => void run(() => advance(resume))}>{t('tw_dsw_migration_continue')}</button>
      <button type="button" disabled={busy} onClick={() => void run(() => advance(resume, true))}>{t('common_cancel')}</button>
    </div>}
    <form className="tw-form" onSubmit={event => { event.preventDefault(); }} noValidate>
      <label>{t('tw_dsw_name')}<input value={title} maxLength={80} disabled={busy || !!resume} onChange={event => edited(setTitle)(event.currentTarget.value)} /></label>
      <FieldEditor fields={fields} disabled={busy || !!resume} t={t} onChange={edited(setFields)} />
      {fieldProblem(fields) && <p className="tw-hint">{fieldProblemText(fieldProblem(fields), t)}</p>}
      {change === 'migration' && dropped.length > 0 && <p className="tw-hint">{t('tw_dsw_structure_drop_fmt', dropped.map(id => labelOf(id, before.properties[id])).join(', '))}</p>}
      {change === 'migration' && needed.length > 0 && <fieldset disabled={busy || !!resume}>
        <legend>{t('tw_dsw_structure_defaults')}</legend>
        {needed.map(id => {
          const field = resolved.find(item => item.id === id);
          return <label key={id}>{field?.label ?? id}
            <input value={defaults[id] ?? ''} onChange={event => edited(setDefaults)({ ...defaults, [id]: event.currentTarget.value })} /></label>;
        })}
      </fieldset>}
      {change === 'migration' && !preview && <p className="tw-hint">{t('tw_dsw_structure_breaking')}</p>}
      {preview && <p role="status">{preview.invalid.length ? t('tw_dsw_preview_invalid_fmt', preview.invalid.length, preview.invalid.slice(0, 8).join(', '))
        : t('tw_dsw_preview_ok_fmt', preview.valid)}</p>}
      {result === 'building' && <p role="status">{t('tw_dsw_migration_running_fmt', state?.records ?? 0)}</p>}
      {result === 'published' && <p role="status">{t('tw_dsw_migration_done_fmt', state?.records ?? 0)}</p>}
      {result === 'failed' && <p role="alert" className="tw-error">{t('tw_dsw_migration_failed_fmt', (state?.invalidRecords ?? []).slice(0, 8).join(', '))}</p>}
      {result === 'cancelled' && <p role="status">{t('tw_dsw_migration_cancelled')}</p>}
      {problem && <p role="alert" className="tw-error">{problem}</p>}
      {error && <p role="alert" className="tw-error">{datasetErrorText(error, locale)}</p>}
      <div className="tw-dialog-actions">
        {busy && result === 'building' && <button type="button" onClick={() => { cancelling.current = true; }}>{t('common_cancel')}</button>}
        {change === 'compatible' && <button type="button" className="tw-primary" disabled={busy || !!resume} onClick={() => void apply()}>{t('tw_dsw_structure_apply')}</button>}
        {change === 'migration' && !preview && <button type="button" className="tw-primary" disabled={busy || !!resume} onClick={() => void check()}>{t('tw_dsw_structure_check')}</button>}
        {change === 'migration' && preview && <button type="button" className="tw-primary" disabled={busy || !!resume || preview.invalid.length > 0} onClick={() => void migrate()}>{t('tw_dsw_structure_migrate')}</button>}
      </div>
    </form>
  </div>;
}

// ----------------------------------------------------------------------------------- share and pages

function ShareTab({ api, uid, teams, locale, dataset, described }: {
  api: TeamsApi; uid: string; teams: TeamSummary[]; locale: string; dataset: string; described: Described;
}): ReactElement {
  const t = useTeamsText(locale);
  const [target, setTarget] = useState<Target>();
  const [done, setDone] = useState(false);
  const resource = useMemo(() => ({ reference: { kind: 'dataset' as const, dataset }, via: null, access: described.access, canShare: described.canShare }), [dataset, described]);
  return <div className="tw-dsw-share">
    <p className="tw-hint">{t('tw_dsw_share_hint')}</p>
    {!teams.length && <p>{t('tw_dsw_no_teams')}</p>}
    {teams.length > 0 && <DestinationPicker allowBot api={api} uid={uid} teams={teams} locale={locale} onChange={next => { setTarget(next); setDone(false); }} />}
    {!described.canShare && <p className="tw-hint">{t('tw_dsw_share_denied')}</p>}
    {described.canShare && target && !done && <DatasetShareForm key={target.key} api={api} resource={resource}
      destination={target.destination} generation={target.generation} channel={target.channel} sharedBot={target.sharedBot} locale={locale}
      participantName={id => id === uid ? t('teams_you') : target.names.get(id) ?? id} onPublished={() => setDone(true)} />}
    {done && <p role="status">{t('tw_dsw_share_done')}</p>}
  </div>;
}

function PagesTab({ api, uid, teams, locale, dataset }: {
  api: TeamsApi; uid: string; teams: TeamSummary[]; locale: string; dataset: string;
}): ReactElement {
  const t = useTeamsText(locale);
  const [target, setTarget] = useState<Target>();
  const [via, setVia] = useState<string | null>();
  const [error, setError] = useState('');

  useEffect(() => {
    setVia(undefined); setError('');
    if (!target || !api.datasets) return;
    let current = true;
    void (async () => {
      let after: string | undefined;
      for (let round = 0; round < 10; round++) {
        const found = await api.datasets!<{ resources: { reference: { kind: string; dataset: string }; via?: string | null }[]; cursor: string | null }>(
          datasetRequest('', 'discover', { scope: { kind: 'conversation', destination: target.destination }, ...(after ? { after } : {}) }));
        const entry = found.resources.find(item => item.reference.kind === 'dataset' && item.reference.dataset === dataset && item.via);
        if (entry?.via) { if (current) setVia(entry.via); return; }
        if (!found.cursor) break;
        after = found.cursor;
      }
      if (current) setVia(null);
    })().catch(failure => { if (current) setError(codeOf(failure)); });
    return () => { current = false; };
  }, [api, target, dataset]);

  return <div className="tw-dsw-pages">
    <p className="tw-hint">{t('tw_dsw_pages_hint')}</p>
    {!teams.length && <p>{t('tw_dsw_no_teams')}</p>}
    {teams.length > 0 && <DestinationPicker api={api} uid={uid} teams={teams} locale={locale} onChange={setTarget} />}
    {error && <p role="alert" className="tw-error">{datasetErrorText(error, locale)}</p>}
    {target && via === null && <p>{t('tw_dsw_pages_share_first')}</p>}
    {target && via && <DatasetPagePublisher api={api} destination={target.destination} generation={target.generation} dataset={dataset} via={via} locale={locale} />}
  </div>;
}
