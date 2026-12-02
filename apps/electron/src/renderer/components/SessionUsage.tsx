import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { ProviderAccountsApi } from '../../shared/providerAccounts';
import type { QuotaWindow, UsageAccountKey } from '../../../../../packages/usage/model';
import { usageCopy } from '../../../../../packages/usage/strings';
import { useI18n } from '../i18n/useI18n';

type Context = { used: number; capacity: number; categories: { kind: string; tokens: number }[] };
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
  context: Context | null;
  account: (UsageAccountKey & { name: string; authKind: 'oauth' | 'api_key' }) | null;
}

const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
export function parseSessionUsage(output: string): Report | null {
  if (!output.startsWith('{')) return null;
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
    const ctx = data.context,
      account = data.account;
    if (
      ctx !== null &&
      (!count(ctx.used) ||
        !count(ctx.capacity) ||
        !Array.isArray(ctx.categories) ||
        !ctx.categories.every(
          (row: Context['categories'][number]) => typeof row?.kind === 'string' && count(row.tokens),
        ))
    )
      return null;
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
}: {
  account: NonNullable<Report['account']>;
  load?: ProviderAccountsApi['accountWeek'];
}) {
  const { locale, tr } = useI18n(),
    copy = usageCopy(locale);
  const [result, setResult] = useState<QuotaWindow | null | undefined>();
  const [attempt, setAttempt] = useState(0);
  const { id, generation, scope } = account;
  useEffect(() => {
    let current = true;
    setResult(undefined);
    const read = load ? load({ id, generation, scope }) : Promise.resolve(null);
    void read.then(
      (value) => {
        if (current)
          setResult(
            value && Number.isFinite(value.usedPercent) && value.usedPercent >= 0 && value.usedPercent <= 100
              ? value
              : null,
          );
      },
      () => {
        if (current) setResult(null);
      },
    );
    return () => {
      current = false;
    };
  }, [load, id, generation, scope, attempt]);
  const stale = result?.resetsAt != null && result.resetsAt <= Date.now();
  const percent =
    result &&
    new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format(
      result.usedPercent / 100,
    );
  return (
    <section className="session-usage-week">
      <h3>
        {copy.week}
        <span>{account.name}</span>
      </h3>
      {result && !stale ? (
        <>
          <div className="session-usage-meter">
            <meter min={0} max={100} value={result.usedPercent} aria-label={copy.week} />
            <strong>{copy.used.replace('{value}', percent ?? '')}</strong>
          </div>
          {result.resetsAt != null && (
            <small>
              {copy.reset}{' '}
              {new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(
                result.resetsAt,
              )}
            </small>
          )}
        </>
      ) : (
        <div role="status" className="session-usage-week-status">
          {result === undefined ? copy.loading : stale ? copy.expired : tr('su_week_unavailable')}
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

export interface UsagePanelSource {
  sessionId: string;
  title?: string;
  version?: string;
  accountWeek?: ProviderAccountsApi['accountWeek'];
}
export function SessionUsage({ report, source }: { report: Report; source?: UsagePanelSource }) {
  const { locale, tr } = useI18n(),
    copy = usageCopy(locale);
  const [tab, setTab] = useState<Tab>('usage');
  const uid = useId(),
    strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    strip.current?.querySelector<HTMLButtonElement>('[aria-selected=true]')?.focus({ preventScroll: true });
  }, []);
  const number = new Intl.NumberFormat(locale);
  const format = (n: number) => number.format(n);
  const percent = (ratio: number) =>
    new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format(ratio);
  function keys(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const next = { ArrowRight: (index + 1) % 3, ArrowLeft: (index + 2) % 3, Home: 0, End: 2 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setTab(tabs[next]!);
    strip.current?.querySelectorAll('button')[next]?.focus();
  }
  if (source && source.sessionId !== report.sessionId) return <p role="status">{tr('su_session_changed')}</p>;
  const ctx = report.context;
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
  if (report.turns != null) info.push([tr('su_turns'), format(report.turns)]);
  info.push([tr('su_messages'), format(report.messages)]);
  if (ctx?.capacity) info.push([tr('su_context'), format(ctx.used) + ' / ' + format(ctx.capacity)]);
  const values: [string, ReactNode][] = [
    [copy.read, format(report.cacheRead)],
    [copy.write, format(report.cacheWrite)],
  ];
  if (report.reasoning) values.push([tr('su_reasoning'), format(report.reasoning)]);
  values.push(
    [tr('su_total'), format(report.input + report.output)],
    [tr('su_calls'), format(report.calls)],
    [
      tr('su_api_time'),
      new Intl.NumberFormat(locale, { style: 'unit', unit: 'second', maximumFractionDigits: 1 }).format(
        report.apiSeconds,
      ),
    ],
    [
      tr(report.incompletePricing ? 'su_estimated' : 'su_cost'),
      new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', maximumFractionDigits: 4 }).format(
        report.costUsd,
      ),
    ],
  );
  const categories = ctx?.categories ?? [];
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
      <section role="tabpanel" aria-labelledby={uid + 'usage'} hidden={tab !== 'usage'} tabIndex={0}>
        {report.account?.authKind === 'oauth' && (
          <Weekly
            key={JSON.stringify([report.account.scope, report.account.id, report.account.generation])}
            account={report.account}
            load={source?.accountWeek}
          />
        )}
        {!report.account && report.profile === 'openai-chatgpt' && (
          <section className="session-usage-week">
            <h3>{copy.week}</h3>
            <small>{tr('su_week_unavailable')}</small>
          </section>
        )}
        <div className="session-usage-tokens">
          {[
            [tr('su_input'), format(report.input)],
            [tr('su_output'), format(report.output)],
          ].map(([label, value]) => (
            <div key={label}>
              <span>{label}</span>
              <strong>{value}</strong>
            </div>
          ))}
        </div>
        <Rows values={values} />
      </section>
      <section role="tabpanel" aria-labelledby={uid + 'context'} hidden={tab !== 'context'} tabIndex={0}>
        {ctx?.capacity ? (
          <>
            <div className="session-usage-context-summary">
              <strong>{percent(ctx.used / ctx.capacity)}</strong>
              <span>
                {format(ctx.used)} / {format(ctx.capacity)} {copy.tokens}
              </span>
            </div>
            <div className="session-usage-context-bar" aria-hidden="true">
              {categories.length ? (
                categories.map((row, i) => (
                  <i key={i} data-category={row.kind} style={{ flexGrow: row.tokens }} />
                ))
              ) : (
                <i style={{ width: 100 * Math.min(1, ctx.used / ctx.capacity) + '%' }} />
              )}
            </div>
            <Rows
              values={categories.map((row) => [
                categoryKeys.includes(row.kind) ? tr('su_' + row.kind) : row.kind,
                format(row.tokens) + ' · ' + percent(row.tokens / ctx.capacity),
              ])}
            />
          </>
        ) : (
          <p>{tr('su_context_unavailable')}</p>
        )}
      </section>
      <section role="tabpanel" aria-labelledby={uid + 'info'} hidden={tab !== 'info'} tabIndex={0}>
        <Rows values={info} />
      </section>
    </div>
  );
}
