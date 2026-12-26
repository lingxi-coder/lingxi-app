import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type ChangeEvent, type FormEvent, type ReactElement } from 'react';
import { Confirm, Modal } from './DatasetDialog.js';
import {
  CLOUD_FORMS, cloudConnectionOf, cloudForm, cloudSecretOf, connectionFields, connectionValues, isCloudKind, sameConnection, secretFields,
  type CloudProvidersApi,
} from './cloud-providers.js';
import { codeOf, cellText, randomId } from './dataset-workspace-model.js';
import {
  CA_MAX_CHARACTERS, PROVIDER_KIND_NAMES, type ProviderConnectionInput, type CatalogTable, type CloudProviderRow, type DataProvidersApi, type ProviderCheck, type ProviderForm, type ProviderFormField,
  type ProviderForms, type ProviderKind, type ProviderPlane, type ProviderRow, type QueryCapabilities, type QueryPage, type QueryScalar,
} from './data-providers.js';
import { dataText, type DataKey, type DataText } from './data-text.js';
import { useTeamsText } from './i18n.js';
import {
  caProblem, canPage, columnKind, connectionOf, filterOps, filterValue, formDefaults, gridQuery, isSupported, registerSelection, liveFailure, missingFields,
  providerFailure, registerDraftOf, registerInput, registerProblem, supabaseDirectHost, supportedColumns, withColumns, withoutSecrets,
  type ColumnKind, type FilterOp, type FormValues, type GridFilter, type GridSort, type ProviderNode, type RegisterDraft,
} from './provider-model.js';

const STATE_KEYS = {
  online: 'state_online', offline: 'state_offline', disabled: 'state_disabled', elsewhere: 'state_elsewhere', unregistered: 'state_unregistered',
} as const satisfies Record<ProviderNode['state'], DataKey>;
const FAILURE_KEYS = {
  inUse: 'e_in_use', host: 'e_host', unreachable: 'e_unreachable', ipv6: 'e_ipv6', keychain: 'e_keychain', invalid: 'e_invalid', conflict: 'e_conflict', gone: 'e_gone', busy: 'e_busy', disabled: 'e_disabled',
  address: 'e_address', credential: 'e_credential', plane: 'e_plane', other: 'e_other',
} as const satisfies Record<ReturnType<typeof providerFailure>, DataKey>;
const LIVE_KEYS = {
  offline: 'l_offline', host: 'l_host', unreachable: 'l_unreachable', access: 'l_access', query: 'l_query', gone: 'l_gone', busy: 'l_busy', disabled: 'l_disabled', credential: 'l_credential',
  address: 'l_address', other: 'l_other',
} as const satisfies Record<ReturnType<typeof liveFailure>, DataKey>;
const TABLE_KIND_KEYS = {
  table: 't_kind_table', view: 't_kind_view', collection: 't_kind_collection', prefix: 't_kind_prefix', file: 't_kind_file', sheet: 't_kind_sheet',
} as const satisfies Record<CatalogTable['kind'], DataKey>;
const FIELD_KEYS: Record<string, DataKey> = {
  host: 'f_host', port: 'f_port', database: 'f_database', user: 'f_user', password: 'f_password', tls: 'f_tls', uri: 'f_uri', url: 'f_url',
  prefix: 'f_prefix', value: 'f_value', endpoint: 'f_endpoint', region: 'f_region', bucket: 'f_bucket', style: 'f_style', accessKeyId: 'f_access_key',
  secretAccessKey: 'f_secret_key', ca: 'f_ca',
};
const OPTION_KEYS: Record<string, DataKey> = { verify: 'o_verify', local: 'o_local', json: 'o_json', hash: 'o_hash', virtual: 'o_virtual', path: 'o_path' };

export function providerStateText(state: ProviderNode['state'], d: DataText): string { return d(STATE_KEYS[state]); }

/** What a provider's state reads as. A cloud provider is always available while it is on. */
export function nodeStateText(node: Pick<ProviderNode, 'plane' | 'state'>, d: DataText): string {
  return node.plane === 'cloud' && node.state === 'online' ? d('state_always') : providerStateText(node.state, d);
}

/** What the provider a live dataset reads through reads as to a reader, who only sees whether it answers: a cloud provider answers while it is on. */
export function liveProviderStateText(provider: { plane: ProviderPlane; online: boolean }, d: DataText): string {
  return nodeStateText({ plane: provider.plane, state: provider.online ? 'online' : 'offline' }, d);
}

/** The line under a provider's name: its kind, `Cloud` for a provider the service runs, and its state (`PostgreSQL · Cloud · Off`). */
export function providerLine(node: Pick<ProviderNode, 'kind' | 'plane' | 'state'>, d: DataText): string {
  return [node.kind ? PROVIDER_KIND_NAMES[node.kind] : undefined, node.plane === 'cloud' ? d('badge_cloud') : undefined,
    node.plane === 'cloud' && node.state === 'online' ? undefined : providerStateText(node.state, d)].filter(Boolean).join(' · ');
}
export function providerErrorText(code: string, d: DataText): string { return d(FAILURE_KEYS[providerFailure(code)]); }
export function liveErrorText(code: string, d: DataText): string { return d(LIVE_KEYS[liveFailure(code)]); }

