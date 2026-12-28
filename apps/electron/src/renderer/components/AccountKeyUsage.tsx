import { useEffect, useState } from 'react';
import { DAY_MS, usagePeriod, type ProviderDay } from '../../../../../packages/usage/model';
import { usageCopy } from '../../../../../packages/usage/strings';
import { formatSessionTokens, formatSessionUsd, type AccountUsageSlice } from '../../shared/accountUsage';
import type { ProviderAccountMetadata, ProviderAccountsApi } from '../../shared/providerAccounts';
import { currentLocale, tr } from '../i18n/locale';

export function AccountKeyUsage({ api, account, session, method, contact }: {
  method: string; contact?: string;
  api: ProviderAccountsApi; account: ProviderAccountMetadata; session?: AccountUsageSlice;
}) {
  const { accountId: id, identityGeneration: generation, credentialRef: { storeScope: scope } } = account;
  const { dailyUsage: read, onDailyUsageChanged: subscribe } = api;
  const [rows, setRows] = useState<ProviderDay[] | null>();
  const [revision, reload] = useState(0);
  const t = usageCopy(currentLocale());
  useEffect(() => subscribe?.(() => reload(n => n + 1)), [subscribe]);
  useEffect(() => {
    if (!read) return;
    let current = true;
    const timer = setTimeout(() => reload(n => n + 1), DAY_MS - Date.now() % DAY_MS + 50);
    void read({ id, generation, scope }).catch(() => null).then(value => {
      if (current) setRows(value);
    });
    return () => { current = false; clearTimeout(timer); };
  }, [read, id, generation, scope, revision]);

  const period = rows && usagePeriod(rows, '', 30, Date.now());
  const tokens = (period?.total.input ?? 0) + (period?.total.output ?? 0);
  const daily = !read || rows === null ? t.error : !period ? t.loading :
    [t.thirty, period.details.length ? formatSessionTokens(tokens) + ' ' + t.tokens : '—'].join(' · ');
  return <>
    <small className="session-usage" title={period && !period.details.length ? t.noDaily : t.localDaily}>
      {method}{contact && <> · <bdi>{contact}</bdi></>} · <span>{daily}</span>
    </small>
    {session && <small className="session-usage" title={tr('provider_accounts_session_usage_note')}>{tr('su_session_usage')} · {tr(
      'provider_accounts_session_usage_current', formatSessionTokens(session.inputTokens + session.cacheReadTokens + session.cacheCreationTokens),
      formatSessionTokens(session.outputTokens + session.reasoningTokens), formatSessionUsd(session.nanoUsd))}</small>}
  </>;
}
