import './Decision.css';
import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react';
import { desktopHost } from '../../../bridge/bridgeConnection';
import { useI18n } from '../../../i18n/useI18n';
import { useT } from '../../../theme/ThemeContext';
import { Card } from '../rows';
import { Toggle } from '../primitives';
import { ProviderBrandIcon } from './ProviderBrandIcon';
import type { PageContentProps } from '../SettingsScreen';
import { modelReference } from '../../../bridge/modelCatalog';
import { decisionModelChoices, decisionProviderLabels } from '../../../../shared/decisionModels';
import { DECISION_MODEL_ID, decisionPresets } from '../../../../shared/decision';
import type { DecisionModelBinding, DecisionConfiguration, DecisionInput, DecisionMutation, DecisionQuestion, DecisionResult, DecisionSnapshot } from '../../../../shared/decision';
import type { ProviderAccountSnapshot } from '../../../../shared/providerAccounts';
import { assertDecisionImageSelectionBudget, assertDecisionInputBudget } from '../../../../shared/decisionInputBudget';

type QuestionDraft = { id: string; type: DecisionQuestion['type']; instructions: string; criteria: string };
export function buildDecisionInput(state: string, json: boolean, questions: QuestionDraft[]): DecisionInput {
  const result: Record<string, DecisionQuestion> = Object.create(null);
  for (const q of questions) {
    if (!q.id.trim() || Object.prototype.hasOwnProperty.call(result, q.id) || !q.instructions.trim()) throw new Error('Questions need unique names and instructions');
    if (q.type === 'binary') result[q.id] = { type: 'binary', instructions: q.instructions };
    else if (q.type === 'score') result[q.id] = { type: 'score', instructions: q.instructions, levels: q.criteria.split('\n').map(v => v.trim()).filter(Boolean) };
    else {
      const options: Record<string, string> = Object.create(null);
      for (const line of q.criteria.split('\n').filter(v => v.trim())) {
        const at = line.indexOf('='); const key = (at < 0 ? line : line.slice(0, at)).trim();
        if (!key || Object.prototype.hasOwnProperty.call(options, key)) throw new Error('Choice IDs must be nonempty and unique');
        options[key] = (at < 0 ? line : line.slice(at + 1)).trim();
      }
      result[q.id] = { type: 'choice', instructions: q.instructions, options };
    }
  }
  return { state: json ? JSON.parse(state) : state, questions: result };
}
function initialSelection(snapshot: DecisionSnapshot) {
  return snapshot.activeProviderId ?? (snapshot.modelBinding ? DECISION_MODEL_ID : snapshot.providers[0]?.id ?? DECISION_MODEL_ID);
}