/** The kind and state of a provider as one line: `PostgreSQL · Online`, or `PostgreSQL · Cloud` for a provider the service runs. */
export function ProviderBadge({ node, locale }: { node: ProviderNode; locale: string }): ReactElement {
  const d = dataText(locale);
  return <span className="tw-dp-badge" data-state={node.state} data-plane={node.plane}>{providerLine(node, d)}</span>;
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

function GridFilterForm({ locale, columns, kinds, capabilities, busy, applied, onApply }: {
  locale: string; columns: readonly GridColumn[]; kinds: Readonly<Record<string, ColumnKind>>; capabilities?: QueryCapabilities;
  busy: boolean; applied: boolean; onApply(filter?: GridFilter): void;
}): ReactElement {
  const t = useTeamsText(locale), d = dataText(locale);
  const [draft, setDraft] = useState<GridFilter>({ field: columns[0]?.name ?? '', op: 'eq', text: '' });
  const ops = filterOps(capabilities, kinds[draft.field] ?? 'other');
  return <form className="tw-dp-filter" onSubmit={event => { event.preventDefault(); onApply(draft); }} noValidate aria-label={d('g_filter')}>
    <select aria-label={d('g_column')} value={draft.field} disabled={busy}
      onChange={event => setDraft({ field: event.currentTarget.value, op: 'eq', text: '' })}>
      {columns.map(column => <option key={column.name} value={column.name}>{column.label}</option>)}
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
    {applied && <button type="button" disabled={busy} onClick={() => { setDraft({ ...draft, text: '' }); onApply(); }}>{d('g_clear')}</button>}
  </form>;
}

const GridBody = memo(function GridBody({ rows, columns }: { rows: QueryPage['rows']; columns: readonly GridColumn[] }): ReactElement {
  return <tbody>{rows.map((row, index) => <tr key={index}>{columns.map(column => <td key={column.name}>{cellText(row[column.name]) || '—'}</td>)}</tr>)}</tbody>;
});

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
    } catch (failure) {
      if (life.current !== mark) return;
      const code = codeOf(failure);
      if (['DATA_ACCESS_REQUIRED', 'LIVE_GRANT_CHANGED', 'STALE_MEMBERSHIP', 'STALE_CHANNEL_MEMBERSHIP',
        'INVALID_SESSION', 'SIGN_IN_REQUIRED', 'DATA_NOT_FOUND'].includes(code)) {
        at.current = undefined;
        setBack([]);
        setPage(undefined);
      }
      setError(code);
    }
    finally { if (life.current === mark) setBusy(false); }
  }, [run, columns, kinds, keys]);

  useEffect(() => { setPage(undefined); void read(undefined, [], {}); return () => { life.current++; }; }, [read]);

  function apply(draft?: GridFilter): void {
    if (draft && filterValue(kinds[draft.field] ?? 'other', draft.text) === undefined) { setProblem(d('g_bad_value')); return; }
    setProblem(''); setFilter(draft);
    void read(undefined, [], { filter: draft, sort });
  }
  function resort(next: GridSort | undefined): void {
    setSort(next);
    void read(undefined, [], { filter, sort: next });
  }

  const next = page?.truncated ? page.after : undefined;
  return <div className="tw-dp-grid">
    {filterable && (filtering.length > 0 || sorting.length > 0) && <div className="tw-dsw-bar tw-dp-controls">
      {filtering.length > 0 && <GridFilterForm locale={locale} columns={filtering} kinds={kinds} capabilities={capabilities}
        busy={busy} applied={!!filter} onApply={apply} />}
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
        <GridBody rows={page.rows} columns={columns} />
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
  if (form.kind === 'objects' && name === 'prefix') return d('f_folder_prefix');
  return FIELD_KEYS[name] ? d(FIELD_KEYS[name]!) : name;
}

/** The Desktop's dialog for a certificate file, as the form's `onChooseCertificate`; the Web has none and reads the file in the page. */
function certificateDialog(providers: DataProvidersApi | undefined): (() => Promise<string | null>) | undefined {
  return providers && (async () => (await providers.pickCertificate())?.pem ?? null);
}

/**
 * The connection of a change to a provider on this Mac, told what to do with its saved CA certificate: the box as it was is `undefined`
 * (the main process keeps the saved one), text is a new one, and an emptied box is `null`, which removes it.
 */
function keepingCertificate(connection: ProviderConnectionInput, saved: string | undefined): ProviderConnectionInput {
  if (!['postgres', 'mysql', 'mongodb', 'redis'].includes(connection.kind)) return connection;
  const { ca, ...rest } = connection as ProviderConnectionInput & { ca?: string };
  const next = ca === saved ? rest : ca === undefined ? { ...rest, ca: null } : { ...rest, ca };
  return next as ProviderConnectionInput;
}

