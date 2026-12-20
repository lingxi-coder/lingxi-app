import { useEffect, useId, type ReactNode, useMemo, useRef, useState } from 'react';
import { usageCopy } from './strings';
import { providerCopy } from './providerCopy';
import { ProviderReport, type QueryHistory } from './ProviderReport';
import {
  cacheReadShare,
  DAY_MS,
  reportCoverage,
  usageCsv,
  usagePeriod,
  type AccountLimits,
  type TokenUsage,
  type UsageReport,
} from './model';

interface Props {
  locale: string;
  source: 'desktop' | 'web';
  load(): Promise<UsageReport>;
  sessionKeys?: ReactNode;
  query?: QueryHistory;
  sync?(): Promise<void>;
}
const chartKeys = ['other', 'read', 'write', 'output'] as const;

function AccountRows({ account, locale, now }: { account: AccountLimits; locale: string; now: number }) {
  const t = usageCopy(locale);
  const dateTime = new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
  const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 });
  return (
    <article className="usage-account">
      <div className="usage-account-name">
        <strong>{account.name}</strong>
        {account.name !== account.provider && <span>{account.provider}</span>}
        {account.observedAt != null && (
          <small className="usage-note">
            {t.updated} {dateTime.format(account.observedAt)}
          </small>
        )}
      </div>
      {(['week', 'month', 'monthlyCredits'] as const).map((key) => {
        if (key === 'monthlyCredits' && !account.monthlyCredits) return null;
        const limit = account[key];
        const label = limit?.unit === 'credits' ? t.monthlyCredits : t[key];
        const expired = limit?.resetsAt != null && limit.resetsAt <= now;
        const available = account.state === 'ready' && limit && !expired;
        const status =
          account.state === 'disabled'
            ? t.disabled
            : account.state === 'unavailable'
              ? t.unavailable
              : expired
                ? t.expired
                : t.absent;
        return (
          <div className="usage-limit" key={key}>
            <div>
              <span>{label}</span>
              {available && limit.resetsAt !== null && (
                <small>
                  {t.reset} {dateTime.format(limit.resetsAt)}
                </small>
              )}
            </div>
            {available ? (
              <>
                <meter
                  min={0}
                  max={100}
                  value={limit.usedPercent}
                  aria-label={account.name + ' · ' + label}
                  className={limit.usedPercent >= 100 ? 'usage-full' : ''}
                />
                <span className="usage-percent">
                  {t.used.replace('{value}', percent.format(limit.usedPercent / 100))}
                </span>
              </>
            ) : (
              <span className="usage-limit-status">{status}</span>
            )}
          </div>
        );
      })}
    </article>
  );
}

