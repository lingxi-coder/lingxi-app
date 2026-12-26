/** Provider-reported token counts. Cache fields, when present, are subsets of input. */
export interface TokenUsage {
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
}
export interface ProviderDay extends TokenUsage {
  day: string;
  provider: string;
}
export type ReportState =
  | 'available'
  | 'credential_required'
  | 'access_denied'
  | 'unsupported'
  | 'not_reported'
  | 'failed';
export interface ProviderHistory {
  state: ReportState;
  scope?: 'organization' | 'api_key' | 'project' | 'account';
  scopeId?: string | null;
  observedAt: number;
  coveredFrom?: number;
  coveredUntil?: number;
  days: ProviderDay[];
}
export interface UsageProvider {
  binding?: string;
  id: string;
  name: string;
  reporting: 'admin' | 'monitoring' | 'management' | null;
  disabled?: boolean;
  history?: ProviderHistory;
}
export interface ReportQuery {
  provider: string;
  expectedBinding?: string;
  managementCredential: string;
  apiKeyId?: string;
  projectId?: string;
}
export interface UsageAccountKey { id: string; generation: number; scope: string }
export interface QuotaWindow {
  unit?: 'credits';
  usedPercent: number;
  resetsAt: number | null;
}
export type AccountWeekResult = QuotaWindow | null | { status: 'needs_auth' | 'expired' };
export interface AccountLimitWindows {
  shortWindow?: QuotaWindow & { durationMins: number };
  week: QuotaWindow | null;
  month: QuotaWindow | null;
  monthlyCredits?: QuotaWindow | null;
}
export interface AccountLimits extends AccountLimitWindows {
  id: string;
  observedAt?: number;
  name: string;
  provider: string;
  state: 'ready' | 'unavailable' | 'disabled';
}
export interface UsageReport {
  accounts: AccountLimits[];
  providers: UsageProvider[];
  observedAt: number;
  accountsUnavailable?: boolean;
  providersUnavailable?: boolean;
}
export const DAY_MS = 86_400_000;
export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const fields = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;
const empty = (): TokenUsage => ({ input: null, output: null, cacheRead: null, cacheWrite: null });

// Keep the total unknown if any participating provider omitted the metric.
function accumulate(sum: TokenUsage, row: TokenUsage, first: boolean) {
  for (const key of fields) {
    const a = sum[key],
      b = row[key];
    sum[key] = first ? b : a === null || b === null ? null : a + b;
  }
}

/** Reports saved before coverage was explicit queried the preceding 29 UTC dates and today. */
export function reportCoverage(history: ProviderHistory) {
  return {
    from: history.coveredFrom ?? (Math.floor(history.observedAt / DAY_MS) - 29) * DAY_MS,
    until: history.coveredUntil ?? history.observedAt,
  };
}

export function usagePeriod(rows: readonly ProviderDay[], provider: string, count: 7 | 30, now: number) {
  const days = Array.from({ length: count }, (_, i) => ({
    day: utcDay(now - (count - 1 - i) * DAY_MS),
    ...empty(),
    bars: [0, 0, 0, 0],
  }));
  const byDate = new Map(days.map((day) => [day.day, day]));
  const seen = new Set<string>();
  const total = empty();
  const details: ProviderDay[] = [];
  for (const row of rows) {
    const day = byDate.get(row.day);
    if (!day || (provider && row.provider !== provider)) continue;
    const read = row.cacheRead ?? 0,
      write = row.cacheWrite ?? 0;
    const segments = [Math.max(0, (row.input ?? 0) - read - write), read, write, row.output ?? 0];
    for (const [i, value] of segments.entries()) day.bars[i]! += value;
    accumulate(day, row, !seen.has(day.day));
    accumulate(total, row, !details.length);
    seen.add(day.day);
    details.push(row);
  }
  details.sort((a, b) => b.day.localeCompare(a.day) || a.provider.localeCompare(b.provider));
  return { days, details, total };
}

export function cacheReadShare(row: TokenUsage): number | null {
  if (!row.input || row.cacheRead === null || row.cacheRead > row.input) return null;
  return row.cacheRead / row.input;
}
export function usageCsv(rows: readonly ProviderDay[]): string {
  const columns = ['day', 'provider', ...fields] as const;
  const escape = (value: string | number | null) => '"' + String(value ?? '').replace(/"/g, '""') + '"';
  return [
    [...columns, 'cache_read_percent'].join(','),
    ...rows.map((row) => {
      const share = cacheReadShare(row);
      return [...columns.map((key) => escape(row[key])), share === null ? '' : (share * 100).toFixed(2)].join(
        ',',
      );
    }),
  ].join('\r\n');
}