/** The refusal of a CA certificate the person entered, as text; `undefined` when there is none or it can be sent. */
function certificateProblem(values: FormValues, d: DataText): string | undefined {
  const problem = caProblem(typeof values.ca === 'string' ? values.ca : '');
  return problem && d(problem === 'size' ? 'ca_too_large' : 'ca_invalid');
}

/** The hints under a field: examples of what to enter, and what becomes of a credential on each plane. */
function fieldHints(form: ProviderForm, field: ProviderFormField, plane: ProviderPlane, d: DataText, value?: FormValues[string]): string[] {
  const hints: string[] = [];
  if (field.name === 'host' && typeof value === 'string' && supabaseDirectHost(value)) hints.push(d('h_supabase_direct'));
  if (form.kind === 'objects' && field.name === 'endpoint') hints.push(d('h_endpoint'));
  if (form.kind === 'objects' && field.name === 'region') hints.push(d('h_region'));
  if (field.name === 'ca') hints.push(d('h_ca'));
  if (plane === 'cloud' && form.kind === 'mongodb' && field.name === 'uri') hints.push(d('h_cloud_mongo'));
  if (plane === 'cloud' && form.kind === 'redis' && field.name === 'url') hints.push(d('h_cloud_redis'));
  if (plane === 'desktop' && field.name === 'password') hints.push(d('secret_blank_hint'));
  if (plane === 'cloud' && field.secret) hints.push(d('secret_once'));
  return hints;
}

/**
 * The CA certificate of a provider, as PEM text: pasted, or read from a file the person chooses. On the Desktop the system dialog and the
 * main process read the file (`choose`); on the Web the browser's file input does. Nothing here is a credential, so the text stays in the form.
 */
function CertificateField({ label, hint, value, busy, d, choose, onChange }: {
  label: string; hint: string[]; value: string; busy: boolean; d: DataText; choose?(): Promise<string | null>; onChange(value: string): void;
}): ReactElement {
  const file = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);
  /** What went wrong with a file, as opposed to the text in the box. */
  const [failure, setFailure] = useState<'size' | 'unreadable'>();
  useEffect(() => () => { mounted.current = false; }, []);
  const set = (next: string): void => { setFailure(undefined); onChange(next); };
  async function fromDialog(): Promise<void> {
    try { const pem = await choose?.(); if (mounted.current && pem !== undefined && pem !== null) set(pem); }
    catch { if (mounted.current) setFailure('unreadable'); }
  }
  async function fromFile(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const picked = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!picked) return;
    if (picked.size > CA_MAX_CHARACTERS) { setFailure('size'); return; }
    try { const text = await picked.text(); if (mounted.current) set(text); } catch { if (mounted.current) setFailure('unreadable'); }
  }
  const problem = failure ?? caProblem(value);
  return <div className="tw-dp-ca">
    <label>{label}
      <textarea className="tw-dp-ca-text" rows={4} spellCheck={false} autoComplete="off" placeholder="-----BEGIN CERTIFICATE-----" value={value} disabled={busy}
        onChange={event => set(event.currentTarget.value)} />
      {hint.map(text => <span key={text} className="tw-hint">{text}</span>)}
    </label>
    <div className="tw-dp-ca-actions">
      <button type="button" disabled={busy} onClick={choose ? () => void fromDialog() : () => file.current?.click()}>{d('ca_choose')}</button>
      {!choose && <input ref={file} type="file" accept=".crt,.pem,.cer" hidden tabIndex={-1} aria-hidden="true" onChange={event => void fromFile(event)} />}
      {value.trim() !== '' && !problem && <span className="tw-hint">{d('ca_added')}</span>}
      {value !== '' && <button type="button" disabled={busy} onClick={() => set('')}>{d('ca_remove')}</button>}
    </div>
    {problem && <p role="alert" className="tw-error">{d(problem === 'unreadable' ? 'ca_unreadable' : problem === 'size' ? 'ca_too_large' : 'ca_invalid')}</p>}
  </div>;
}

