import { useEffect, useState, type ReactNode } from 'react';
import type { ProviderAccountHealth, ProviderAccountMetadata, ProviderAccountsApi } from '../../shared/providerAccounts';
import { currentLocale, tr } from '../i18n/locale';

export function providerAccountHealthLabel(health?: ProviderAccountHealth): string {
  if (!health) return tr('provider_accounts_health_unknown');
  const recovery = health.cooldownUntilMs && health.cooldownUntilMs > Date.now() ? ` · ${tr('provider_accounts_retry_after', formatReset(health.cooldownUntilMs))}` : '';
  return `${tr(`provider_accounts_health_${health.status}`)}${recovery}`;
}

export function formatReset(ms: number) {
  return new Date(ms).toLocaleString(currentLocale(), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

type Limits = Awaited<ReturnType<NonNullable<ProviderAccountsApi['accountLimits']>>>;

export function AccountStatus({ api, account, health, refresh = 0, compact = false, onAuthRequired }: {
  api: ProviderAccountsApi; account: ProviderAccountMetadata; health?: ProviderAccountHealth; refresh?: number; compact?: boolean; onAuthRequired?: (required: boolean) => void;
}) {
  const { accountId: id, identityGeneration: generation, credentialRef: { storeScope: scope } } = account;
  const inactive = health?.reason === 'account_inactive' || health?.reason === 'inactive';
  const read = account.enabled && !inactive && health?.reason !== 'credential_missing' && account.executionBindingId === 'openai-chatgpt' && account.authKind === 'oauth'
    && health?.status !== 'storage_unavailable' && health?.status !== 'disabled' ? api.accountLimits : undefined;
  const [limits, setLimits] = useState<Limits | null>();
  useEffect(() => {
    if (!read) { setLimits(undefined); return; }
    let disposed = false;
    let timer: number | undefined;
    let loading = false;
    const load = async () => {
      window.clearTimeout(timer);
      if (loading || document.hidden) return;
      loading = true;
      const result = await read({ id, generation, scope }).catch(() => null);
      loading = false;
      if (disposed) return;
      setLimits(result);
      if (document.hidden || (result && 'status' in result)) return;
      const now = Date.now();
      const next = [result?.shortWindow, result?.week].reduce((delay, row) =>
        row?.resetsAt && row.resetsAt > now ? Math.min(delay, row.resetsAt - now) : delay, 60_000);
      timer = window.setTimeout(load, Math.max(1000, next));
    };
    document.addEventListener('visibilitychange', load);
    void load();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', load);
    };
  }, [read, id, generation, scope, refresh]);

  let status = health?.status;
  let label = providerAccountHealthLabel(health);
  const windows: ReactNode[] = [];
  if (!account.enabled) {
    status = 'disabled';
    label = tr('provider_accounts_health_disabled');
  } else if (inactive) {
    status = 'disabled';
    label = tr('provider_accounts_limit_inactive');
  } else if ((read && limits && 'status' in limits) || (status === 'needs_auth' && health?.reason !== 'credential_missing')) {
    status = 'needs_auth';
    label = tr(account.authKind === 'oauth' ? 'provider_accounts_limit_auth' : 'provider_accounts_limit_invalid');
  } else if (read && limits && !('status' in limits)) {
    const short = limits.shortWindow && Number.isInteger(limits.shortWindow.durationMins) &&
      limits.shortWindow.durationMins > 0 && limits.shortWindow.durationMins < 1440 ? limits.shortWindow : undefined;
    for (const [name, quota] of [
      [short && tr('provider_accounts_limit_hours', (short.durationMins / 60).toLocaleString(currentLocale())), short],
      [tr('provider_accounts_limit_week'), limits.week],
    ] as const) {
      if (!name || !quota || !Number.isFinite(quota.usedPercent) || quota.usedPercent < 0 || quota.usedPercent > 100 ||
          (quota.resetsAt !== null && !(quota.resetsAt > Date.now()))) continue;
      if (quota.usedPercent === 100 && status === 'ready') {
        status = 'quota_exhausted';
        label = tr('provider_accounts_health_quota_exhausted');
      }
      const used = tr('provider_accounts_limit_used', quota.usedPercent + '%');
      if (compact) {
        const reset = quota.resetsAt ? tr('provider_accounts_limit_reset', formatReset(quota.resetsAt)) : undefined;
        windows.push(<span key={name} title={reset} data-full={quota.usedPercent === 100}>
          {name} {used}
          <span className="session-limit-track" aria-hidden="true">
            <span style={{ width: quota.usedPercent + '%' }} />
          </span>
        </span>);
        continue;
      }
      windows.push(<span className="pa-window" key={name} data-full={quota.usedPercent === 100}>
        <strong>{name} · {used}</strong>
        <span className="pa-track" aria-hidden="true"><span style={{ width: quota.usedPercent + '%' }} /></span>
        {quota.resetsAt && <span>{tr('provider_accounts_limit_reset', formatReset(quota.resetsAt))}</span>}
      </span>);
    }
  }
  const needsAuth = status === 'needs_auth';
  useEffect(() => { onAuthRequired?.(needsAuth); }, [needsAuth, onAuthRequired]);
  if (compact) {
    if (windows.length) return <small className="session-account-limits">{windows}</small>;
    if (status === 'needs_auth' || status === 'storage_unavailable' || status === 'disabled' || status === 'quota_exhausted')
      return <small data-status={status}>{label}</small>;
    if (read && limits === undefined) return <small>{tr('provider_accounts_configuration_loading')}</small>;
    return <small data-status="limits_unavailable">{tr('provider_accounts_limit_unavailable')}</small>;
  }
  return <>
    <span className="pa-health" data-status={status} role="status"><i />{label}</span>
    {windows.length > 0 && <span className="pa-windows">{windows}</span>}
    {read && limits !== undefined && !windows.length && status !== 'needs_auth' && status !== 'disabled' &&
      <span data-status="limits_unavailable">{tr('provider_accounts_limit_unavailable')}</span>}
  </>;
}
