import { useEffect, useState } from 'react';
import {
  usagePeriod,
  DAY_MS,
  type ProviderDay,
  type UsageAccountKey,
} from '../../../../../../../packages/usage/model';
import { usageCopy } from '../../../../../../../packages/usage/strings';
import { UsageLoading } from '../../../../../../../packages/usage/UsageDashboard';
import type { ProviderAccountsApi } from '../../../../shared/providerAccounts';
import { tr } from '../../../i18n/locale';

export type ChartPreferences = { period: 7 | 30; line: boolean; hidden: number[] };

type Props = {
  preferences: { chart?: ChartPreferences };
  locale: string;
  account: UsageAccountKey;
  read: ProviderAccountsApi['dailyUsage'];
  subscribe: ProviderAccountsApi['onDailyUsageChanged'];
};

export function DailyUsageChart({ locale, account, read, subscribe, preferences }: Props) {
  const t = usageCopy(locale);
  const [rows, setRows] = useState<ProviderDay[]>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [now, setNow] = useState(Date.now);
  const [period, setPeriod] = useState<7 | 30>(preferences.chart?.period ?? 7);
  const [line, setLine] = useState(preferences.chart?.line ?? true);
  const [hover, setHover] = useState<number>();
  const [hidden, setHidden] = useState<number[]>(preferences.chart?.hidden ?? []);
  useEffect(() => { preferences.chart = { period, line, hidden }; }, [preferences, period, line, hidden]);
  const { id, scope, generation } = account;
  useEffect(() => subscribe?.(() => setRetry((n) => n + 1)), [subscribe]);
  useEffect(() => {
    const timer = setTimeout(() => setNow(Date.now()), DAY_MS - (Date.now() % DAY_MS) + 50);
    return () => clearTimeout(timer);
  }, [now]);
  useEffect(() => {
    if (!read) return;
    let current = true;
    void read({ id, scope, generation }).then(
      (value) => {
        if (current) {
          setRows(value);
          setFailed(false);
        }
      },
      () => {
        if (current) setFailed(true);
      },
    );
    return () => {
      current = false;
    };
  }, [id, scope, generation, read, retry, now]);

  if (!read || failed)
    return (
      <div className="usage-actions" role="alert">
        {t.error}
        {read && (
          <button
            type="button"
            onClick={() => {
              setFailed(false);
              setRetry((n) => n + 1);
            }}
          >
            {t.retry}
          </button>
        )}
      </div>
    );
  if (!rows) return <UsageLoading label={t.loading} />;

  const { days, total, details } = usagePeriod(rows, '', period, now);
  const number = new Intl.NumberFormat(locale);
  const compact = new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 });
  const date = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const formatDay = (i: number) => date.format(Date.parse(days[i]!.day));
  const labels = [t.uncached, t.read, t.write, t.output, t.input];
  const colors = ['#8899df', '#209b86', '#e5aa12', '#3486ff', '#4064cb'];
  const series = line ? [4, 0, 1, 2, 3] : [0, 1, 2, 3];
  const shown = series.filter((i) => !hidden.includes(i));
  const values = days.map((d) => [...d.bars, d.input ?? 0]);
  const peak = Math.max(
    1,
    ...values.map((row) =>
      line ? Math.max(...shown.map((i) => row[i]!)) : shown.reduce((sum, i) => sum + row[i]!, 0),
    ),
  );
  const unit = 10 ** Math.max(0, Math.floor(Math.log10(peak / 4)) - 1);
  const step = Math.max(1, Math.ceil(peak / 4 / unit) * unit);
  const max = step * 4;
  const x = (i: number) => ((i + 0.5) * 100) / period;
  const height = (value: number) => (100 * value) / max;
  const active = hover === undefined ? undefined : days[hover];
  return (
    <figure className="daily-usage" aria-label={t.dateRange}>
      <figcaption>
        <div>
          <span className="usage-note">{tr('su_total')}</span>
          <strong>{number.format((total.input ?? 0) + (total.output ?? 0))}</strong>
        </div>
        <div className="usage-actions">
          <div className="usage-segments" role="group" aria-label={t.period}>
            {([7, 30] as const).map((n) => (
              <button
                type="button"
                key={n}
                aria-pressed={period === n}
                onClick={() => {
                  setPeriod(n);
                  setHover(undefined);
                }}
              >
                {n === 7 ? t.seven : t.thirty}
              </button>
            ))}
          </div>
          <div className="usage-segments" role="group" aria-label={t.dateRange}>
            {[true, false].map((mode) => (
              <button
                key={String(mode)}
                type="button"
                aria-label={mode ? t.lines : t.bars}
                aria-pressed={line === mode}
                onClick={() => {
                  setLine(mode);
                  setHidden([]);
                }}
              >
                <svg
                  width="17"
                  height="17"
                  viewBox="0 0 20 20"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  aria-hidden="true"
                >
                  <path d={mode ? 'M2 15l6-6 4 3 6-8m-5 0h5v5' : 'M2 17V9h4v8zm6 0V3h4v14zm6 0V6h4v11z'} />
                </svg>
              </button>
            ))}
          </div>
        </div>
      </figcaption>
      <p className="usage-note">{t.localDaily} · UTC</p>
      {!details.length ? (
        <p className="usage-empty">{t.noDaily}</p>
      ) : (
        <>
          <div className="daily-plot" onMouseLeave={() => setHover(undefined)}>
            {[0, 1, 2, 3, 4].map((n) => (
              <div key={n} className="daily-rule" style={{ bottom: n * 25 + '%' }}>
                <span>{compact.format(step * n)}</span>
              </div>
            ))}
            <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
              {line
                ? shown.map((k) => (
                    <polyline
                      key={k}
                      points={values.map((row, i) => x(i) + ',' + (100 - height(row[k]!))).join(' ')}
                      fill="none"
                      vectorEffect="non-scaling-stroke"
                      strokeWidth="2"
                      strokeLinejoin="round"
                      stroke={colors[k]}
                    />
                  ))
                : values.map((row, i) => {
                    let top = 100;
                    const width = Math.min(5, 60 / period);
                    return (
                      <g key={i}>
                        {shown.map((k) => {
                          const h = height(row[k]!);
                          top -= h;
                          return (
                            <rect
                              key={k}
                              x={x(i) - width / 2}
                              width={width}
                              y={top}
                              height={h}
                              fill={colors[k]}
                            />
                          );
                        })}
                      </g>
                    );
                  })}
            </svg>
            {days.map((day, i) => (
              <button
                type="button"
                key={day.day}
                className="daily-hit"
                aria-label={
                  day.day +
                  ' · ' +
                  shown.map((k) => labels[k] + ' ' + number.format(values[i]![k]!)).join(' · ')
                }
                onMouseEnter={() => setHover(i)}
                onClick={() => setHover(i)}
                onFocus={() => setHover(i)}
                onBlur={() => setHover(undefined)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setHover(undefined);
                  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                    e.preventDefault();
                    const sibling =
                      e.key === 'ArrowLeft'
                        ? e.currentTarget.previousElementSibling
                        : e.currentTarget.nextElementSibling;
                    if (sibling instanceof HTMLButtonElement) sibling.focus();
                  }
                }}
              />
            ))}
            {active && hover !== undefined && (
              <div
                className="daily-tip"
                style={{ left: x(hover) + '%', transform: 'translateX(-' + x(hover) + '%)' }}
              >
                <strong>{active.day} UTC</strong>
                {shown.map((k) => (
                  <div key={k}>
                    <span>{labels[k]}</span>
                    {number.format(values[hover]![k]!)}
                  </div>
                ))}
              </div>
            )}
          </div>
          <div className="daily-dates">
            {[0, 1, 2, 3].map((n) => (
              <span key={n}>{formatDay(Math.round((n * (period - 1)) / 3))}</span>
            ))}
          </div>
          <div className="daily-legend">
            {series.map((k) => (
              <button
                type="button"
                key={k}
                aria-pressed={!hidden.includes(k)}
                onClick={() => {
                  if (hidden.includes(k)) setHidden(hidden.filter((v) => v !== k));
                  else if (shown.length > 1) setHidden([...hidden, k]);
                }}
              >
                <i style={{ background: colors[k] }} />
                {labels[k]}
              </button>
            ))}
          </div>
        </>
      )}
    </figure>
  );
}