/** The inputs of a form's fields. A credential is a password input that is never pre-filled. */
function ProviderFields({ form, fields, values, plane, busy, d, onChange, onPick, onChooseCertificate }: {
  form: ProviderForm; fields: readonly ProviderFormField[]; values: FormValues; plane: ProviderPlane; busy: boolean; d: DataText;
  onChange(name: string, value: string): void; onPick?(name: string, type: 'file' | 'folder'): void;
  /** The Desktop's system dialog for a certificate file; without it, a file input of the page reads one. */
  onChooseCertificate?(): Promise<string | null>;
}): ReactElement {
  const id = useId();
  return <>{fields.map(field => {
    const label = fieldLabel(form, field.name, d);
    const value = values[field.name];
    const fieldId = `${id}-${field.name}`;
    if (field.type === 'certificate') return <CertificateField key={field.name} label={label} hint={fieldHints(form, field, plane, d)} value={typeof value === 'string' ? value : ''}
      busy={busy} d={d} {...(onChooseCertificate ? { choose: onChooseCertificate } : {})} onChange={text => onChange(field.name, text)} />;
    if (field.type === 'file' || field.type === 'folder') {
      const picked = typeof value === 'object' ? value : undefined;
      return <div key={field.name} className="tw-dp-pick">
        <span id={fieldId}>{label}{field.required && <span aria-hidden="true"> *</span>}</span>
        <button type="button" disabled={busy} aria-describedby={fieldId} onClick={() => onPick?.(field.name, field.type as 'file' | 'folder')}>
          {picked ? d('pick_change') : d(field.type === 'file' ? 'pick_file' : 'pick_folder')}
        </button>
        <span className="tw-hint tw-dp-path" title={picked?.path}>{picked?.path ?? d('pick_none')}</span>
      </div>;
    }
    if (field.type === 'select') return <label key={field.name}>{label}
      <select value={typeof value === 'string' ? value : ''} disabled={busy} onChange={event => onChange(field.name, event.currentTarget.value)}>
        {(field.options ?? []).map(option => <option key={option} value={option}>{OPTION_KEYS[option] ? d(OPTION_KEYS[option]!) : option}</option>)}
      </select></label>;
    return <label key={field.name} data-field={field.name}><span>{label}{field.required && <span aria-hidden="true"> *</span>}</span>
      <input aria-required={field.required} type={field.type === 'password' ? 'password' : field.type === 'number' ? 'number' : 'text'} autoComplete="off" spellCheck={false}
        value={typeof value === 'string' ? value : ''} disabled={busy} onChange={event => onChange(field.name, event.currentTarget.value)} />
      {fieldHints(form, field, plane, d, value).map(hint => <span key={hint} className="tw-hint">{hint}</span>)}
    </label>;
  })}</>;
}

/**
 * Add a provider, or (with `row`) rename, turn on or off, or replace the connection of one on this computer. A person adding one first
 * chooses where its credential lives: on this Mac (Desktop only; the form comes from `providers.forms()`), or sealed in the Data service
 * (`cloud`; the form is `CLOUD_FORMS`). A credential is sent once and its fields are cleared as soon as the request succeeded.
 */
