import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactElement } from 'react';
import { Confirm, Modal } from './DatasetDialog.js';
import { codeOf, cellText } from './dataset-workspace-model.js';
import {
  PROVIDER_KIND_NAMES, type CatalogTable, type DataProvidersApi, type ProviderCheck, type ProviderForm, type ProviderForms, type ProviderKind,
  type ProviderRow, type QueryCapabilities, type QueryPage, type QueryScalar,
} from './data-providers.js';
import { dataText, type DataKey, type DataText } from './data-text.js';
import { useTeamsText } from './i18n.js';
import {
  canPage, columnKind, connectionOf, filterOps, filterValue, formDefaults, gridQuery, isSupported, keyCandidates, liveFailure, missingFields,
  partitionCandidates, providerFailure, registerDraftOf, registerInput, registerProblem, supportedColumns, withColumns,
  type ColumnKind, type FilterOp, type FormValues, type GridFilter, type GridSort, type ProviderNode, type RegisterDraft,
} from './provider-model.js';

const STATE_KEYS = {
  online: 'state_online', offline: 'state_offline', disabled: 'state_disabled', elsewhere: 'state_elsewhere', unregistered: 'state_unregistered',
} as const satisfies Record<ProviderNode['state'], DataKey>;
const FAILURE_KEYS = {
  inUse: 'e_in_use', host: 'e_host', keychain: 'e_keychain', invalid: 'e_invalid', conflict: 'e_conflict', gone: 'e_gone', other: 'e_other',
} as const satisfies Record<ReturnType<typeof providerFailure>, DataKey>;
const LIVE_KEYS = {
  offline: 'l_offline', host: 'l_host', access: 'l_access', query: 'l_query', gone: 'l_gone', other: 'l_other',
} as const satisfies Record<ReturnType<typeof liveFailure>, DataKey>;
const TABLE_KIND_KEYS = {
  table: 't_kind_table', view: 't_kind_view', collection: 't_kind_collection', prefix: 't_kind_prefix', file: 't_kind_file', sheet: 't_kind_sheet',
} as const satisfies Record<CatalogTable['kind'], DataKey>;
const FIELD_KEYS: Record<string, DataKey> = {
  host: 'f_host', port: 'f_port', database: 'f_database', user: 'f_user', password: 'f_password', tls: 'f_tls', uri: 'f_uri', url: 'f_url',
  prefix: 'f_prefix', value: 'f_value',
};
const OPTION_KEYS: Record<string, DataKey> = { verify: 'o_verify', local: 'o_local', json: 'o_json', hash: 'o_hash' };

export function providerStateText(state: ProviderNode['state'], d: DataText): string { return d(STATE_KEYS[state]); }
export function providerErrorText(code: string, d: DataText): string { return d(FAILURE_KEYS[providerFailure(code)]); }
export function liveErrorText(code: string, d: DataText): string { return d(LIVE_KEYS[liveFailure(code)]); }

/** The kind and state of a provider as one line: `PostgreSQL · Online`. */
export function ProviderBadge({ node, locale }: { node: ProviderNode; locale: string }): ReactElement {
  const d = dataText(locale);
  return <span className="tw-dp-badge" data-state={node.state}>
    {node.kind ? `${PROVIDER_KIND_NAMES[node.kind]} · ` : ''}{providerStateText(node.state, d)}
  </span>;
}

// ------------------------------------------------------------------------------------------------ a failed live read

/** A failed read of a table or live dataset. An offline owner is told so, with a retry; a Mac that holds the data can try again. */
export function LiveError({ code, locale, onRetry }: { code: string; locale: string; onRetry?(): void }): ReactElement {
  const d = dataText(locale), t = useTeamsText(locale);
  const failure = liveFailure(code);
  return <div className="personal-dataset-notice" role="alert" data-failure={failure}>
    <p>{liveErrorText(code, d)}{failure === 'offline' && <> {d('l_offline_hint')}</>}</p>
    {onRetry && failure !== 'access' && failure !== 'gone' && <button type="button" onClick={onRetry}>{t('common_retry')}</button>}
  </div>;
}

