import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { SessionUsageContext, SessionUsageRevision } from '@lingxi/bridge-client';
import { isSessionUsageContext, isSessionUsageRevision } from '@lingxi/bridge-client/protocol';
import type { ProviderAccountsApi } from '../../shared/providerAccounts';
import type { AccountWeekResult, UsageAccountKey } from '../../../../../packages/usage/model';
import { usageCopy } from '../../../../../packages/usage/strings';
import { useI18n } from '../i18n/useI18n';

interface Report {
  schema: 'lingxi.session-usage.v1';
  sessionId: string;
  model: string;
  profile: string | null;
  cwd: string;
  messages: number;
  turns?: number | null;
  backend?: string | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  calls: number;
  apiSeconds: number;
  costUsd: number;
  incompletePricing: boolean;
  context?: SessionUsageContext | null;
  contextRevision?: SessionUsageRevision | null;
  account: (UsageAccountKey & { name: string; authKind: 'oauth' | 'api_key' }) | null;
}

const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
export function parseSessionUsage(output: string): Report | null {
  try {
    const data = JSON.parse(output);
    if (
      data?.schema !== 'lingxi.session-usage.v1' ||
      ![data.sessionId, data.model, data.cwd].every((v) => typeof v === 'string') ||
      (data.profile !== null && typeof data.profile !== 'string') ||
      typeof data.incompletePricing !== 'boolean' ||
      (data.turns != null && !count(data.turns)) ||
      (data.backend != null && typeof data.backend !== 'string') ||
      ![
        data.messages,
        data.input,
        data.output,
        data.cacheRead,
        data.cacheWrite,
        data.reasoning,
        data.calls,
      ].every(count) ||
      ![data.costUsd, data.apiSeconds].every((v) => Number.isFinite(v) && v >= 0)
    )
      return null;
    const { context, contextRevision, account } = data;
    // Older bridges used the runtime's prefixed display ID for inline reports.
    if (contextRevision == null) data.sessionId = data.sessionId.replace(/^sess:/, '');
    if (context != null && !isSessionUsageContext(context)) return null;
    if (contextRevision != null && (
      !isSessionUsageRevision(contextRevision) ||
      contextRevision.sessionId !== data.sessionId || contextRevision.model !== data.model ||
      contextRevision.profile !== data.profile
    )) return null;
    if (
      account !== null &&
      (!['api_key', 'oauth'].includes(account.authKind) ||
        !count(account.generation) ||
        ![account.name, account.id, account.scope].every((v) => typeof v === 'string'))
    )
      return null;
    return data;
  } catch {
    return null;
  }
}

const tabs = ['context', 'usage', 'info'] as const;
type Tab = (typeof tabs)[number];

export interface UsagePanelSource {
  sessionId: string;
  title?: string;
  version?: string;
  accountWeek?: ProviderAccountsApi['accountWeek'];
  loadContext?: (revision: SessionUsageRevision) => Promise<SessionUsageContext | null>;
}
type ContextResult = Promise<SessionUsageContext | null>;

// Each command result captures its own tool, skill and instruction-file counts on first visit.
export function createUsageContextReader(
  report: Pick<Report, 'sessionId' | 'contextRevision'>, sessionId: string | undefined,
  load: UsagePanelSource['loadContext'],
) {
  const revision = report.contextRevision;
  let request: ContextResult | undefined;
  return (tab: Tab): ContextResult | undefined => {
    if (tab !== 'context' || !load || !revision || report.sessionId !== sessionId || revision.sessionId !== sessionId) return;
    if (request) return request;
    request = Promise.resolve().then(() => load(revision))
      .then(value => isSessionUsageContext(value) ? value : null, () => null);
    void request.then(value => { if (value === null) request = undefined; });
    return request;
  };
}

function createFormatters(locale: string) {
  return {
    count: new Intl.NumberFormat(locale).format,
    percent: new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format,
    seconds: new Intl.NumberFormat(locale, { style: 'unit', unit: 'second', maximumFractionDigits: 1 }).format,
    cost: new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', maximumFractionDigits: 4 }).format,
    reset: new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format,
  };
}
type Formatters = ReturnType<typeof createFormatters>;

export function scheduleQuotaExpiry(resetsAt: number, expire: () => void): () => void {
  let timer: ReturnType<typeof setTimeout>;
  function check() {
    const remaining = resetsAt - Date.now();
    if (remaining <= 0) expire();
    else timer = setTimeout(check, Math.min(remaining, 2_147_483_647));
  }
  check();
  return () => clearTimeout(timer);
}
const categoryKeys = [
  'system_prompt',
  'system_tools',
  'mcp_tools',
  'memory_files',
  'skills',
  'messages',
  'autocompact_buffer',
  'free_space',
];