export function ProviderDialog({ providers, cloud, locale, row, onClose, onSaved }: {
  providers?: DataProvidersApi; cloud?: CloudProvidersApi; locale: string; row?: ProviderRow; onClose(): void; onSaved(provider: string): void;
}): ReactElement {
  const t = useTeamsText(locale), d = dataText(locale);
  const id = useId();
  const [catalog, setCatalog] = useState<ProviderForms>();
  const [chosen, setChosen] = useState<ProviderPlane>();
  const [kind, setKind] = useState<ProviderKind>(row?.kind ?? 'postgres');
  const [name, setName] = useState(row?.name ?? '');
  const [enabled, setEnabled] = useState(row?.enabled ?? true);
  const [change, setChange] = useState(!row);
  const [values, setValues] = useState<FormValues>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [problem, setProblem] = useState('');
  const mounted = useRef(true);
  /** What one add sends is the same registration until a field changes, so a retry after a lost answer does not add twice. */
  const attempt = useRef<{ provider: string; operation: string }>();
  useEffect(() => () => { mounted.current = false; }, []);

  useEffect(() => {
    if (!providers) return;
    let current = true;
    void providers.forms().then(next => { if (current) { setCatalog(next); } }, failure => { if (current) setError(codeOf(failure)); });
    return () => { current = false; };
  }, [providers]);

  // A Mac that cannot run the host (or the Web) can only add providers the service runs.
  const desktopUsable = !!providers && catalog?.available !== false;
  const plane: ProviderPlane = row || !cloud ? 'desktop' : chosen ?? (desktopUsable ? 'desktop' : 'cloud');
  const forms = plane === 'cloud' ? CLOUD_FORMS : catalog?.forms;
  const form = forms?.find(entry => entry.kind === kind);
  // The saved CA certificate of a provider on this Mac comes back into the form (it is not a credential); the rest starts empty.
  useEffect(() => { attempt.current = undefined; if (form) setValues({ ...formDefaults(form), ...(row?.ca ? { ca: row.ca } : {}) }); }, [form, row]);

  const choosePlane = (next: ProviderPlane): void => {
    setChosen(next); setProblem(''); setError('');
    if (next === 'cloud' && !isCloudKind(kind)) setKind('postgres');
  };
  const set = (field: string, value: string): void => { attempt.current = undefined; setValues(previous => ({ ...previous, [field]: value })); };

  async function pick(field: string, type: 'file' | 'folder'): Promise<void> {
    if (!providers) return;
    setError('');
    try {
      const chosenPath = await providers.pick(type === 'file' ? 'sqlite' : 'files');
      if (chosenPath && mounted.current) setValues(previous => ({ ...previous, [field]: chosenPath }));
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
      const certificate = certificateProblem(values, d);
      if (certificate) { setProblem(certificate); return; }
    }
    setBusy(true); setError(''); setProblem('');
    try {
      let saved: string;
      if (row) {
        if (!providers) return;
        saved = (await providers.update({ provider: row.provider, expectedVersion: row.version,
          ...(label === row.name ? {} : { name: label }), ...(enabled === row.enabled ? {} : { enabled }),
          ...(change ? { connection: keepingCertificate(connectionOf(row.kind, values), row.ca) } : {}) })).provider;
      } else if (plane === 'cloud' && cloud && isCloudKind(kind)) {
        const same = attempt.current ??= { provider: randomId('p'), operation: randomId('op') };
        saved = (await cloud.add({ ...same, name: label, kind, connection: cloudConnectionOf(kind, values), secret: cloudSecretOf(kind, values) })).provider;
        // The credential is in the service now: nothing of it stays in this form.
        if (mounted.current) setValues(previous => withoutSecrets(form, previous));
      } else if (providers) saved = (await providers.add({ name: label, connection: connectionOf(kind, values) })).provider;
      else return;
      onSaved(saved);
    } catch (failure) { if (mounted.current) setError(codeOf(failure)); }
    finally { if (mounted.current) setBusy(false); }
  }

  const available = plane === 'cloud' || catalog?.available !== false;
  return <Modal title={row ? d('form_edit_title') : d('form_add_title')} locked={busy} onClose={onClose}>
    <form className="tw-form tw-dp-form" data-adding={!row || undefined} onSubmit={event => void submit(event)} noValidate>
      <div className="tw-provider-scroll">
        {!available && <p role="alert" className="tw-error">{d('form_unavailable')}</p>}
        {!row && providers && cloud && <fieldset className="tw-dp-plane" disabled={busy}>
          <legend>{d('plane_legend')}</legend>
          <label className="tw-check"><input type="radio" name={`${id}-plane`} checked={plane === 'desktop'} disabled={catalog?.available === false}
            onChange={() => choosePlane('desktop')} /> {d('plane_desktop')}</label>
          <label className="tw-check"><input type="radio" name={`${id}-plane`} checked={plane === 'cloud'} onChange={() => choosePlane('cloud')} /> {d('plane_cloud')}</label>
          <p className="tw-hint">{d(plane === 'cloud' ? 'plane_cloud_note' : 'plane_desktop_note')}</p>
        </fieldset>}
        {!row && !providers && <p className="tw-hint">{d('plane_cloud_note')}</p>}
        <div className="tw-provider-fields">
          {!row && <label>{d('form_kind')}<select value={kind} disabled={busy || !forms} onChange={event => { setKind(event.currentTarget.value as ProviderKind); setProblem(''); }}>
            {(forms ?? []).map(entry => <option key={entry.kind} value={entry.kind}>{entry.name}</option>)}
          </select></label>}
          <label>{d('form_name')}<input value={name} maxLength={80} disabled={busy} autoFocus onChange={event => { attempt.current = undefined; setName(event.currentTarget.value); }} /></label>
          {row && <label className="tw-check"><input type="checkbox" checked={enabled} disabled={busy} onChange={event => setEnabled(event.target.checked)} /> {d('form_enabled')}</label>}
          {row && <label className="tw-check"><input type="checkbox" checked={change} disabled={busy} onChange={event => setChange(event.target.checked)} /> {d('form_change_connection')}</label>}
          {row?.secretSet !== undefined && <p className="tw-hint">{row.secretSet ? d('secret_saved') : d('secret_none')}. {change && d('form_change_hint')}</p>}
          {row?.ca && !change && <p className="tw-hint">{d('p_ca')}: {d('ca_added')}</p>}
          {change && form && <ProviderFields form={form} fields={form.fields} values={values} plane={plane} busy={busy} d={d} onChange={set} onPick={(field, type) => void pick(field, type)}
            {...(providers ? { onChooseCertificate: certificateDialog(providers)! } : {})} />}
        </div>
      </div>
      {problem && <p role="alert" className="tw-error">{problem}</p>}
      {error && <p role="alert" className="tw-error">{providerErrorText(error, d)}</p>}
      <div className="tw-dialog-actions">
        <button type="button" disabled={busy} onClick={onClose}>{t('common_cancel')}</button>
        <button type="submit" className="tw-primary" disabled={busy || !form || !available}>{d('form_save')}</button>
      </div>
    </form>
  </Modal>;
}

/**
 * Replace the credential of a cloud provider, or change its connection (the stored credential stays). The credential is sent once;
 * its fields are cleared as soon as the service has it.
 */