// ------------------------------------------------------------------------------------------------ records grid

export interface GridColumn { name: string; label: string; kind: ColumnKind }

/**
 * Rows read by a structured query: a provider's table before it is a dataset, or a live dataset. Filter and sort are offered only
 * where the provider's capabilities allow them, and pages continue by keyset (`after`).
 */
export function QueryGrid({ locale, columns, keys, capabilities, filterable, caption, run }: {
  locale: string; columns: readonly GridColumn[]; keys: readonly string[]; capabilities?: QueryCapabilities; filterable: boolean; caption: string;
  run(query: ReturnType<typeof gridQuery>): Promise<QueryPage>;
}): ReactElement {
  const t = useTeamsText(locale), d = dataText(locale);
  const id = useId();
  const kinds = useMemo(() => Object.fromEntries(columns.map(column => [column.name, column.kind])), [columns]);
  const filtering = useMemo(() => filterable ? columns.filter(column => filterOps(capabilities, column.kind).length) : [], [filterable, columns, capabilities]);
  const sorting = useMemo(() => filterable ? columns.filter(column => column.kind !== 'other') : [], [filterable, columns]);
  const [draft, setDraft] = useState<GridFilter>({ field: filtering[0]?.name ?? '', op: 'eq', text: '' });
  const [filter, setFilter] = useState<GridFilter>();
  const [sort, setSort] = useState<GridSort>();
  const [page, setPage] = useState<QueryPage>();
  const [back, setBack] = useState<(QueryScalar[] | undefined)[]>([]);
  const at = useRef<QueryScalar[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [problem, setProblem] = useState('');
  const life = useRef(0);
  const paged = canPage(capabilities);

  const read = useCallback(async (after: QueryScalar[] | undefined, before: (QueryScalar[] | undefined)[], over: { filter?: GridFilter; sort?: GridSort }): Promise<void> => {
    const mark = ++life.current;
    at.current = after; setBack(before); setBusy(true); setError('');
    try {
      const result = await run(gridQuery({ columns: columns.map(column => column.name), kinds, key: keys, after, ...over }));
      if (life.current === mark) setPage(result);
    } catch (failure) { if (life.current === mark) setError(codeOf(failure)); }
    finally { if (life.current === mark) setBusy(false); }
  }, [run, columns, kinds, keys]);

  useEffect(() => { void read(undefined, [], {}); return () => { life.current++; }; }, [read]);

  const ops = filterOps(capabilities, kinds[draft.field] ?? 'other');
  function apply(event: FormEvent): void {
    event.preventDefault();
    if (filterValue(kinds[draft.field] ?? 'other', draft.text) === undefined) { setProblem(d('g_bad_value')); return; }
    setProblem(''); setFilter(draft);
    void read(undefined, [], { filter: draft, sort });
  }
  function clear(): void {
    setProblem(''); setFilter(undefined); setDraft({ ...draft, text: '' });
    void read(undefined, [], { sort });
  }
  function resort(next: GridSort | undefined): void {
    setSort(next);
    void read(undefined, [], { filter, sort: next });
  }

  const next = page?.truncated ? page.after : undefined;
  return <div className="tw-dp-grid">
    {filterable && (filtering.length > 0 || sorting.length > 0) && <div className="tw-dsw-bar tw-dp-controls">
      {filtering.length > 0 && <form className="tw-dp-filter" onSubmit={apply} noValidate aria-label={d('g_filter')}>
        <select aria-label={d('g_column')} value={draft.field} disabled={busy}
          onChange={event => setDraft({ field: event.currentTarget.value, op: 'eq', text: '' })}>
          {filtering.map(column => <option key={column.name} value={column.name}>{column.label}</option>)}
        </select>
        <select aria-label={d('g_comparison')} value={draft.op} disabled={busy} onChange={event => setDraft({ ...draft, op: event.currentTarget.value as FilterOp })}>
          {ops.map(op => <option key={op} value={op}>{op === 'eq' ? d('g_op_eq') : d('g_op_starts')}</option>)}
        </select>
        {kinds[draft.field] === 'boolean'
          ? <select aria-label={d('g_value')} value={draft.text} disabled={busy} onChange={event => setDraft({ ...draft, text: event.currentTarget.value })}>
            <option value="" /><option value="true">{t('tw_dsw_yes')}</option><option value="false">{t('tw_dsw_no')}</option>
          </select>
          : <input aria-label={d('g_value')} value={draft.text} disabled={busy} onChange={event => setDraft({ ...draft, text: event.currentTarget.value })} />}
        <button type="submit" disabled={busy}>{d('g_apply')}</button>
        {filter && <button type="button" disabled={busy} onClick={clear}>{d('g_clear')}</button>}
      </form>}
      {sorting.length > 0 && <div className="tw-dp-sort" role="group" aria-label={d('g_sort')}>
        <select aria-label={d('g_sort')} value={sort?.field ?? ''} disabled={busy}
          onChange={event => resort(event.currentTarget.value ? { field: event.currentTarget.value, dir: sort?.dir ?? 'asc' } : undefined)}>
          <option value="">{d('g_default_order')}</option>
          {sorting.map(column => <option key={column.name} value={column.name}>{column.label}</option>)}
        </select>
        {sort && <select aria-label={d('g_sort')} value={sort.dir} disabled={busy} onChange={event => resort({ field: sort.field, dir: event.currentTarget.value as 'asc' | 'desc' })}>
          <option value="asc">{d('g_asc')}</option><option value="desc">{d('g_desc')}</option>
        </select>}
      </div>}
    </div>}
    {problem && <p role="alert" className="tw-error">{problem}</p>}
    <div className="tw-dsw-bar"><button type="button" disabled={busy} onClick={() => void read(at.current, back, { filter, sort })}>{t('tw_dataset_refresh')}</button></div>
    {error && <LiveError code={error} locale={locale} onRetry={() => void read(at.current, back, { filter, sort })} />}
    {busy && !page && !error && <p role="status">{t('tw_dsw_loading')}</p>}
    {page && !page.rows.length && !error && <p className="tw-hint">{filter ? d('g_no_rows') : t('tw_dsw_records_empty')}</p>}
    {page && page.rows.length > 0 && <div className="tw-data-table-scroll tw-dsw-table" tabIndex={0} role="region" aria-label={caption}>
      <table className="tw-data-table" aria-busy={busy} aria-describedby={`${id}-pages`}>
        <caption className="tw-dsw-sr">{caption}</caption>
        <thead><tr>{columns.map(column => <th key={column.name} scope="col">{column.label}</th>)}</tr></thead>
        <tbody>{page.rows.map((row, index) => <tr key={index}>{columns.map(column => <td key={column.name}>{cellText(row[column.name]) || '—'}</td>)}</tr>)}</tbody>
      </table>
    </div>}
    {paged && (back.length > 0 || next) && <div className="tw-dsw-bar" id={`${id}-pages`}>
      <button type="button" disabled={busy || !back.length} onClick={() => void read(back.at(-1), back.slice(0, -1), { filter, sort })}>{t('tw_dsw_previous')}</button>
      <button type="button" disabled={busy || !next} onClick={() => void read(next, [...back, at.current], { filter, sort })}>{t('tw_dataset_next')}</button>
    </div>}
  </div>;
}

// ------------------------------------------------------------------------------------------------ the provider form

function fieldLabel(form: ProviderForm, name: string, d: DataText): string {
  if (name === 'location') return d(form.kind === 'files' ? 'f_folder' : 'f_file');
  return FIELD_KEYS[name] ? d(FIELD_KEYS[name]!) : name;
}

/** Add a provider, or (with `row`) rename, turn on or off, or replace the connection of one. The form comes from `providers.forms()`. */
export function ProviderDialog({ providers, locale, row, onClose, onSaved }: {
  providers: DataProvidersApi; locale: string; row?: ProviderRow; onClose(): void; onSaved(row: ProviderRow): void;
}): ReactElement {
  const t = useTeamsText(locale), d = dataText(locale);
  const id = useId();
  const [catalog, setCatalog] = useState<ProviderForms>();
  const [kind, setKind] = useState<ProviderKind>(row?.kind ?? 'postgres');
  const [name, setName] = useState(row?.name ?? '');
  const [enabled, setEnabled] = useState(row?.enabled ?? true);
  const [change, setChange] = useState(!row);
  const [values, setValues] = useState<FormValues>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [problem, setProblem] = useState('');
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  useEffect(() => {
    let current = true;
    void providers.forms().then(next => { if (current) { setCatalog(next); } }, failure => { if (current) setError(codeOf(failure)); });
    return () => { current = false; };
  }, [providers]);

  const form = catalog?.forms.find(entry => entry.kind === kind);
  useEffect(() => { if (form) setValues(formDefaults(form)); }, [form]);

  async function pick(field: string, type: 'file' | 'folder'): Promise<void> {
    setError('');
    try {
      const chosen = await providers.pick(type === 'file' ? 'sqlite' : 'files');
      if (chosen && mounted.current) setValues(previous => ({ ...previous, [field]: chosen }));
    } catch (failure) { if (mounted.current) setError(codeOf(failure)); }
  }

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (busy || !form) return;
    const label = name.trim();
    if (!label) { setProblem(d('form_missing_fmt', d('form_name'))); return; }
    if (change) {
      const missing = missingFields(form, values);
      if (missing.length) { setProblem(d('form_missing_fmt', missing.map(field => fieldLabel(form, field, d)).join(', '))); return; }
    }
    setBusy(true); setError(''); setProblem('');
    try {
      let saved: ProviderRow;
      if (row) {
        saved = await providers.update({ provider: row.provider, expectedVersion: row.version,
          ...(label === row.name ? {} : { name: label }), ...(enabled === row.enabled ? {} : { enabled }),
          ...(change ? { connection: connectionOf(row.kind, values) } : {}) });
      } else saved = await providers.add({ name: label, connection: connectionOf(kind, values) });
      onSaved(saved);
    } catch (failure) { if (mounted.current) setError(codeOf(failure)); }
    finally { if (mounted.current) setBusy(false); }
  }

  const available = catalog?.available !== false;
  return <Modal title={row ? d('form_edit_title') : d('form_add_title')} locked={busy} onClose={onClose}>
    <form className="tw-form tw-dp-form" onSubmit={event => void submit(event)} noValidate>
      {!available && <p role="alert" className="tw-error">{d('form_unavailable')}</p>}
      {!row && <label>{d('form_kind')}<select value={kind} disabled={busy || !catalog} onChange={event => { setKind(event.currentTarget.value as ProviderKind); setProblem(''); }}>
        {(catalog?.forms ?? []).map(entry => <option key={entry.kind} value={entry.kind}>{entry.name}</option>)}
      </select></label>}
      <label>{d('form_name')}<input value={name} maxLength={80} disabled={busy} autoFocus onChange={event => setName(event.currentTarget.value)} /></label>
      {row && <label className="tw-check"><input type="checkbox" checked={enabled} disabled={busy} onChange={event => setEnabled(event.target.checked)} /> {d('form_enabled')}</label>}
      {row && <label className="tw-check"><input type="checkbox" checked={change} disabled={busy} onChange={event => setChange(event.target.checked)} /> {d('form_change_connection')}</label>}
      {row?.secretSet !== undefined && <p className="tw-hint">{row.secretSet ? d('secret_saved') : d('secret_none')}. {change && d('form_change_hint')}</p>}
      {change && form?.fields.map(field => {
        const label = fieldLabel(form, field.name, d);
        const value = values[field.name];
        const fieldId = `${id}-${field.name}`;
        const set = (next: string) => setValues(previous => ({ ...previous, [field.name]: next }));
        if (field.type === 'file' || field.type === 'folder') {
          const picked = typeof value === 'object' ? value : undefined;
          return <div key={field.name} className="tw-dp-pick">
            <span id={fieldId}>{label}{field.required && <span aria-hidden="true"> *</span>}</span>
            <button type="button" disabled={busy} aria-describedby={fieldId} onClick={() => void pick(field.name, field.type as 'file' | 'folder')}>
              {picked ? d('pick_change') : d(field.type === 'file' ? 'pick_file' : 'pick_folder')}
            </button>
            <span className="tw-hint tw-dp-path" title={picked?.path}>{picked?.path ?? d('pick_none')}</span>
          </div>;
        }
        if (field.type === 'select') return <label key={field.name}>{label}
          <select value={typeof value === 'string' ? value : ''} disabled={busy} onChange={event => set(event.currentTarget.value)}>
            {(field.options ?? []).map(option => <option key={option} value={option}>{OPTION_KEYS[option] ? d(OPTION_KEYS[option]!) : option}</option>)}
          </select></label>;
        return <label key={field.name}>{label}{field.required && <span aria-hidden="true"> *</span>}
          <input type={field.type === 'password' ? 'password' : field.type === 'number' ? 'number' : 'text'} autoComplete="off" spellCheck={false}
            value={typeof value === 'string' ? value : ''} disabled={busy} onChange={event => set(event.currentTarget.value)} />
          {field.name === 'password' && <span className="tw-hint">{d('secret_blank_hint')}</span>}
        </label>;
      })}
      {problem && <p role="alert" className="tw-error">{problem}</p>}
      {error && <p role="alert" className="tw-error">{providerErrorText(error, d)}</p>}
      <div className="tw-dialog-actions">
        <button type="button" disabled={busy} onClick={onClose}>{t('common_cancel')}</button>
        <button type="submit" className="tw-primary" disabled={busy || !form || !available}>{d('form_save')}</button>
      </div>
    </form>
  </Modal>;
}