function exportRows(rows: Parameters<typeof usageCsv>[0]) {
  const url = URL.createObjectURL(new Blob([usageCsv(rows)], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'lingxi-usage.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function UsageLoading({ label }: { label: string }) {
  return (
    <div role="status" className="usage-loading">
      <span className="usage-note">{label}</span>
      <div aria-hidden="true">
        <i />
        <i />
        <i />
      </div>
    </div>
  );
}

export function UsageDashboard({ locale, source, load, query, sync, sessionKeys }: Props) {
  const id = useId();
  const [tab, setTab] = useState(0);
  const desktop = source === 'desktop' && !!sessionKeys;
  const t = usageCopy(locale);
  const labels = providerCopy(locale);
  const [report, setReport] = useState<UsageReport>();
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const [period, setPeriod] = useState<7 | 30>(7);
  const [filter, setFilter] = useState('');
  const [syncState, setSyncState] = useState<'idle' | 'pending' | 'done' | 'failed'>('idle');
  const sequence = useRef(0);
  const latest = useRef(new Map<string, number>());
  const pending = useRef(new Map<string, Promise<unknown>>());
  const completed = useRef(new Map<string, number>());
  useEffect(() => () => latest.current.clear(), []);
  useEffect(() => {
    const beforeLoad = sequence.current;
    let current = true;
    setLoading(true);
    setFailed(false);
    void load()
      .then(
        (value) => {
          if (current)
            setReport((previous) => ({
              ...value,
              providers: value.providers.map((provider) => {
                const newer = (completed.current.get(provider.id) ?? 0) > beforeLoad;
                const live =
                  newer &&
                  previous?.providers.find((p) => p.id === provider.id && p.binding === provider.binding);
                return live ? { ...provider, history: live.history } : provider;
              }),
            }));
        },
        () => {
          if (current) setFailed(true);
        },
      )
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [load, revision]);
  const refresh = () => {
    setSyncState('idle');
    setRevision((n) => n + 1);
  };
  const names = useMemo(() => {
    return new Map(report?.providers.map((p) => [p.id, p.name]));
  }, [report]);
  const selected = names.has(filter) ? filter : '';
  const now = Date.now();
  const visible = useMemo(
    () => report?.providers.filter((p) => !selected || p.id === selected) ?? [],
    [report, selected],
  );
  const histories = useMemo(
    () => visible.flatMap((p) => (p.history?.state === 'available' ? [p.history] : [])),
    [visible],
  );
  const coverage = useMemo(() => histories.map(reportCoverage), [histories]);
  const reportEnd = coverage.length ? Math.max(...coverage.map((c) => c.until)) : now;
  const endDay = Math.floor((reportEnd - 1) / DAY_MS) * DAY_MS;
  const data = useMemo(
    () =>
      usagePeriod(
        histories.flatMap((h) => h.days),
        selected,
        period,
        endDay,
      ),
    [histories, selected, period, endDay],
  );
  const incomplete = data.days.map((row) => {
    const start = Date.parse(row.day + 'T00:00:00Z');
    return coverage.some((c) => c.from > start || c.until < Math.min(start + DAY_MS, reportEnd));
  });
  const date = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const formatDay = (day: string) => date.format(new Date(day + 'T00:00:00Z'));
  const compact = new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 });
  const exact = new Intl.NumberFormat(locale);
  const number = (value: number | null) => (value === null ? '—' : exact.format(value));
  const rates = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 });
  const share = (row: TokenUsage) => {
    const value = cacheReadShare(row);
    return value === null ? '—' : rates.format(value);
  };
  const max = Math.max(1, ...data.days.map((row) => row.bars.reduce((a, b) => a + b, 0)));
  const syncNow = async () => {
    if (!sync || syncState === 'pending') return;
    setSyncState('pending');
    try {
      await sync();
      setSyncState('done');
    } catch {
      setSyncState('failed');
    }
  };
  const available = histories.length;
  const providerRows = visible.map((p) => (
    <ProviderReport
      key={p.id + '/' + (p.binding ?? '')}
      provider={p}
      locale={locale}
      query={
        loading || !query
          ? undefined
          : async (request) => {
              const id = ++sequence.current;
              latest.current.set(p.id, id);
              const earlier = pending.current.get(p.id);
              const task = Promise.resolve(earlier)
                .catch(() => undefined)
                .then(() => {
                  if (latest.current.get(p.id) !== id) throw new Error('Usage query superseded');
                  return query(request);
                });
              pending.current.set(p.id, task);
              const history = await task.finally(() => {
                if (pending.current.get(p.id) === task) pending.current.delete(p.id);
              });
              if (latest.current.get(p.id) !== id) throw new Error('Usage query superseded');
              if (history.state === 'available') {
                completed.current.set(p.id, ++sequence.current);
                setReport(
                  (previous) =>
                    previous && {
                      ...previous,
                      providers: previous.providers.map((item) =>
                        item.id === p.id && item.binding === p.binding ? { ...item, history } : item,
                      ),
                    },
                );
              }
              return history;
            }
      }
    />
  ));
  const coverageLabel = t.coverage.replace(
    '{date}',
    new Intl.DateTimeFormat(locale, {
      timeZone: 'UTC',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(reportEnd),
  );
  const controls = (
    <div className="usage-actions">
      <button type="button" disabled={loading || syncState === 'pending'} onClick={refresh}>
        {loading && report ? t.loading : failed ? t.retry : t.refresh}
      </button>
      {sync && (
        <button
          type="button"
          disabled={!report || syncState === 'pending' || loading}
          onClick={() => void syncNow()}
        >
          {syncState === 'pending' ? t.syncing : t.sync}
        </button>
      )}
    </div>
  );
  const status = (
    <>
      {failed && (
        <p role="alert" className="usage-note">
          {t.error}
        </p>
      )}
      {loading && !report && <UsageLoading label={t.loading} />}
    </>
  );
  const accounts = (
    <>
      {syncState === 'done' && (
        <p role="status" className="usage-note">
          {t.synced}
        </p>
      )}
      {syncState === 'failed' && (
        <p role="alert" className="usage-note">
          {t.syncError}
        </p>
      )}
      {report &&
        (report.accounts.length ? (
          report.accounts.map((account) => (
            <AccountRows key={account.id} account={account} locale={locale} now={now} />
          ))
        ) : (
          <p className="usage-note">
            {report.accountsUnavailable ? t.unavailable : source === 'web' ? t.noneWeb : t.none}
          </p>
        ))}
    </>
  );
  const reports = (
    <>
      <div className="usage-section-head">
        <div>
          {!desktop && <h2>{t.api}</h2>}
          <p className="usage-note">{t.official}</p>
        </div>
        {source === 'web' && data.details.length > 0 && (
          <button type="button" className="usage-text-action" onClick={() => exportRows(data.details)}>
            {t.csv}
          </button>
        )}
      </div>
      {desktop && status}
      {desktop && failed && (
        <button type="button" onClick={refresh}>
          {t.retry}
        </button>
      )}
      {(report || !desktop) && (
        <div className="usage-toolbar">
          <div className="usage-segments" role="group" aria-label={t.period}>
            {([7, 30] as const).map((n) => (
              <button key={n} type="button" aria-pressed={period === n} onClick={() => setPeriod(n)}>
                {n === 7 ? t.seven : t.thirty}
              </button>
            ))}
          </div>
          <select aria-label={t.provider} value={selected} onChange={(e) => setFilter(e.target.value)}>
            <option value="">{t.all}</option>
            {[...names.entries()]
              .sort((a, b) => a[1].localeCompare(b[1], locale))
              .map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
          </select>
        </div>
      )}
      {visible.length > 0 &&
        (available && !selected ? (
          <details className="usage-report-list">
            <summary>
              {labels.reports} · {available}/{visible.length}
            </summary>
            {providerRows}
          </details>
        ) : (
          <div className="usage-report-list">{providerRows}</div>
        ))}
      {available > 0 && (
        <p className="usage-note">
          {coverageLabel}
          {incomplete.some(Boolean) ? ' · ' + t.pendingDays : ''}
        </p>
      )}
      {report &&
        (data.details.length ? (
          <>
            <figure className="usage-figure" aria-label={t.dateRange}>
              <figcaption>
                <strong>
                  {formatDay(data.days[0]!.day)} – {formatDay(data.days[period - 1]!.day)}
                </strong>
                <span>{t.tokens}</span>
              </figcaption>
              <div className="usage-plot" aria-hidden="true">
                <div className="usage-scale">
                  <span>{compact.format(max)}</span>
                  <span>0</span>
                </div>
                <div className="usage-bars">
                  {data.days.map((row, index) => (
                    <div
                      className={incomplete[index] ? 'usage-slot usage-incomplete' : 'usage-slot'}
                      key={row.day}
                      title={[
                        formatDay(row.day),
                        t.input + ' ' + number(row.input),
                        t.output + ' ' + number(row.output),
                        t.read + ' ' + number(row.cacheRead),
                        t.write + ' ' + number(row.cacheWrite),
                      ].join(' · ')}
                    >
                      <div className="usage-stack">
                        {row.bars.map((value, i) => (
                          <i
                            className={'usage-color-' + chartKeys[i]}
                            key={i}
                            style={{ height: (value / max) * 100 + '%' }}
                          />
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
              <div className="usage-axis" aria-hidden="true">
                {[0, Math.floor(period / 2), period - 1].map((i) => (
                  <span key={i}>{formatDay(data.days[i]!.day)}</span>
                ))}
              </div>
              <div className="usage-legend">
                {chartKeys.map((key) => (
                  <span key={key}>
                    <i className={'usage-color-' + key} />
                    {t[key]}
                  </span>
                ))}
              </div>
            </figure>
            <div className="usage-totals">
              {(['input', 'output', 'cacheRead', 'cacheWrite'] as const).map((key) => (
                <div key={key}>
                  <span>{t[key === 'cacheRead' ? 'read' : key === 'cacheWrite' ? 'write' : key]}</span>
                  <strong title={number(data.total[key])}>
                    {data.total[key] === null ? '—' : compact.format(data.total[key]!)}
                  </strong>
                </div>
              ))}
              <div>
                <span>{t.share}</span>
                <strong>{share(data.total)}</strong>
              </div>
            </div>
            <h3>{t.history}</h3>
            <div className="usage-table-scroll" tabIndex={0} role="region" aria-label={t.history}>
              <table aria-label={t.history}>
                <thead>
                  <tr>
                    {(['day', 'provider', 'input', 'output', 'read', 'write', 'share'] as const).map(
                      (key) => (
                        <th scope="col" key={key}>
                          {t[key]}
                        </th>
                      ),
                    )}
                  </tr>
                </thead>
                <tbody>
                  {data.details.map((row) => (
                    <tr key={row.day + '/' + row.provider}>
                      <th scope="row">
                        <time dateTime={row.day}>{formatDay(row.day)}</time>
                      </th>
                      <td>{names.get(row.provider)}</td>
                      {(['input', 'output', 'cacheRead', 'cacheWrite'] as const).map((key) => (
                        <td key={key}>{number(row[key])}</td>
                      ))}
                      <td>{share(row)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {data.details.some((row) =>
              [row.input, row.output, row.cacheRead, row.cacheWrite].includes(null),
            ) && <p className="usage-note">{t.partial}</p>}
          </>
        ) : (
          (available > 0 || !visible.length) && (
            <p className="usage-empty">
              {report.providersUnavailable ? t.error : visible.length ? t.noData : labels.noKeys}
            </p>
          )
        ))}
    </>
  );
  if (!desktop)
    return (
      <div className="usage-dashboard">
        <section className="usage-section">
          <div className="usage-section-head">
            <h2>{t.accounts}</h2>
            {controls}
          </div>
          {status}
          {accounts}
        </section>
        <section className="usage-section">{reports}</section>
      </div>
    );
  return (
    <div className="usage-dashboard usage-desktop">
      <div className="usage-section-head">
        <div className="usage-segments usage-tabs" role="tablist" aria-label={t.title}>
          {[t.accounts, t.api].map((name, index) => (
            <button
              key={index}
              type="button"
              role="tab"
              id={id + '-tab-' + index}
              aria-controls={id + '-panel-' + index}
              aria-selected={tab === index}
              tabIndex={tab === index ? 0 : -1}
              onClick={() => setTab(index)}
              onKeyDown={(event) => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                event.preventDefault();
                const next = event.key === 'Home' ? 0 : event.key === 'End' ? 1 : 1 - index;
                setTab(next);
                document.getElementById(id + '-tab-' + next)?.focus();
              }}
            >
              {name}
            </button>
          ))}
        </div>
        {tab === 0 && controls}
      </div>
      <section role="tabpanel" id={id + '-panel-0'} aria-labelledby={id + '-tab-0'} hidden={tab !== 0}>
        {status}
        {accounts}
      </section>
      <section role="tabpanel" id={id + '-panel-1'} aria-labelledby={id + '-tab-1'} hidden={tab !== 1}>
        {sessionKeys}
        <details className="usage-official">
          <summary>{labels.reports}</summary>
          {reports}
        </details>
      </section>
    </div>
  );
}