export function CloudEditDialog({ cloud, providers, locale, row, mode, onClose, onSaved }: {
  cloud: CloudProvidersApi; providers?: DataProvidersApi; locale: string; row: CloudProviderRow; mode: 'credential' | 'connection'; onClose(): void; onSaved(): void;
}): ReactElement {
  const t = useTeamsText(locale), d = dataText(locale);
  const full = cloudForm(row.kind);
  const form = useMemo((): ProviderForm => ({ ...full, fields: mode === 'credential' ? secretFields(full) : connectionFields(full) }), [full, mode]);
  const [name, setName] = useState(row.name);
  const [values, setValues] = useState<FormValues>(() => mode === 'credential' ? formDefaults(form) : connectionValues(row));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [problem, setProblem] = useState('');
  const mounted = useRef(true);
  const operation = useRef<string>();
  useEffect(() => () => { mounted.current = false; }, []);

  const edit = (): void => { operation.current = undefined; };
  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const missing = missingFields(form, values);
    if (missing.length) { setProblem(d('form_missing_fmt', missing.map(field => fieldLabel(form, field, d)).join(', '))); return; }
    const label = name.trim();
    if (mode === 'connection' && !label) { setProblem(d('form_missing_fmt', d('form_name'))); return; }
    const certificate = mode === 'connection' ? certificateProblem(values, d) : undefined;
    if (certificate) { setProblem(certificate); return; }
    const connection = mode === 'connection' ? cloudConnectionOf(row.kind, values) : undefined;
    const changed = connection && !sameConnection(connection, row.connection);
    if (mode === 'connection' && !changed && label === row.name) { onClose(); return; }
    setBusy(true); setError(''); setProblem('');
    try {
      const same = operation.current ??= randomId('op');
      await cloud.update({ provider: row.provider, operation: same, expectedVersion: row.version,
        ...(mode === 'credential' ? { secret: cloudSecretOf(row.kind, values) } : { ...(label === row.name ? {} : { name: label }), ...(changed ? { connection } : {}) }) });
      // The credential is in the service now: nothing of it stays in this form.
      if (mounted.current) setValues(previous => withoutSecrets(form, previous));
      onSaved();
    } catch (failure) { if (mounted.current) setError(codeOf(failure)); }
    finally { if (mounted.current) setBusy(false); }
  }

  return <Modal title={d(mode === 'credential' ? 'cf_replace_title_fmt' : 'cf_change_title_fmt', row.name)} locked={busy} onClose={onClose}>
    <form className="tw-form tw-dp-form" onSubmit={event => void submit(event)} noValidate>
      <p className="tw-hint">{d(mode === 'credential' ? 'cf_replace_hint' : 'cf_change_hint')}</p>
      {mode === 'connection' && <label>{d('form_name')}<input value={name} maxLength={80} disabled={busy} onChange={event => { edit(); setName(event.currentTarget.value); }} /></label>}
      <ProviderFields form={form} fields={form.fields} values={values} plane="cloud" busy={busy} d={d}
        onChange={(field, value) => { edit(); setValues(previous => ({ ...previous, [field]: value })); }}
        {...(providers ? { onChooseCertificate: certificateDialog(providers)! } : {})} />
      {problem && <p role="alert" className="tw-error">{problem}</p>}
      {error && <p role="alert" className="tw-error">{providerErrorText(error, d)}</p>}
      <div className="tw-dialog-actions">
        <button type="button" disabled={busy} onClick={onClose}>{t('common_cancel')}</button>
        <button type="submit" className="tw-primary" disabled={busy}>{d('form_save')}</button>
      </div>
    </form>
  </Modal>;
}

// ------------------------------------------------------------------------------------------------ the provider page

/**
 * One provider. A provider on this Mac can be tested, edited and removed here. A cloud provider shows what the service says of it (the
 * hint and that a credential is set, never the credential) and can be tested, have its credential replaced or its connection changed,
 * be turned on or off, and be removed.
 */