// ------------------------------------------------------------------------------------------------ the provider page

export function ProviderPage({ providers, locale, node, autoTest, onChanged, onRemoved }: {
  providers: DataProvidersApi | undefined; locale: string; node: ProviderNode; autoTest?: boolean; onChanged(): void; onRemoved(): void;
}): ReactElement {
  const d = dataText(locale);
  const id = useId();
  const { row } = node;
  const [check, setCheck] = useState<ProviderCheck>();
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState('');
  const life = useRef(0);

  const test = useCallback(async (): Promise<void> => {
    if (!providers || !row) return;
    const mark = ++life.current;
    setTesting(true); setError(''); setCheck(undefined);
    try { const result = await providers.test(row.provider); if (life.current === mark) setCheck(result); }
    catch (failure) { if (life.current === mark) setError(codeOf(failure)); }
    finally { if (life.current === mark) setTesting(false); }
  }, [providers, row]);

  useEffect(() => {
    if (autoTest && node.browsable) void test();
    return () => { life.current++; };
  // A provider page is keyed by the provider; it tests once when it opens after an add.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function remove(): Promise<void> {
    if (!providers) return;
    setRemoving(true); setRemoveError('');
    try { await providers.remove(node.id); onRemoved(); }
    catch (failure) { setRemoveError(codeOf(failure)); setRemoving(false); }
  }

  const rows: [string, string][] = row ? [
    [d('form_kind'), PROVIDER_KIND_NAMES[row.kind]],
    [d('p_status'), providerStateText(node.state, d)],
    [d('p_computer'), row.device],
    ...(row.location ? [[d('p_location'), row.location] as [string, string]] : []),
    ...(row.secretSet !== undefined ? [[d('p_credential'), row.secretSet ? d('secret_saved') : d('secret_none')] as [string, string]] : []),
  ] : [];
  return <section className="tw-dsw-detail tw-dp-provider" aria-labelledby={`${id}-title`}>
    <header className="tw-dsw-detail-head">
      <div>
        <h2 id={`${id}-title`}>{node.name}</h2>
        <p className="tw-hint"><ProviderBadge node={node} locale={locale} /></p>
      </div>
      {providers && row && <div className="tw-dp-actions">
        {node.browsable && <button type="button" disabled={testing} onClick={() => void test()}>{testing ? d('p_testing') : d('p_test')}</button>}
        {row.mine && <button type="button" onClick={() => setEditing(true)}>{d('p_edit')}</button>}
        <button type="button" className="tw-danger-btn" onClick={() => { setRemoveError(''); setConfirm(true); }}>{d('p_remove')}</button>
      </div>}
    </header>
    {node.state === 'elsewhere' && row && <p>{d('p_elsewhere_fmt', row.device)}</p>}
    {node.state === 'unregistered' && <p role="status">{d('p_unregistered')}</p>}
    {node.state === 'disabled' && <p>{d('p_disabled')}</p>}
    {row?.host && !row.host.connected && node.browsable && <p role="status">{d('p_not_connected')}</p>}
    {rows.length > 0 && <dl className="tw-dp-facts">{rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>}
    {check && <p role="status">{d('p_test_ok_fmt', check.version)} {check.readOnly === true ? d('p_test_readonly') : check.readOnly === false ? d('p_test_writable') : ''}</p>}
    {error && <p role="alert" className="tw-error">{providerErrorText(error, d)}</p>}
    {editing && providers && row && <ProviderDialog providers={providers} locale={locale} row={row} onClose={() => setEditing(false)}
      onSaved={() => { setEditing(false); setCheck(undefined); onChanged(); }} />}
    {confirm && <Confirm title={d('p_remove_title_fmt', node.name)} body={d('p_remove_body')} action={d('p_remove')} danger busy={removing} locale={locale}
      message={removeError ? providerErrorText(removeError, d) : undefined} onConfirm={() => void remove()} onClose={() => setConfirm(false)} />}
  </section>;
}

// ------------------------------------------------------------------------------------------------ a table

/** The columns of a table and a preview of its rows, and the way to make it a live dataset. */
export function TableBrowser({ providers, locale, node, namespace, table, onRegistered }: {
  providers: DataProvidersApi; locale: string; node: ProviderNode; namespace: string; table: string; onRegistered(dataset: string): void;
}): ReactElement {
  const t = useTeamsText(locale), d = dataText(locale);
  const id = useId();
  const [described, setDescribed] = useState<CatalogTable>();
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);
  const life = useRef(0);

  const load = useCallback(async (): Promise<void> => {
    const mark = ++life.current;
    setError(''); setDescribed(undefined);
    try { const result = await providers.describeTable({ provider: node.id, namespace, table }); if (life.current === mark) setDescribed(result.table); }
    catch (failure) { if (life.current === mark) setError(codeOf(failure)); }
  }, [providers, node.id, namespace, table]);
  useEffect(() => { void load(); return () => { life.current++; }; }, [load]);

  const columns = useMemo((): GridColumn[] => described ? supportedColumns(described).map(column => ({ name: column.name, label: column.name, kind: columnKind(column.shape) })) : [], [described]);
  const keys = useMemo(() => described?.key ?? [], [described]);
  const run = useCallback((query: Parameters<typeof providers.query>[0]['query']) =>
    providers.query({ target: 'table', provider: node.id, namespace, table, ...(keys.length ? { key: keys } : {}), query }), [providers, node.id, namespace, table, keys]);

  return <section className="tw-dsw-detail tw-dp-table" aria-labelledby={`${id}-title`}>
    <header className="tw-dsw-detail-head">
      <div>
        <h2 id={`${id}-title`}>{table}</h2>
        <p className="tw-hint">{node.name}{namespace ? ` · ${namespace}` : ''}{described ? ` · ${d(TABLE_KIND_KEYS[described.kind])}` : ''}</p>
      </div>
      <button type="button" className="tw-primary" disabled={!described} onClick={() => setCreating(true)}>{d('t_new_dataset')}</button>
    </header>
    {error && <LiveError code={error} locale={locale} onRetry={() => void load()} />}
    {!described && !error && <p role="status">{t('tw_dsw_loading')}</p>}
    {described && <>
      <h3>{d('t_columns')}</h3>
      <div className="tw-data-table-scroll" tabIndex={0} role="region" aria-label={d('t_columns')}>
        <table className="tw-data-table">
          <caption className="tw-dsw-sr">{d('t_columns')}</caption>
          <thead><tr><th scope="col">{d('t_col_name')}</th><th scope="col">{d('t_col_type')}</th><th scope="col">{d('t_col_null')}</th><th scope="col">{d('t_col_key')}</th></tr></thead>
          <tbody>{described.columns.map(column => <tr key={column.name} data-supported={isSupported(column)}>
            <th scope="row">{column.name}{!isSupported(column) && <span className="tw-hint"> · {d('t_unsupported')}</span>}</th>
            <td>{column.native}</td><td>{column.nullable ? t('tw_dsw_yes') : t('tw_dsw_no')}</td><td>{described.key.includes(column.name) ? '●' : ''}</td>
          </tr>)}</tbody>
        </table>
      </div>
      <h3>{d('t_preview')}</h3>
      <QueryGrid key={`${node.id}/${namespace}/${table}`} locale={locale} columns={columns} keys={keys} capabilities={node.row?.capabilities.query}
        filterable caption={d('t_preview')} run={run} />
    </>}
    {creating && described && <RegisterDialog providers={providers} locale={locale} provider={node.id} namespace={namespace} table={described}
      onClose={() => setCreating(false)} onRegistered={dataset => { setCreating(false); onRegistered(dataset); }} />}
  </section>;
}

function RegisterDialog({ providers, locale, provider, namespace, table, onClose, onRegistered }: {
  providers: DataProvidersApi; locale: string; provider: string; namespace: string; table: CatalogTable; onClose(): void; onRegistered(dataset: string): void;
}): ReactElement {
  const t = useTeamsText(locale), d = dataText(locale);
  const [draft, setDraft] = useState<RegisterDraft>(() => registerDraftOf(table));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [problem, setProblem] = useState('');
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  const shown = supportedColumns(table);
  const keys = keyCandidates(table, draft), partitions = partitionCandidates(table, draft);
  const toggle = (list: string[], name: string, on: boolean) => on ? [...list, name] : list.filter(item => item !== name);

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const bad = registerProblem(table, draft);
    if (bad) { setProblem(d(bad === 'columns' ? 'r_problem_columns' : bad === 'key' ? 'r_problem_key' : 'r_problem_partition')); return; }
    setBusy(true); setError(''); setProblem('');
    try { const result = await providers.registerDataset(registerInput(provider, namespace, table, draft)); onRegistered(result.dataset); }
    catch (failure) { if (mounted.current) setError(codeOf(failure)); }
    finally { if (mounted.current) setBusy(false); }
  }

  return <Modal title={d('r_title_fmt', table.name)} locked={busy} onClose={onClose}>
    <form className="tw-form tw-dp-register" onSubmit={event => void submit(event)} noValidate>
      <p className="tw-hint">{d('r_note')}</p>
      <fieldset disabled={busy}>
        <legend>{d('r_columns')}</legend>
        {shown.map(column => <label key={column.name} className="tw-check"><input type="checkbox" checked={draft.columns.includes(column.name)}
          onChange={event => setDraft(withColumns(table, draft, toggle(draft.columns, column.name, event.target.checked)))} /> {column.name}</label>)}
      </fieldset>
      <fieldset disabled={busy}>
        <legend>{d('r_key')}</legend>
        <p className="tw-hint">{d('r_key_hint')}</p>
        {keys.map(name => <label key={name} className="tw-check"><input type="checkbox" checked={draft.key.includes(name)}
          onChange={event => setDraft({ ...draft, key: toggle(draft.key, name, event.target.checked) })} /> {name}</label>)}
      </fieldset>
      <label>{d('r_partition')}<select value={draft.partition} disabled={busy} onChange={event => setDraft({ ...draft, partition: event.currentTarget.value })}>
        <option value="">{d('r_partition_none')}</option>
        {partitions.map(name => <option key={name} value={name}>{name}</option>)}
      </select><span className="tw-hint">{d('r_partition_hint')}</span></label>
      {problem && <p role="alert" className="tw-error">{problem}</p>}
      {error && <p role="alert" className="tw-error">{providerErrorText(error, d)}</p>}
      <div className="tw-dialog-actions">
        <button type="button" disabled={busy} onClick={onClose}>{t('common_cancel')}</button>
        <button type="submit" className="tw-primary" disabled={busy}>{d('r_create')}</button>
      </div>
    </form>
  </Modal>;
}
