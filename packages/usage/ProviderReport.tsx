import { useState, type FormEvent } from 'react';
import { providerCopy } from './providerCopy';
import { usageCopy } from './strings';
import type { ProviderHistory, ReportQuery, ReportState, UsageProvider } from './model';

export type QueryHistory = (request: ReportQuery) => Promise<ProviderHistory>;

export function ProviderReport({
  provider,
  locale,
  query,
  received,
}: {
  provider: UsageProvider;
  locale: string;
  query?: QueryHistory;
  received(history: ProviderHistory): void;
}) {
  const t = providerCopy(locale),
    common = usageCopy(locale);
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<Exclude<ReportState, 'available'> | null>(null);
  const { reporting, history } = provider;
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!query || pending || !reporting) return;
    const form = event.currentTarget,
      values = new FormData(form);
    const id = String(values.get('scope') ?? '').trim();
    const request = {
      provider: provider.id,
      managementCredential: String(values.get('credential') ?? '').trim(),
      ...(id ? (reporting === 'monitoring' ? { projectId: id } : { apiKeyId: id }) : {}),
    };
    form.reset();
    setError(null);
    setPending(true);
    try {
      const result = await query(request);
      if (result.state === 'available') {
        received(result);
        setEditing(false);
      } else setError(result.state);
    } catch {
      setError('failed');
    } finally {
      setPending(false);
    }
  };
  const current = history?.state === 'available';
  const state = reporting ? 'credential_required' : 'unsupported';
  const observed = current
    ? new Intl.DateTimeFormat(locale, {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      }).format(history.observedAt)
    : '';
  return (
    <div className="usage-provider">
      <div className="usage-provider-line">
        <div>
          <strong>{provider.name}</strong>{' '}
          <span className="usage-note">
            {current && history.scope
              ? [t[history.scope], history.scopeId, common.updated + ' ' + observed].filter(Boolean).join(' · ')
              : provider.disabled
                ? common.disabled
                : t[state]}
          </span>
        </div>
        {reporting && query && !editing && (
          <button
            type="button"
            onClick={() => {
              setEditing(true);
              setError(null);
            }}
          >
            {current ? t.update : t.get}
          </button>
        )}
      </div>
      {editing && reporting && (
        <form className="usage-credential" onSubmit={submit} autoComplete="off">
          <label>
            {t[reporting]}
            <input
              name="credential"
              type="password"
              required
              maxLength={8192}
              autoComplete="off"
              spellCheck={false}
              disabled={pending}
            />
          </label>
          <label>
            {reporting === 'monitoring' ? t.projectId : t.keyId}
            <input
              name="scope"
              type="text"
              defaultValue={history?.scopeId ?? ''}
              required={reporting === 'monitoring'}
              maxLength={200}
              autoComplete="off"
              spellCheck={false}
              disabled={pending}
            />
          </label>
          <small className="usage-note">{t.privateNote}</small>
          {error && (
            <span className="usage-note" role="alert">
              {t[error]}
            </span>
          )}
          <div className="usage-actions">
            <button type="submit" disabled={pending}>
              {pending ? common.loading : t.get}
            </button>
            <button type="button" disabled={pending} onClick={() => setEditing(false)}>
              {t.cancel}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