export function ProviderPage({ providers, cloud, locale, node, autoTest, onChanged, onRemoved }: {
  providers: DataProvidersApi | undefined; cloud?: CloudProvidersApi; locale: string; node: ProviderNode; autoTest?: boolean; onChanged(): void; onRemoved(): void;
}): ReactElement {
  const d = dataText(locale);
  const id = useId();
  const { row, cloud: hosted } = node;
  const [check, setCheck] = useState<ProviderCheck>();
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [editing, setEditing] = useState(false);
  const [cloudEdit, setCloudEdit] = useState<'credential' | 'connection'>();
  const [toggling, setToggling] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState('');
  const life = useRef(0);

  const test = useCallback(async (): Promise<void> => {
    const run = hosted ? cloud && (() => cloud.check(hosted.provider)) : providers && row && (() => providers.test(row.provider));
    if (!run) return;
    const mark = ++life.current;
    setTesting(true); setError(''); setCheck(undefined); setNotice('');
    try { const result = await run(); if (life.current === mark) setCheck(result); }
    catch (failure) { if (life.current === mark) setError(codeOf(failure)); }
    finally { if (life.current === mark) setTesting(false); }
  }, [providers, cloud, row, hosted]);

  useEffect(() => {
    if (autoTest && node.browsable) void test();
    return () => { life.current++; };
  // A provider page is keyed by the provider; it tests once when it opens after an add.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function remove(): Promise<void> {
    setRemoving(true); setRemoveError('');
    try {
      if (hosted) await cloud?.remove(node.id); else await providers?.remove(node.id);
      onRemoved();
    } catch (failure) { setRemoveError(codeOf(failure)); setRemoving(false); }
  }

  async function toggle(): Promise<void> {
    if (!cloud || !hosted) return;
    setToggling(true); setError(''); setNotice('');
    try {
      await cloud.update({ provider: hosted.provider, operation: randomId('op'), expectedVersion: hosted.version, enabled: !hosted.enabled });
      setCheck(undefined); onChanged();
    } catch (failure) { setError(codeOf(failure)); }
    finally { setToggling(false); }
  }

  const rows: [string, string][] = hosted ? [
    [d('form_kind'), PROVIDER_KIND_NAMES[hosted.kind]],
    [d('p_status'), nodeStateText(node, d)],
    [d('p_hint'), hosted.hint],
    [d('p_credential'), hosted.secretSet ? d('secret_set') : d('secret_unset')],
    ...(typeof hosted.connection.ca === 'string' ? [[d('p_ca'), d('ca_added')] as [string, string]] : []),
  ] : row ? [
    [d('form_kind'), PROVIDER_KIND_NAMES[row.kind]],
    [d('p_status'), providerStateText(node.state, d)],
    [d('p_computer'), row.device],
    ...(row.location ? [[d('p_location'), row.location] as [string, string]] : []),
    ...(row.secretSet !== undefined ? [[d('p_credential'), row.secretSet ? d('secret_saved') : d('secret_none')] as [string, string]] : []),
    ...(row.ca ? [[d('p_ca'), d('ca_added')] as [string, string]] : []),
  ] : [];
  return <section className="tw-dsw-detail tw-dp-provider" aria-labelledby={`${id}-title`}>
    <header className="tw-dsw-detail-head">
      <div>
        <h2 id={`${id}-title`}>{node.name}</h2>
        <p className="tw-hint"><ProviderBadge node={node} locale={locale} /></p>
      </div>
      {cloud && hosted && <div className="tw-dp-actions">
        {node.browsable && <button type="button" disabled={testing} onClick={() => void test()}>{testing ? d('p_testing') : d('p_test')}</button>}
        <button type="button" onClick={() => { setNotice(''); setCloudEdit('credential'); }}>{d('p_replace')}</button>
        <button type="button" onClick={() => { setNotice(''); setCloudEdit('connection'); }}>{d('p_change')}</button>
        <button type="button" disabled={toggling} onClick={() => void toggle()}>{hosted.enabled ? d('p_turn_off') : d('p_turn_on')}</button>
        <button type="button" className="tw-danger-btn" onClick={() => { setRemoveError(''); setConfirm(true); }}>{d('p_remove')}</button>
      </div>}
      {providers && row && <div className="tw-dp-actions">
        {node.browsable && <button type="button" disabled={testing} onClick={() => void test()}>{testing ? d('p_testing') : d('p_test')}</button>}
        {row.mine && <button type="button" onClick={() => setEditing(true)}>{d('p_edit')}</button>}
        <button type="button" className="tw-danger-btn" onClick={() => { setRemoveError(''); setConfirm(true); }}>{d('p_remove')}</button>
      </div>}
    </header>
    {node.state === 'elsewhere' && row && <p>{d('p_elsewhere_fmt', row.device)}</p>}
    {node.state === 'unregistered' && <p role="status">{d('p_unregistered')}</p>}
    {node.state === 'disabled' && <p>{d(hosted ? 'e_disabled' : 'p_disabled')}</p>}
    {hosted?.enabled && <p className="tw-hint">{d('p_cloud_always')}</p>}
    {row?.host && !row.host.connected && node.browsable && <p role="status">{d('p_not_connected')}</p>}
    {rows.length > 0 && <dl className="tw-dp-facts">{rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>}
    {check && <p role="status">{d('p_test_ok_fmt', check.version)} {check.readOnly === true ? d('p_test_readonly') : check.readOnly === false ? d('p_test_writable') : ''}</p>}
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert" className="tw-error">{providerErrorText(error, d)}</p>}
    {editing && providers && row && <ProviderDialog providers={providers} locale={locale} row={row} onClose={() => setEditing(false)}
      onSaved={() => { setEditing(false); setCheck(undefined); onChanged(); }} />}
    {cloudEdit && cloud && hosted && <CloudEditDialog cloud={cloud} {...(providers ? { providers } : {})} locale={locale} row={hosted} mode={cloudEdit} onClose={() => setCloudEdit(undefined)}
      onSaved={() => { setCloudEdit(undefined); setCheck(undefined); setNotice(d(cloudEdit === 'credential' ? 'p_replaced' : 'p_changed')); onChanged(); }} />}
    {confirm && <Confirm title={d('p_remove_title_fmt', node.name)} body={d(hosted ? 'p_remove_body_cloud' : 'p_remove_body')} action={d('p_remove')} danger busy={removing} locale={locale}
      message={removeError ? providerErrorText(removeError, d) : undefined} onConfirm={() => void remove()} onClose={() => setConfirm(false)} />}
  </section>;
}

// ------------------------------------------------------------------------------------------------ a table

/**
 * The columns of a table and the way to make it a live dataset. A table on this Mac also shows a preview of its rows; a table of a cloud
 * provider has none until it is a dataset, because the service runs queries only for a dataset's own readers (`queryLive`).
 */
export function TableBrowser({ providers, cloud, locale, node, namespace, table, onRegistered }: {
  providers?: DataProvidersApi; cloud?: CloudProvidersApi; locale: string; node: ProviderNode; namespace: string; table: string; onRegistered(dataset: string): void;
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
    try {
      const input = { provider: node.id, namespace, table };
      const result = await (node.plane === 'cloud' ? cloud?.describeTable(input) : providers?.describeTable(input));
      if (result && life.current === mark) setDescribed(result.table);
    } catch (failure) { if (life.current === mark) setError(codeOf(failure)); }
  }, [providers, cloud, node.id, node.plane, namespace, table]);
  useEffect(() => { void load(); return () => { life.current++; }; }, [load]);

  const columns = useMemo((): GridColumn[] => described ? supportedColumns(described).map(column => ({ name: column.name, label: column.name, kind: columnKind(column.shape) })) : [], [described]);
  const keys = useMemo(() => described?.key ?? [], [described]);
  const run = useCallback((query: Parameters<DataProvidersApi['query']>[0]['query']) =>
    providers!.query({ target: 'table', provider: node.id, namespace, table, ...(keys.length ? { key: keys } : {}), query }), [providers, node.id, namespace, table, keys]);
  const preview = node.plane === 'desktop' && providers;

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
      {preview
        ? <QueryGrid key={`${node.id}/${namespace}/${table}`} locale={locale} columns={columns} keys={keys} capabilities={node.row?.capabilities.query}
          filterable caption={d('t_preview')} run={run} />
        : <p className="tw-hint">{d('t_cloud_no_preview')}</p>}
    </>}
    {creating && described && <RegisterDialog providers={providers} cloud={cloud} locale={locale} node={node} namespace={namespace} table={described}
      onClose={() => setCreating(false)} onRegistered={dataset => { setCreating(false); onRegistered(dataset); }} />}
  </section>;
}