export function Decision({ bridge, onNavigate }: Pick<PageContentProps, 'bridge' | 'onNavigate'>) {
  const { tr } = useI18n(); const t = useT();
  const id = useId();
  const [snapshot, setSnapshot] = useState<DecisionSnapshot | null>(null);
  const [revision, setRevision] = useState('initial');
  const [selectedId, setSelectedId] = useState<string | null>(DECISION_MODEL_ID);
  const [binding, setBinding] = useState<DecisionModelBinding>();
  const [directory, setDirectory] = useState<ProviderAccountSnapshot | undefined>(bridge.bootstrap?.providerAccountSnapshot);
  const [directoryError, setDirectoryError] = useState(false);
  const [settingsError, setSettingsError] = useState(false);
  const accountLoad = useRef(0);
  const settingsLoad = useRef(0);
  const currentModel = modelReference(bridge.desktop.currentModel ?? '');
  const accountError = directoryError || settingsError || !!bridge.providerSettingsError;
  const choices = useMemo(() => !accountError && directory && bridge.providerSettings
    ? decisionModelChoices(directory, bridge.providerSettings) : [], [directory, bridge.providerSettings, accountError]);
  const accountName = (row: typeof choices[number]) => {
    const name = row.account.displayName;
    const duplicate = choices.some(other => other !== row && row.label === other.label && name === other.account.displayName);
    return duplicate ? name + ' · ' + row.account.accountId.slice(-8) : name;
  };
  const [confirmRemoval, setConfirmRemoval] = useState(false);
  const [draft, setDraft] = useState<DecisionConfiguration>(decisionPresets.jev);
  const nativeAccounts = choices.filter(row => row.account.executionBindingId === 'openai')
    .map(row => ({ accountId: row.account.accountId, displayName: accountName(row) }));
  const [key, setKey] = useState(''); const [clearKey, setClearKey] = useState(false);
  const [saving, setSaving] = useState(false); const [running, setRunning] = useState(false);
  const [serviceError, setServiceError] = useState('');
  const [testError, setTestError] = useState('');
  const [result, setResult] = useState<DecisionResult | null>(null);
  const [images, setImages] = useState<Array<{ name: string; data_url: string }>>([]);
  const [readingImages, setReadingImages] = useState(false);
  const [state, setState] = useState(''); const [json, setJson] = useState(false);
  const [questions, setQuestions] = useState<QuestionDraft[]>([{ id: 'answer', type: 'binary', instructions: '', criteria: '' }]);
  const alive = useRef(false); const operation = useRef<string | null>(null); const busy = useRef(false);
  const imageSelection = useRef<AbortController | null>(null);

  const resultJson = useMemo(() => result ? JSON.stringify(result, null, 2) : '', [result]);
  const selectProvider = (next: DecisionSnapshot, providerId: string | null) => {
    const provider = next.providers.find(entry => entry.id === providerId);
    setRevision(next.revision);
    setSelectedId(providerId);
    setBinding(next.modelBinding);
    const config = provider?.configuration ?? decisionPresets.jev;
    setDraft(config.source === 'openai' ? { ...config, model: decisionPresets.openai.model } : config);
    setKey('');
    setClearKey(false);
    setConfirmRemoval(false);
    setServiceError('');
    setTestError('');
    setResult(null);
  };
  const refreshAccounts = async () => {
    const generation = ++accountLoad.current;
    try {
      const next = await bridge.providerAccounts?.snapshot();
      if (alive.current && generation === accountLoad.current) {
        setDirectory(next);
        setDirectoryError(!next);
      }
    } catch {
      if (alive.current && generation === accountLoad.current) { setDirectory(undefined); setDirectoryError(true); }
    }
  };
  const refreshProviders = () => {
    void refreshAccounts();
    const generation = accountLoad.current;
    void bridge.reloadProviderSettings?.().then(
      () => { if (alive.current && generation === accountLoad.current) setSettingsError(false); },
      () => { if (alive.current && generation === accountLoad.current) setSettingsError(true); },
    );
  };
  const reload = async () => {
    const generation = ++settingsLoad.current;
    try {
      const next = await desktopHost()?.decision?.snapshot();
      if (alive.current && generation === settingsLoad.current && next) {
        setSnapshot(next);
        selectProvider(next, initialSelection(next));
      }
    } catch (e) {
      if (alive.current && generation === settingsLoad.current) setServiceError(e instanceof Error ? e.message : String(e));
    }
  };
  useEffect(() => {
    alive.current = true;
    const api = desktopHost()?.decision;
    void reload();
    const off = api?.onChanged(next => {
      if (!alive.current) return;
      ++settingsLoad.current;
      setSnapshot(next);
      setResult(null);
      setTestError('');
      if (operation.current) {
        void api.cancel(operation.current);
        operation.current = null;
        setRunning(false);
      }
    });
    return () => {
      alive.current = false;
      ++settingsLoad.current;
      imageSelection.current?.abort();
      off?.();
      if (operation.current) void api?.cancel(operation.current);
    };
  }, []);
  useEffect(() => {
    void refreshAccounts();
    window.addEventListener('focus', refreshProviders);
    return () => { ++accountLoad.current; window.removeEventListener('focus', refreshProviders); };
  }, [bridge.providerAccounts, bridge.reloadProviderSettings]);
  // Reading the directory also publishes it to bootstrap. Consume that update
  // without starting a second read, including when another window changes it.
  useEffect(() => {
    const next = bridge.bootstrap?.providerAccountSnapshot;
    if (next) {
      setDirectory(next);
      setDirectoryError(false);
    }
  }, [bridge.bootstrap?.providerAccountSnapshot]);
  const mutate = async (command: DecisionMutation) => {
    const api = desktopHost()?.decision;
    if (!api || !snapshot || busy.current || operation.current) return;
    busy.current = true;
    setSaving(true);
    setServiceError('');
    try {
      const next = await api.mutate(command);
      if (!alive.current) return;
      setSnapshot(next);
      const nextSelectedId = command.action === 'remove'
        ? initialSelection(next)
        : command.action === 'save' && !selectedId ? next.providers.at(-1)?.id ?? null : selectedId;
      if (command.action === 'activate') {
        // Keep edits when the user changes which saved provider is active.
        setRevision(next.revision);
      } else {
        selectProvider(next, nextSelectedId);
      }
    } catch (e) {
      if (alive.current) setServiceError(e instanceof Error ? e.message : String(e));
    } finally {
      busy.current = false;
      if (alive.current) setSaving(false);
    }
  };
  const evaluate = async () => {
    const api = desktopHost()?.decision;
    if (!api || !canTest || overLimit || !selectedId || operation.current || busy.current || imageSelection.current) return;
    const id = crypto.randomUUID(); operation.current = id; setRunning(true); setTestError(''); setResult(null);
    try {
      const input = { ...buildDecisionInput(state, json, questions), images: images.map(({ data_url }) => ({ data_url })) };
      assertDecisionInputBudget(input);
      const next = await api.evaluate(id, input, selectedId, revision);
      if (alive.current && operation.current === id) setResult(next);
    }
    catch (e) { if (alive.current && operation.current === id) setTestError(e instanceof Error ? e.message : String(e)); }
    finally { if (operation.current === id) { operation.current = null; if (alive.current) setRunning(false); } }
  };
  const chooseImages = async (files: FileList | null) => {
    imageSelection.current?.abort();
    const selection = new AbortController(); imageSelection.current = selection;
    setReadingImages(true);
    setImages([]);
    try {
      const selected = Array.from(files ?? []);
      if (selected.length > imageLimit) throw new Error(tr('decision_image_limit', imageLimit));
      let input: { state: unknown; questions: unknown };
      try { input = buildDecisionInput(state, json, questions); }
      catch { input = { state, questions }; } // Image selection also works while the form is incomplete.
      assertDecisionImageSelectionBudget(selected, input);
      const next = await Promise.all(selected.map(file => new Promise<{ name: string; data_url: string }>((resolve, reject) => {
        const reader = new FileReader();
        const cleanup = () => { selection.signal.removeEventListener('abort', cancel); reader.onload = null; reader.onerror = null; reader.onabort = null; };
        const cancel = () => { reader.abort(); cleanup(); reject(new Error('Image selection cancelled')); };
        reader.onload = () => { cleanup(); resolve({ name: file.name, data_url: String(reader.result) }); };
        reader.onerror = () => { cleanup(); reject(new Error('Could not read image')); };
        reader.onabort = () => { cleanup(); reject(new Error('Image selection cancelled')); };
        selection.signal.addEventListener('abort', cancel, { once: true });
        if (selection.signal.aborted) { cancel(); return; }
        try { reader.readAsDataURL(file); } catch (error) { cleanup(); reject(error); }
      })));
      if (alive.current && imageSelection.current === selection && !selection.signal.aborted) { setImages(next); setTestError(''); }
    } catch (e) {
      const report = !selection.signal.aborted;
      selection.abort();
      if (alive.current && imageSelection.current === selection && report) setTestError(e instanceof Error ? e.message : String(e));
    } finally {
      if (imageSelection.current === selection) {
        imageSelection.current = null;
        if (alive.current) setReadingImages(false);
      }
    }
  };
  const clearImages = () => { imageSelection.current?.abort(); imageSelection.current = null; setReadingImages(false); setImages([]); };
  const updateQuestion = (index: number, patch: Partial<QuestionDraft>) => setQuestions(current => current.map((q, i) => i === index ? { ...q, ...patch } : q));
  const selected = snapshot?.providers.find(provider => provider.id === selectedId);
  const saved = selected?.configuration;
  const savedKey = (selected?.credentialConfigured || selected?.credentialUnavailable) &&
    saved?.endpoint === draft.endpoint && saved?.protocol === draft.protocol;
  const showKeyHint = (savedKey && !clearKey && !key) || draft.source === 'custom';
  const sourceName = { openai: 'OpenAI Decisions', jev: 'Jev · TypeSafe', custom: tr('decision_custom') };
  const global = selectedId === DECISION_MODEL_ID;
  const preferred = choices.find(row => row.account.executionBindingId === currentModel.providerId) ?? choices[0];
  const choice = binding ? choices.find(row => row.account.accountId === binding.accountId &&
    row.account.executionBindingId === binding.profileId && row.resourceId === binding.resourceId) : preferred;
  const model = binding?.model ?? (choice?.models.includes(currentModel.requestModel) ? currentModel.requestModel : choice?.models[0]);
  const available = !!choice && !!model && choice.models.includes(model);
  const loading = !snapshot || ((!directory || !bridge.providerSettings) && !accountError);
  const stored = snapshot?.modelBinding;
  const matchesStored = !!stored && choice?.account.accountId === stored.accountId &&
    choice.account.executionBindingId === stored.profileId && choice.resourceId === stored.resourceId && model === stored.model;
  const enabled = !!snapshot?.activeProviderId;
  const active = enabled && selectedId === snapshot?.activeProviderId && (!global || matchesStored);
  const activeService = snapshot?.providers.find(row => row.id === snapshot.activeProviderId)?.configuration;
  const activeChoice = choices.find(row => row.account.accountId === stored?.accountId && row.resourceId === stored?.resourceId);
  const activeLabel = activeService ? [activeService.name || sourceName[activeService.source], activeService.model]
    : [activeChoice?.label || stored?.profileId, activeChoice && accountName(activeChoice), stored?.model];
  const locked = saving || running;

  const serviceTitle = `${id}-service`;
  const testTitle = `${id}-test`;
  const keyHint = `${id}-key-hint`;
  const attachmentList = `${id}-attachments`;
  const conflict = !!snapshot && snapshot.revision !== revision;
  const ready = !selected?.credentialUnavailable && (saved?.source === 'custom' || (saved?.accountId
    ? nativeAccounts.some(a => a.accountId === saved.accountId) : selected?.credentialConfigured));
  const dirty = !!saved && (!!key || clearKey || draft.endpoint !== saved.endpoint || draft.model !== saved.model ||
    draft.accountId !== saved.accountId || draft.protocol !== saved.protocol || draft.source !== saved.source || (draft.name ?? '') !== (saved.name ?? ''));
  const canEnable = global ? available : !dirty && !!ready && (saved?.source !== 'openai' || saved.model === decisionPresets.openai.model);
  const canTest = !conflict && canEnable && (!global || matchesStored);
  const bailian = global && choice?.protocol === 'dashscope_systemone';
  const testLimit = bailian ? 16 : 400;
  const imageLimit = bailian ? 4 : 8;
  const overLimit = questions.length > testLimit || images.length > imageLimit;
  const bindingFor = (row: typeof choices[number], model: string): DecisionModelBinding => ({
    profileId: row.account.executionBindingId, accountId: row.account.accountId, model,
    ...(row.resourceId && {resourceId: row.resourceId}),
  });
  const apply = () => {
    if (global && choice && model && available) {
      void mutate({ action: 'selectModel', revision, binding: bindingFor(choice, model) });
    } else if (selected) {
      void mutate({ action: 'activate', revision, providerId: selected.id });
    }
  };
  const changeProvider = (value: string) => {
    if (!snapshot) return;
    if (value.startsWith('account/')) {
      const row = choices.find(entry => entry.account.accountId === value.slice('account/'.length));
      if (!row) return;
      selectProvider(snapshot, DECISION_MODEL_ID);
      const preferredModel = stored?.accountId === row.account.accountId ? stored.model : currentModel.requestModel;
      setBinding(bindingFor(row, row.models.includes(preferredModel) ? preferredModel : row.models[0]));
    } else {
      selectProvider(snapshot, value || null);
    }
  };

  return (
    <article className="decision-settings" style={{
      '--decision-accent': t.accent,
      '--decision-active': t.accent2,
      '--decision-text': t.text,
      '--decision-secondary': t.text3,
      '--decision-border': t.border,
      '--decision-border-strong': t.borderStrong,
      '--decision-on-accent': t.dark ? '#101010' : '#fff',
      '--decision-surface': t.surface,
      '--decision-hover': t.surfaceHover,
      '--decision-danger': t.danger,
      '--decision-color-scheme': t.dark ? 'dark' : 'light',
    } as CSSProperties}>
      <Card>
        <div className="decision-row decision-enable">
          <div>
            <h2>{tr('decision_enable')}</h2>
            <p className="decision-hint" id={`${id}-description`} role="status">
              {saving ? tr('decision_saving') : enabled && !active
                ? [tr('decision_active_provider'), ...activeLabel].filter(Boolean).join(' · ') : tr('decision_description')}
            </p>
          </div>
          <Toggle label={tr('decision_enable')} describedBy={`${id}-description`} value={enabled}
            disabled={locked || conflict || !snapshot || (!enabled && !canEnable)}
            onChange={value => value ? apply() : void mutate({ action: 'activate', revision, providerId: null })} />
        </div>
        {loading && !serviceError ? (
          <p className="decision-provider-empty" role="status">{tr('decision_loading')}</p>
        ) : <>
          {(choices.length > 0 || !!binding || !!snapshot?.providers.length || !global) && (
            <label className="decision-row">
              <span>{tr('decision_provider')}</span>
              <span className="decision-picker">
                {global && choice && <ProviderBrandIcon provider={{ id: choice.account.providerId, label: choice.label }} className="decision-brand" />}
                <select name="provider" disabled={locked || conflict}
                  value={global ? choice ? `account/${choice.account.accountId}` : 'missing' : selectedId ?? ''}
                  onChange={e => changeProvider(e.target.value)}>
                  {global && !choice && <option value="missing" disabled>{binding ? `${binding.profileId} · ${binding.model}` : tr('decision_unconfigured')}</option>}
                  {choices.map(row => (
                    <option key={row.account.accountId} value={`account/${row.account.accountId}`}>
                      {[row.label !== row.account.displayName && row.label, accountName(row), row.resourceId?.split(':')[1]].filter(Boolean).join(' · ')}
                    </option>
                  ))}
                  <optgroup label={tr('decision_dedicated')}>
                    {snapshot?.providers.map(({ id, configuration }) => <option key={id} value={id}>
                      {configuration.name || sourceName[configuration.source]} · {configuration.model}
                    </option>)}
                    <option value="">{tr('decision_new_dedicated')}</option>
                  </optgroup>
                </select>
              </span>
            </label>
          )}
          {global && choice && <label className="decision-row">
            <span>{tr('decision_model')}</span>
            <span className="decision-picker">
              {choice.models.length === 1 && available ? <span className="decision-fixed-model">{model}</span> :
              <select name="globalModel" disabled={locked || conflict} value={model}
                onChange={e => {
                  setBinding(bindingFor(choice, e.target.value));
                  setTestError(''); setServiceError(''); setResult(null);
                }}>
                {!available && <option disabled value={model}>{model}</option>}
                {choice.models.map(value => <option key={value} value={value}>{value}</option>)}
              </select>}
            </span>
          </label>}
          {global && !available && <p className="decision-provider-empty" role="status">
            {accountError ? tr('decision_accounts_error') : binding ? tr('decision_unavailable')
              : tr('decision_no_accounts', decisionProviderLabels(bridge.providerSettings ?? {}).join(' · '))}
          </p>}
          <div className="decision-row decision-management">
            <button type="button" className="decision-link" onClick={() => onNavigate(global && choice?.custom ? 'custom-providers' : 'provider-credentials')}>{tr('decision_manage')}</button>
            {global && !choice && !snapshot?.providers.length && <button type="button" className="decision-link" disabled={locked || conflict}
              onClick={() => changeProvider('')}>{tr('decision_new_dedicated')}</button>}
            {accountError && <button type="button" onClick={refreshProviders}>{tr('decision_reload')}</button>}
            {enabled && !active && canEnable && <button type="button" disabled={locked || conflict} className="decision-primary"
              onClick={apply}>{tr('decision_apply')}</button>}
          </div>
        </>}
        {(serviceError || conflict) && <div className="decision-row decision-warning">
          <p role="alert">{conflict ? tr('decision_conflict') : serviceError}</p>
          <button type="button" disabled={locked} onClick={() => { void reload(); refreshProviders(); }}>{tr('decision_reload')}</button>
        </div>}
      </Card>
      {!global && <Card>
        <details key={selectedId ?? 'new'} className="decision-disclosure" open={!selectedId || !canEnable}>
          <summary id={serviceTitle}>
            <span>{tr(selectedId ? 'decision_edit_provider' : 'decision_new_provider')}</span>
            <span className="decision-hint">{sourceName[draft.source]}</span>
          </summary>
          <form method="post" aria-labelledby={serviceTitle} onSubmit={e => {
            e.preventDefault();
            void mutate({ action: 'save', revision, providerId: selectedId ?? undefined, configuration: draft,
              credential: savedKey && clearKey ? '' : key || undefined });
          }}>
            <fieldset className="decision-service-fields" disabled={locked || conflict || !snapshot}>
              <legend className="decision-visually-hidden">{tr(selectedId ? 'decision_edit_provider' : 'decision_new_provider')}</legend>
              <label>{tr('decision_service_name')}
                <input name="serviceName" value={draft.name ?? ''} maxLength={128} onChange={e => setDraft({ ...draft, name: e.target.value })} />
              </label>
              <div className="decision-pair">
                <label>{tr('decision_backend')}
                  <select name="service" value={draft.source} onChange={e => {
                    const preset = decisionPresets[e.target.value as DecisionConfiguration['source']];
                    setDraft({ ...preset, name: draft.name, accountId: preset.source === 'openai' ? nativeAccounts[0]?.accountId : undefined });
                    setKey(''); setClearKey(false);
                  }}>
                    {saved?.source === 'openai' && <option value="openai">{sourceName.openai}</option>}
                    <option value="jev">{sourceName.jev}</option>
                    <option value="custom">{sourceName.custom}</option>
                  </select>
                </label>
                <label>{tr('decision_model')}
                  <input name="model" required spellCheck={false} autoCapitalize="none" value={draft.model} readOnly={draft.source === 'openai'} onChange={e => setDraft({ ...draft, model: e.target.value })} />
                </label>
              </div>
              {draft.source === 'custom' && (
                <label>{tr('decision_protocol')}
                  <select name="protocol" value={draft.protocol} onChange={e => { setDraft({ ...draft, protocol: e.target.value as DecisionConfiguration['protocol'] }); setKey(''); setClearKey(false); }}>
                    <option value="openai_decisions">OpenAI Decisions</option>
                    <option value="typesafe_systemone">TypeSafe System One</option>
                  </select>
                </label>
              )}
              <label>{tr('decision_endpoint')}
                <input name="endpoint" required inputMode="url" spellCheck={false} autoCapitalize="none" value={draft.endpoint} readOnly={draft.source !== 'custom'} onChange={e => { setDraft({ ...draft, endpoint: e.target.value }); setKey(''); setClearKey(false); }} />
              </label>
              <div className="decision-auth decision-pair">
                {draft.source === 'openai' && (
                  <label>{tr('decision_account')}
                    <select name="account" value={draft.accountId ?? ''} onChange={e => { setDraft({ ...draft, accountId: e.target.value || undefined }); setKey(''); setClearKey(false); }}>
                      <option value="">{tr('decision_separate_key')}</option>
                      {draft.accountId && !nativeAccounts.some(a => a.accountId === draft.accountId) &&
                        <option value={draft.accountId} disabled>{tr('decision_unavailable')}</option>}
                      {nativeAccounts.map(a => (
                        <option key={a.accountId} value={a.accountId}>{a.displayName}</option>
                      ))}
                    </select>
                  </label>
                )}
                {!draft.accountId && (
                  <div className="decision-key">
                    <label>{tr('decision_api_key')}
                      <input type="password" autoComplete="new-password" required={draft.source !== 'custom' && !savedKey} value={key} aria-describedby={showKeyHint ? keyHint : undefined} onChange={e => { setKey(e.target.value); setClearKey(false); }} />
                    </label>
                    {savedKey && !clearKey && !key ? <p id={keyHint} className="decision-hint">{tr(selected?.credentialUnavailable ? 'decision_key_unavailable' : 'decision_key_saved')}</p>
                      : draft.source === 'custom' ? <p id={keyHint} className="decision-hint">{tr('decision_key_optional')}</p> : null}
                    {savedKey && (
                      <label className="decision-check">
                        <input type="checkbox" name="clearKey" checked={clearKey} onChange={e => { setClearKey(e.target.checked); setKey(''); }} />
                        {tr('decision_clear_key')}
                      </label>
                    )}
                  </div>
                )}
              </div>
            </fieldset>
            {confirmRemoval && selected && (
              <div className="decision-removal">
                <p>{tr('decision_remove_provider_confirm')}</p>
                <div className="decision-actions">
                  <button type="button" disabled={locked} onClick={() => setConfirmRemoval(false)}>{tr('decision_cancel')}</button>
                  <button type="button" className="decision-danger" disabled={locked} onClick={() => void mutate({ action: 'remove', revision, providerId: selected.id })}>{tr('decision_remove_provider')}</button>
                </div>
              </div>
            )}
            <div className="decision-footer">
              {selected && !confirmRemoval && <button type="button" disabled={locked || conflict} onClick={() => setConfirmRemoval(true)}>{tr('decision_remove_provider')}</button>}
              {!selected && <button type="button" className="decision-link" disabled={locked || conflict}
                onClick={() => snapshot && selectProvider(snapshot, DECISION_MODEL_ID)}>{tr('decision_use_global')}</button>}
              <div className="decision-actions">
                <button className="decision-primary" type="submit" disabled={locked || conflict || !snapshot}>{tr(saving ? 'decision_saving' : 'decision_save')}</button>
              </div>
            </div>
          </form>
        </details>
      </Card>}

      <Card>
        <details className="decision-disclosure decision-test">
          <summary id={testTitle}>
            <span>{tr('decision_test')}</span>
            <span className="decision-hint">{canTest ? (global && model ? model : saved?.model) : tr(dirty ? 'decision_save_changes' : 'decision_save_before_test')}</span>
          </summary>
          <form method="post" aria-labelledby={testTitle} onSubmit={e => { e.preventDefault(); void evaluate(); }}>
            <div className="decision-test-fields">
              <p className="decision-hint">{tr('decision_test_hint')}</p>
              {testLimit < 400 && <p className="decision-hint">{tr('decision_question_limit', testLimit)}</p>}
              {bailian && <p className="decision-hint">{tr('decision_image_limit', imageLimit)}</p>}
              <div className="decision-evidence">
                <label htmlFor={`${id}-evidence`}>{tr('decision_input')}</label>
                <label className="decision-check">
                  <input type="checkbox" name="json" checked={json} onChange={e => setJson(e.target.checked)} />
                  JSON
                </label>
                <textarea id={`${id}-evidence`} name="evidence" rows={3} spellCheck={!json} value={state} onChange={e => setState(e.target.value)} />
              </div>
              <label>{tr('decision_images')}
                <input type="file" name="images" accept="image/png,image/jpeg" multiple aria-describedby={images.length ? attachmentList : undefined} onChange={e => { void chooseImages(e.target.files); e.target.value = ''; }} />
              </label>
              {images.length > 0 && (
                <div className="decision-attachments">
                  <ul id={attachmentList}>{images.map((image, i) => <li key={i}>{image.name}</li>)}</ul>
                  <button type="button" onClick={clearImages}>{tr('decision_clear_images')}</button>
                </div>
              )}
              {questions.map((q, i) => (
                <fieldset className="decision-question" key={i}>
                  <legend>{tr('decision_question')} {i + 1}</legend>
                  <div className="decision-pair">
                    <label>{tr('decision_name')}
                      <input name={`question-${i}`} value={q.id} onChange={e => updateQuestion(i, { id: e.target.value })} />
                    </label>
                    <label>{tr('decision_type')}
                      <select name={`type-${i}`} value={q.type} onChange={e => updateQuestion(i, { type: e.target.value as QuestionDraft['type'] })}>
                        <option value="binary">{tr('decision_binary')}</option>
                        <option value="choice">{tr('decision_choice')}</option>
                        <option value="score">{tr('decision_score')}</option>
                      </select>
                    </label>
                  </div>
                  <label>{tr('decision_instructions')}
                    <textarea name={`instructions-${i}`} rows={2} value={q.instructions} onChange={e => updateQuestion(i, { instructions: e.target.value })} />
                  </label>
                  {q.type !== 'binary' && (
                    <label>{tr(q.type === 'choice' ? 'decision_choices_hint' : 'decision_levels_hint')}
                      <textarea name={`criteria-${i}`} rows={3} value={q.criteria} onChange={e => updateQuestion(i, { criteria: e.target.value })} />
                    </label>
                  )}
                  {questions.length > 1 && <button type="button" onClick={() => setQuestions(current => current.filter((_, n) => n !== i))}>{tr('decision_remove')}</button>}
                </fieldset>
              ))}
              <button type="button" disabled={questions.length >= testLimit} onClick={() => setQuestions(current => [...current, { id: `answer_${current.length + 1}`, type: 'binary', instructions: '', criteria: '' }])}>{tr('decision_add_question')}</button>
            </div>
            {testError && <p className="decision-error" role="alert">{testError}</p>}
            <div className="decision-footer">
              <div className="decision-actions">
                {running && <button type="button" onClick={() => { if (operation.current) void desktopHost()?.decision.cancel(operation.current); }}>{tr('decision_cancel')}</button>}
                <button className="decision-primary" type="submit" disabled={locked || readingImages || !canTest || overLimit}>{tr(running ? 'decision_running' : 'decision_run')}</button>
              </div>
            </div>
            <div className={result ? 'decision-result' : undefined}>
              <p role="status">{result && `${result.actual_model ?? tr('decision_not_reported')} · ${result.elapsed_ms} ms`}</p>
              {result && <pre tabIndex={0} aria-label={tr('decision_test_result')}>{resultJson}</pre>}
            </div>
          </form>
        </details>
      </Card>
    </article>
  );
}
