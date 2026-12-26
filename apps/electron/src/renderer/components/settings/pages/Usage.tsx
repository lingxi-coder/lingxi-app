import { DailyUsageChart, type ChartPreferences } from './DailyUsageChart';
import { useCallback, useRef, useState, useEffect, type CSSProperties } from 'react';
import '../../../../../../../packages/usage/usage.css';
import { UsageDashboard, UsageLoading } from '../../../../../../../packages/usage/UsageDashboard';
import { useAccountState } from '../../../bridge/useAccountState';
import { useI18n } from '../../../i18n/useI18n';
import { useT } from '../../../theme/ThemeContext';
import type { PageContentProps } from '../SettingsScreen';
import { accountSessionUsage, formatSessionUsd, preferredUsageKey } from '../../../../shared/accountUsage';
import type { ProviderAccountRouting, ProviderAccountSnapshot } from '../../../../shared/providerAccounts';
import { providerById } from '../../../../shared/providers';
import { modelReference } from '../../../bridge/modelCatalog';
import { tr } from '../../../i18n/locale';
import { providerCopy } from '../../../../../../../packages/usage/providerCopy';
import { usageCopy } from '../../../../../../../packages/usage/strings';

type UsagePreferences = { selection: string; chart?: ChartPreferences };

function SessionKeys({ bridge, preferences }: Pick<PageContentProps, 'bridge'> & { preferences: UsagePreferences }) {
  const { locale } = useI18n();
  const t = usageCopy(locale);
  const api = bridge.providerAccounts;
  const [fallback, setFallback] = useState<ProviderAccountSnapshot>();
  const snapshot = bridge.bootstrap?.providerAccountSnapshot ?? fallback;
  const [route, setRoute] = useState<ProviderAccountRouting>();
  const [selection, setSelection] = useState(preferences.selection);
  const [routing, setRouting] = useState(!!api?.routing && !selection);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!api) { setRouting(false); return; }
    // Let a slow optional route hint fall back to the model's preferred account.
    const fallback = setTimeout(() => setRouting(false), 1000);
    let current = true,
      received = false;
    const unsubscribe = api.onRouting?.((next) => {
      if (!current) return;
      received = true;
      clearTimeout(fallback);
      setRoute(next);
      setRouting(false);
    });
    void api
      .routing?.()
      .then((next) => {
        if (current && !received) setRoute(next);
      })
      .catch(() => undefined)
      .finally(() => { clearTimeout(fallback); if (current) setRouting(false); });
    return () => {
      current = false;
      clearTimeout(fallback);
      unsubscribe?.();
    };
  }, [api]);
  useEffect(() => {
    if (!api || snapshot) return;
    let current = true;
    void api.snapshot().then(
      (value) => {
        if (current) setFallback(value);
      },
      () => {
        if (current) setFailed(true);
      },
    );
    return () => {
      current = false;
    };
  }, [api, snapshot, revision]);
  if (!snapshot && (!api || failed))
    return (
      <div className="usage-actions">
        <span role="alert">{t.error}</span>
        {api && (
          <button
            type="button"
            onClick={() => {
              setFailed(false);
              setRevision((n) => n + 1);
            }}
          >
            {t.retry}
          </button>
        )}
      </div>
    );
  if (!snapshot) return <UsageLoading label={t.loading} />;
  const keys = snapshot.accounts.filter((a) => a.authKind === 'api_key' && a.enabled);
  if (routing && keys.length > 1) return <UsageLoading label={t.loading} />;
  const preferred = preferredUsageKey(
    keys,
    route,
    modelReference(bridge.desktop.currentModel ?? '').providerId ?? '',
  );
  if (!preferred)
    return (
      <p className="usage-empty">
        {snapshot.accounts.some((a) => a.authKind === 'api_key') ? t.disabled : providerCopy(locale).noKeys}
      </p>
    );
  const key = keys.find((a) => a.accountId === selection) ?? preferred;
  const current = accountSessionUsage(bridge.cost?.by_account, key.providerId, key).current;
  const label = (a: typeof key) =>
    [...new Set([providerById(a.providerId)?.label ?? a.providerId, a.displayName])].join(' · ');
  const format = new Intl.NumberFormat(locale);
  const metrics = [
    [tr('su_calls'), format.format(current.requestCount)],
    [
      tr('su_input'),
      format.format(current.inputTokens + current.cacheReadTokens + current.cacheCreationTokens),
    ],
    [tr('su_output'), format.format(current.outputTokens + current.reasoningTokens)],
    [tr('su_estimated'), formatSessionUsd(current.nanoUsd)],
  ];
  return (
    <>
      <div className="usage-toolbar">
        <h2>{t.dateRange}</h2>
        {keys.length > 1 ? (
          <select
            aria-label={providerCopy(locale).api_key}
            value={key.accountId}
            onChange={(e) => {
              preferences.selection = e.target.value === preferred.accountId ? '' : e.target.value;
              setSelection(preferences.selection);
            }}
          >
            {keys.map((a) => (
              <option key={a.accountId} value={a.accountId}>
                {label(a)}
              </option>
            ))}
          </select>
        ) : (
          <strong>{label(key)}</strong>
        )}
      </div>
      {route?.status === 'selected' &&
        key.accountId === route.selectedAccountId &&
        key.identityGeneration === route.identityGeneration && (
          <p className="usage-note">{tr('provider_accounts_last_used', route.model, route.attempt)}</p>
        )}
      <DailyUsageChart
        key={JSON.stringify([snapshot.storeScope, key.accountId, key.identityGeneration])}
        locale={locale}
        account={{ scope: snapshot.storeScope, id: key.accountId, generation: key.identityGeneration }}
        preferences={preferences}
        read={api?.dailyUsage}
        subscribe={api?.onDailyUsageChanged}
      />
      <h3>{tr('su_session_usage')}</h3>
      <div className="usage-totals">
        {metrics.map(([name, value]) => (
          <span key={name}>
            {name}
            <strong>{bridge.cost?.by_account ? value : '—'}</strong>
          </span>
        ))}
      </div>
      <p className="usage-note">{tr('provider_accounts_session_usage_note')}</p>
    </>
  );
}

export function Usage({ bridge }: PageContentProps) {
  const uid = useAccountState().state?.user?.uid;
  return <UsageWorkspace key={uid ?? ''} uid={uid} bridge={bridge} />;
}

function UsageWorkspace({ bridge, uid }: Pick<PageContentProps, 'bridge'> & { uid?: string }) {
  const { locale } = useI18n(),
    theme = useT();
  // Retain display choices across tab changes, never a report or a live subscription.
  const preferences = useRef<UsagePreferences>({ selection: '' });
  const read = bridge.providerAccounts?.usage,
    sync = bridge.providerAccounts?.syncUsage;
  const load = useCallback(async () => {
    if (!read) throw new Error('Usage unavailable');
    return read();
  }, [read]);
  const style = {
    '--ink': theme.text,
    '--ink-2': theme.text3,
    '--surface': theme.windowBg,
    '--surface-2': theme.surfaceHover,
    '--line': theme.border,
    '--danger': theme.danger,
    containerType: 'inline-size',
    containerName: 'usage-pane',
  } as CSSProperties;
  return (
    <div style={style}>
      <UsageDashboard
        sessionKeys={<SessionKeys bridge={bridge} preferences={preferences.current} />}
        source="desktop"
        locale={locale}
        load={load}
        sync={uid && sync ? () => sync(uid) : undefined}
      />
    </div>
  );
}