function RegisterDialog({ providers, cloud, locale, node, namespace, table, onClose, onRegistered }: {
  providers?: DataProvidersApi; cloud?: CloudProvidersApi; locale: string; node: ProviderNode; namespace: string; table: CatalogTable; onClose(): void; onRegistered(dataset: string): void;
}): ReactElement {
  const t = useTeamsText(locale), d = dataText(locale);
  const provider = node.id;
  const [draft, setDraft] = useState<RegisterDraft>(() => registerDraftOf(table));
  /** A cloud dataset is created with an operation ID, so a retry after a lost answer is the same creation until the choices change. */
  const attempt = useRef<{ dataset: string; operation: string }>();
  const change = (next: RegisterDraft): void => { attempt.current = undefined; setDraft(next); };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [problem, setProblem] = useState('');
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  const { shown, selected, keys, partitions } = useMemo(() => registerSelection(table, draft.columns), [table, draft.columns]);
  const toggle = (list: string[], name: string, on: boolean) => on ? [...list, name] : list.filter(item => item !== name);

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const bad = registerProblem(table, draft);
    if (bad) { setProblem(d(bad === 'columns' ? 'r_problem_columns' : bad === 'key' ? 'r_problem_key' : 'r_problem_partition')); return; }
    setBusy(true); setError(''); setProblem('');
    try {
      if (node.plane === 'cloud' && cloud) {
        const same = attempt.current ??= { dataset: randomId('ds'), operation: randomId('op') };
        const { schema } = await cloud.describeTable({ provider, namespace, table: table.name, key: draft.key, columns: draft.columns });
        if (!schema) throw new Error('INVALID_DATA');
        await cloud.createLive({ ...same, schema,
          backing: { provider, namespace, table: table.name, key: draft.key, ...(draft.partition ? { partition: draft.partition } : {}) } });
        onRegistered(same.dataset);
      } else if (providers) onRegistered((await providers.registerDataset(registerInput(provider, namespace, table, draft))).dataset);
    }
    catch (failure) { if (mounted.current) setError(codeOf(failure)); }
    finally { if (mounted.current) setBusy(false); }
  }

  return <Modal title={d('r_title_fmt', table.name)} locked={busy} onClose={onClose}>
    <form className="tw-form tw-dp-register" onSubmit={event => void submit(event)} noValidate>
      <p className="tw-hint">{d('r_note')}</p>
      <fieldset disabled={busy}>
        <legend>{d('r_columns')}</legend>
        {shown.map(column => <label key={column.name} className="tw-check"><input type="checkbox" checked={selected.has(column.name)}
          onChange={event => change(withColumns(table, draft, toggle(draft.columns, column.name, event.target.checked)))} /> {column.name}</label>)}
      </fieldset>
      <fieldset disabled={busy}>
        <legend>{d('r_key')}</legend>
        <p className="tw-hint">{d('r_key_hint')}</p>
        {keys.map(name => <label key={name} className="tw-check"><input type="checkbox" checked={draft.key.includes(name)}
          onChange={event => change({ ...draft, key: toggle(draft.key, name, event.target.checked) })} /> {name}</label>)}
      </fieldset>
      <label>{d('r_partition')}<select value={draft.partition} disabled={busy} onChange={event => change({ ...draft, partition: event.currentTarget.value })}>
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
