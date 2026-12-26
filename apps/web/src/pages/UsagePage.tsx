import { useCallback, useEffect, useRef } from 'react';
import { requestDeadline } from '../utils/requestDeadline';
import type { User } from 'firebase/auth';
import '../../../../packages/usage/usage.css';
import { UsageDashboard } from '../../../../packages/usage/UsageDashboard';
import type { UsageReport, ProviderHistory, ReportQuery } from '../../../../packages/usage/model';
import { auth } from '../app/firebase';
import { useAuthUser } from '../app/useAuthUser';
import { SignInCard } from '../teams/SignInCard';
import { LLM_API_URL } from '../chat/agent/client';
import type { Locale } from '../utils/locale';

function SignedInUsage({ user, locale }: { user: User; locale: Locale }) {
  const lifetime = useRef(new AbortController());
  useEffect(() => {
    const current = lifetime.current;
    return () => { current.abort(); lifetime.current = new AbortController(); };
  }, [user]);
  const request = useCallback(
    (query?: ReportQuery) => requestDeadline(async signal => {
      const token = await user.getIdToken();
      signal.throwIfAborted();
      if (auth.currentUser?.uid !== user.uid) throw new Error('Account changed');
      const response = await fetch(LLM_API_URL + (query ? '/usage/query' : '/usage'), {
        method: query ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + token, ...(query ? { 'Content-Type': 'application/json' } : {}) },
        body: query ? JSON.stringify(query) : undefined,
        signal, cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
      });
      if (!response.ok || auth.currentUser?.uid !== user.uid) throw new Error('Usage unavailable');
      const data = await response.json();
      if (auth.currentUser?.uid !== user.uid) throw new Error('Account changed');
      return data;
    }, lifetime.current.signal),
    [user],
  );
  const load = useCallback((): Promise<UsageReport> => request(), [request]);
  const query = useCallback((input: ReportQuery): Promise<ProviderHistory> => request(input), [request]);
  return <UsageDashboard locale={locale} source="web" load={load} query={query} />;
}
export default function UsagePage({ locale }: { locale: Locale }) {
  const user = useAuthUser();
  if (user === undefined) return <p>{locale === 'zh' ? '正在读取账号…' : 'Loading account…'}</p>;
  if (!user)
    return (
      <SignInCard
        auth={auth}
        locale={locale}
        title={locale === 'zh' ? '登录灵犀' : 'Sign in to LingXi'}
        note={
          locale === 'zh'
            ? '登录后查看授权账户额度和 API Key 用量。'
            : 'Sign in to view your account limits and API key usage.'
        }
      />
    );
  return <SignedInUsage key={user.uid} user={user} locale={locale} />;
}
