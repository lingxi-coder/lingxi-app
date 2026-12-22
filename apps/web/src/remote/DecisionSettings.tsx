import { useEffect, useRef, useState } from 'react';
import { DECISION_MODEL_ID, type DecisionConfiguration, type DecisionMutation, type DecisionRemoteSettings } from './reuse';
import type { Locale } from '../utils/locale';
import { t } from './strings';
import type { ViewerConnection } from './viewerConnection';

type Request = { action: 'get' } | Omit<Extract<DecisionMutation, { action: 'save' }>, 'credential'> | Exclude<DecisionMutation, { action: 'save' | 'selectModel' }>;

export function DecisionSettings({ connection, locale }: { connection: Pick<ViewerConnection, 'request'>; locale: Locale }) {
  const [settings, setSettings] = useState<DecisionRemoteSettings>();
  const [selectedId, setSelectedId] = useState<string>();
  const [draft, setDraft] = useState<DecisionConfiguration>();
  const [apiKey, setApiKey] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [confirmRemoval, setConfirmRemoval] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const epoch = useRef(0);

  const read = async (request: Request, credential?: string): Promise<DecisionRemoteSettings> => {
    const result = await connection.request('decision.settings', { request_json: JSON.stringify(request), credential });
    return JSON.parse(result.snapshot_json) as DecisionRemoteSettings;
  };

  useEffect(() => {
    const current = ++epoch.current;
    setLoading(true);
    setError(false);
    void read({ action: 'get' }).then(next => {
      if (current !== epoch.current) return;
      const initial = next.snapshot.providers.find(provider => provider.id === next.snapshot.activeProviderId) ?? next.snapshot.providers[0];
      setSettings(next);
      setSelectedId(initial?.id);
      setDraft(initial?.configuration ?? next.presets?.openai);
      setApiKey('');
      setClearKey(false);
      setConfirmRemoval(false);
    }).catch(() => { if (current === epoch.current) setError(true); })
      .finally(() => { if (current === epoch.current) setLoading(false); });
    return () => { epoch.current++; };
  }, [connection, refresh]);

  const select = (id?: string) => {
    setSelectedId(id);
    setDraft(settings?.snapshot.providers.find(provider => provider.id === id)?.configuration ?? settings?.presets?.openai);
    setApiKey('');
    setClearKey(false);
    setConfirmRemoval(false);
    setError(false);
  };

  const mutate = async (request: Exclude<Request, { action: 'get' }>, credential?: string) => {
    if (loading) return;
    const current = ++epoch.current;
    setLoading(true);
    setError(false);
    try {
      const next = await read(request, credential);
      if (current !== epoch.current) return;
      const snapshot = next.snapshot;
      setSettings(previous => ({ ...previous, snapshot }));
      if (request.action === 'activate') return;
      const selection = request.action === 'save'
        ? snapshot.providers.find(provider => provider.id === request.providerId) ?? snapshot.providers[snapshot.providers.length - 1]
        : snapshot.providers.find(provider => provider.id === snapshot.activeProviderId) ?? snapshot.providers[0];
      setSelectedId(selection?.id);
      setDraft(selection?.configuration ?? settings?.presets?.openai);
      setApiKey('');
      setClearKey(false);
      setConfirmRemoval(false);
    } catch {
      if (current === epoch.current) setError(true);
    } finally {
      if (current === epoch.current) setLoading(false);
    }
  };

  const snapshot = settings?.snapshot;
  const globalActive = snapshot?.activeProviderId === DECISION_MODEL_ID;
  const selected = snapshot?.providers.find(provider => provider.id === selectedId);
  const active = selected && snapshot?.activeProviderId === selected.id;
  const canClearKey = selected?.credentialConfigured && !draft?.accountId &&
    selected.configuration.endpoint === draft?.endpoint && selected.configuration.protocol === draft?.protocol;
  const names = { openai: 'OpenAI Decisions', jev: 'Jev · TypeSafe', custom: t(locale, 'decisionCustom') };

  return <section className="rc-panel">
    <h2>Decision</h2>
    {error && <p className="rc-danger" role="alert">{t(locale, 'decisionError')}</p>}
    <div className="rc-actions">
      <button type="button" className="control-chip" disabled={loading} onClick={() => setRefresh(value => value + 1)}>{t(locale, 'appsRefresh')}</button>
      {selected && <button type="button" className="control-chip" disabled={loading} onClick={() => select()}>{t(locale, 'decisionAdd')}</button>}
    </div>
    {!snapshot && loading && <p role="status">{t(locale, 'loading')}</p>}
    {settings && snapshot && draft && <>
      <ul className="rc-list">
        {snapshot.modelBinding && <li>
          <span>{snapshot.modelBinding.profileId} · {snapshot.modelBinding.model}{globalActive && <> · {t(locale, 'decisionActive')}</>}</span>
          <button type="button" className="control-chip" disabled={loading}
            onClick={() => void mutate({ action: 'activate', revision: snapshot.revision, providerId: globalActive ? null : DECISION_MODEL_ID })}>
            {t(locale, globalActive ? 'decisionDisable' : 'decisionActivate')}
          </button>
        </li>}
        {snapshot.providers.map(provider => <li key={provider.id}>
          <button type="button" className="control-chip rc-decision-provider" aria-pressed={provider.id === selectedId} disabled={loading} onClick={() => { if (provider.id !== selectedId) select(provider.id); }}>
            {provider.configuration.name || names[provider.configuration.source]} · {provider.configuration.model}
            {provider.id === snapshot.activeProviderId && <> · {t(locale, 'decisionActive')}</>}
          </button>
        </li>)}
      </ul>
      {!selected && <h3>{t(locale, 'decisionAdd')}</h3>}
      <form className="rc-form" aria-label={t(locale, selected ? 'decisionConfiguration' : 'decisionAdd')} method="post" onSubmit={event => {
        event.preventDefault();
        void mutate({ action: 'save', revision: snapshot.revision, providerId: selected?.id, configuration: draft }, canClearKey && clearKey ? '' : apiKey || undefined);
      }}>
        <fieldset className="rc-form rc-decision-fields" disabled={loading}>
          <label>{t(locale, 'decisionName')}<input name="name" maxLength={128} value={draft.name ?? ''} onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
          <label>{t(locale, 'decisionService')}
            <select name="service" value={draft.source} onChange={e => {
              const preset = settings.presets?.[e.target.value as DecisionConfiguration['source']];
              if (preset) setDraft({ ...preset, name: draft.name });
              setApiKey('');
              setClearKey(false);
            }}>
              <option value="openai">{names.openai}</option><option value="jev">{names.jev}</option><option value="custom">{names.custom}</option>
            </select>
          </label>
          <label>{t(locale, 'decisionModel')}<input name="model" required maxLength={256} spellCheck={false} value={draft.model} onChange={e => setDraft({ ...draft, model: e.target.value })} /></label>
          {draft.source === 'custom' && <label>{t(locale, 'decisionProtocol')}
            <select name="protocol" value={draft.protocol} onChange={e => { setDraft({ ...draft, protocol: e.target.value as DecisionConfiguration['protocol'] }); setClearKey(false); }}>
              <option value="openai_decisions">OpenAI Decisions</option><option value="typesafe_systemone">TypeSafe System One</option>
            </select>
          </label>}
          <label>{t(locale, 'decisionEndpoint')}<input name="endpoint" type="url" maxLength={2048} readOnly={draft.source !== 'custom'} required value={draft.endpoint} onChange={e => { setDraft({ ...draft, endpoint: e.target.value }); setClearKey(false); }} /></label>
          {draft.source === 'openai' && (draft.accountId || settings.accounts?.length) ? <label>{t(locale, 'decisionAccount')}
            <select name="account" value={draft.accountId ?? ''} onChange={e => { setDraft({ ...draft, accountId: e.target.value || undefined }); setApiKey(''); setClearKey(false); }}>
              <option value="">{t(locale, 'decisionSeparateKey')}</option>
              {draft.accountId && !settings.accounts?.some(account => account.accountId === draft.accountId) && <option value={draft.accountId}>{t(locale, 'decisionAccountUnavailable')}</option>}
              {settings.accounts?.map(account => <option key={account.accountId} value={account.accountId}>{account.displayName}</option>)}
            </select>
          </label> : null}
          {!draft.accountId && <>
            <label>API Key<input type="password" autoComplete="new-password" maxLength={16384} value={apiKey} onChange={e => { setApiKey(e.target.value); setClearKey(false); }} /></label>
            {canClearKey && <label className="rc-decision-check"><input type="checkbox" checked={clearKey} onChange={e => { setClearKey(e.target.checked); setApiKey(''); }} />{t(locale, 'decisionClearKey')}</label>}
          </>}
        </fieldset>
        <div className="rc-actions">
          {selected && <button type="button" className="control-chip" disabled={loading} onClick={() => void mutate({ action: 'activate', revision: snapshot.revision, providerId: active ? null : selected.id })}>{t(locale, active ? 'decisionDisable' : 'decisionActivate')}</button>}
          {selected && !confirmRemoval && <button type="button" className="control-chip" disabled={loading} onClick={() => setConfirmRemoval(true)}>{t(locale, 'decisionRemove')}</button>}
          <button type="submit" className="button" disabled={loading}>{t(locale, 'decisionSave')}</button>
        </div>
        {selected && confirmRemoval && <div role="group" aria-label={t(locale, 'decisionRemove')}>
          <p>{t(locale, 'decisionRemoveHelp')}</p>
          <div className="rc-actions">
            <button type="button" className="control-chip" disabled={loading} onClick={() => setConfirmRemoval(false)}>{t(locale, 'cancel')}</button>
            <button type="button" className="control-chip" disabled={loading} onClick={() => void mutate({ action: 'remove', revision: snapshot.revision, providerId: selected.id })}>{t(locale, 'decisionRemove')}</button>
          </div>
        </div>}
      </form>
    </>}
  </section>;
}