function Rows({ values }: { values: [string, ReactNode][] }) {
  return (
    <dl className="session-usage-rows">
      {values.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Weekly({
  account,
  load,
  format,
}: {
  account: NonNullable<Report['account']>;
  load?: ProviderAccountsApi['accountWeek'];
  format: Formatters;
}) {
  const { locale, tr } = useI18n(),
    copy = usageCopy(locale);
  const [result, setResult] = useState<AccountWeekResult>();
  const [attempt, setAttempt] = useState(0);
  const { id, generation, scope } = account;
  useEffect(() => {
    let current = true;
    setResult(undefined);
    void Promise.resolve().then(() => load?.({ id, generation, scope }) ?? null).then(
      value => {
        if (!current) return;
        if (!value || 'status' in value) return setResult(value);
        if (!Number.isFinite(value.usedPercent) || value.usedPercent < 0 || value.usedPercent > 100 ||
          (value.resetsAt != null && !Number.isFinite(new Date(value.resetsAt).getTime()))) return setResult(null);
        setResult(value.resetsAt != null && value.resetsAt <= Date.now() ? { status: 'expired' } : value);
      },
      () => {
        if (current) setResult(null);
      },
    );
    return () => {
      current = false;
    };
  }, [load, id, generation, scope, attempt]);
  const quota = result && !('status' in result) ? result : null;
  const status = result && 'status' in result ? result.status : null;
  useEffect(() => {
    if (quota?.resetsAt == null) return;
    return scheduleQuotaExpiry(quota.resetsAt, () =>
      setResult(current => current === quota ? { status: 'expired' } : current));
  }, [quota]);
  return (
    <section className="session-usage-week">
      <h3>
        {copy.week}
        <span>{account.name}</span>
      </h3>
      {quota ? (
        <>
          <div className="session-usage-meter">
            <meter min={0} max={100} value={quota.usedPercent} aria-label={copy.week} />
            <strong>{copy.used.replace('{value}', format.percent(quota.usedPercent / 100))}</strong>
          </div>
          {quota.resetsAt != null && (
            <small>
              {copy.reset}{' '}
              {format.reset(quota.resetsAt)}
            </small>
          )}
        </>
      ) : (
        <div role="status" className="session-usage-week-status">
          {result === undefined ? copy.loading : status === 'expired' ? copy.expired :
            status === 'needs_auth' ? tr('provider_accounts_health_needs_auth') : tr('su_week_unavailable')}
          {result !== undefined && load && (
            <button type="button" onClick={() => setAttempt((n) => n + 1)}>
              {copy.retry}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

export function SessionUsage({ report, source }: { report: Report; source?: UsagePanelSource }) {
  const { locale, tr } = useI18n(),
    copy = usageCopy(locale);
  const format = useMemo(() => createFormatters(locale), [locale]);
  const [tab, setTab] = useState<Tab>('usage');
  const revision = report.contextRevision;
  const load = source?.loadContext;
  const sessionId = source?.sessionId;
  const readContext = useMemo(() => createUsageContextReader(report, sessionId, load), [report, sessionId, load]);
  const [contextAttempt, setContextAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{
    reader: typeof readContext; value: SessionUsageContext | null;
  }>();
  useEffect(() => {
    const request = readContext(tab);
    if (!request) return;
    let current = true;
    void request.then(value => { if (current) setLoaded({ reader: readContext, value }); });
    return () => { current = false; };
  }, [tab, readContext, contextAttempt]);
  const uid = useId(),
    strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    strip.current?.querySelector<HTMLButtonElement>('[aria-selected=true]')?.focus({ preventScroll: true });
  }, []);
  function keys(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const next = { ArrowRight: (index + 1) % 3, ArrowLeft: (index + 2) % 3, Home: 0, End: 2 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setTab(tabs[next]!);
    strip.current?.querySelectorAll('button')[next]?.focus();
  }
  if (source && source.sessionId !== report.sessionId) return <p role="status">{tr('su_session_changed')}</p>;
  const capturedContext = loaded?.reader === readContext ? loaded.value : undefined;
  const ctx = revision ? (load ? capturedContext : null) : report.context ?? null;
  function infoRows(): [string, ReactNode][] {
    const info: [string, ReactNode][] = [];
    if (source?.title) info.push([tr('su_title'), source.title]);
    if (source?.version) info.push([tr('su_version'), source.version]);
    info.push(
      [tr('su_id'), report.sessionId],
      [tr('desktop_settings_3db7b06b5f'), report.cwd],
      [tr('su_model'), report.model],
    );
    if (report.profile) info.push([tr('su_profile'), report.profile]);
    if (report.account) info.push([tr('su_account'), report.account.name]);
    if (report.backend) info.push([tr('su_backend'), report.backend]);
    if (report.turns != null) info.push([tr('su_turns'), format.count(report.turns)]);
    info.push([tr('su_messages'), format.count(report.messages)]);
    if (ctx?.capacity) info.push([tr('su_context'), format.count(ctx.used) + ' / ' + format.count(ctx.capacity)]);
    return info;
  }
  function usageRows(): [string, ReactNode][] {
    const values: [string, ReactNode][] = [
      [copy.read, format.count(report.cacheRead)],
      [copy.write, format.count(report.cacheWrite)],
    ];
    if (report.reasoning) values.push([tr('su_reasoning'), format.count(report.reasoning)]);
    values.push(
      [tr('su_total'), format.count(report.input + report.output)],
      [tr('su_calls'), format.count(report.calls)],
      [tr('su_api_time'), format.seconds(report.apiSeconds)],
      [tr(report.incompletePricing ? 'su_estimated' : 'su_cost'), format.cost(report.costUsd)],
    );
    return values;
  }
  const tabLabel = (t: Tab) => ({ usage: copy.title, context: tr('su_context'), info: tr('su_info') })[t];
  return (
    <div className="session-usage">
      <div className="session-usage-tabs" ref={strip} role="tablist" aria-label={tr('su_info')}>
        {tabs.map((t, i) => (
          <button
            type="button"
            role="tab"
            id={uid + t}
            aria-selected={tab === t}
            tabIndex={tab === t ? 0 : -1}
            key={t}
            onKeyDown={(e) => keys(e, i)}
            onFocus={() => setTab(t)}
            onClick={() => setTab(t)}
          >
            {tabLabel(t)}
          </button>
        ))}
      </div>
      <section role="tabpanel" aria-labelledby={uid + 'usage'} hidden={tab !== 'usage'} tabIndex={tab === 'usage' ? 0 : undefined}>
        {report.account?.authKind === 'oauth' && (
          <Weekly
            key={JSON.stringify([report.account.scope, report.account.id, report.account.generation])}
            account={report.account}
            load={source?.accountWeek}
            format={format}
          />
        )}
        {!report.account && report.profile === 'openai-chatgpt' && (
          <section className="session-usage-week">
            <h3>{copy.week}</h3>
            <small>{tr('su_week_unavailable')}</small>
          </section>
        )}
        {tab === 'usage' && <>
          <div className="session-usage-tokens">
            {[
              [tr('su_input'), format.count(report.input)],
              [tr('su_output'), format.count(report.output)],
            ].map(([label, value]) => (
              <div key={label}>
                <span>{label}</span>
                <strong>{value}</strong>
              </div>
            ))}
          </div>
          <Rows values={usageRows()} />
        </>}
      </section>
      <section role="tabpanel" aria-labelledby={uid + 'context'} hidden={tab !== 'context'} tabIndex={tab === 'context' ? 0 : undefined}>
        {tab === 'context' && (ctx?.capacity ? (
          <>
            <div className="session-usage-context-summary">
              <strong>{format.percent(ctx.used / ctx.capacity)}</strong>
              <span>
                {format.count(ctx.used)} / {format.count(ctx.capacity)} {copy.tokens}
              </span>
            </div>
            <div className="session-usage-context-bar" aria-hidden="true">
              {ctx.categories.length ? (
                ctx.categories.map((row, i) => (
                  <i key={i} data-category={row.kind} style={{ flexGrow: row.tokens }} />
                ))
              ) : (
                <i style={{ width: 100 * Math.min(1, ctx.used / ctx.capacity) + '%' }} />
              )}
            </div>
            <Rows
              values={ctx.categories.map((row) => [
                categoryKeys.includes(row.kind) ? tr('su_' + row.kind) : row.kind,
                format.count(row.tokens) + ' · ' + format.percent(row.tokens / ctx.capacity),
              ])}
            />
          </>
        ) : (
          <p role="status" className="session-usage-week-status">
            {ctx === undefined ? tr('desktop_shell_reading') : tr('su_context_unavailable')}
            {ctx === null && revision && load && <button type="button" onClick={() => {
              setLoaded(undefined);
              setContextAttempt(n => n + 1);
            }}>{copy.retry}</button>}
          </p>
        ))}
      </section>
      <section role="tabpanel" aria-labelledby={uid + 'info'} hidden={tab !== 'info'} tabIndex={tab === 'info' ? 0 : undefined}>
        {tab === 'info' && <Rows values={infoRows()} />}
      </section>
    </div>
  );
}
