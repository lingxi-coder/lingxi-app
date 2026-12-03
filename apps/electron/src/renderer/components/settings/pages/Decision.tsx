import './Decision.css';
import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react';
import { desktopHost } from '../../../bridge/bridgeConnection';
import { useI18n } from '../../../i18n/useI18n';
import { useT } from '../../../theme/ThemeContext';
import { Card } from '../rows';
import { decisionPresets } from '../../../../shared/decision';
import type { DecisionConfiguration, DecisionInput, DecisionMutation, DecisionQuestion, DecisionResult, DecisionSnapshot } from '../../../../shared/decision';
import type { ProviderAccountMetadata } from '../../../../shared/providerAccounts';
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
export function Decision() {
  const { tr } = useI18n(); const t = useT();
  const id = useId();
  const [snapshot, setSnapshot] = useState<DecisionSnapshot | null>(null);
  const [revision, setRevision] = useState('initial');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [confirmRemoval, setConfirmRemoval] = useState(false);
  const [draft, setDraft] = useState<DecisionConfiguration>({ ...decisionPresets.openai });
  const [accounts, setAccounts] = useState<ProviderAccountMetadata[]>([]);
  const [key, setKey] = useState(''); const [clearKey, setClearKey] = useState(false);
  const [saving, setSaving] = useState(false); const [running, setRunning] = useState(false);
  const [serviceError, setServiceError] = useState('');
  const [testError, setTestError] = useState('');
  const [result, setResult] = useState<DecisionResult | null>(null);
  const [images, setImages] = useState<Array<{ name: string; data_url: string }>>([]);
  const [state, setState] = useState(''); const [json, setJson] = useState(false);
  const [questions, setQuestions] = useState<QuestionDraft[]>([{ id: 'answer', type: 'binary', instructions: '', criteria: '' }]);
  const alive = useRef(false); const operation = useRef<string | null>(null); const busy = useRef(false);
  const imageSelection = useRef<AbortController | null>(null);
  const providerNameField = useRef<HTMLInputElement>(null);
  const resultJson = useMemo(() => result ? JSON.stringify(result, null, 2) : '', [result]);
  const selectProvider = (next: DecisionSnapshot, providerId: string | null) => {
    const provider = next.providers.find(entry => entry.id === providerId);
    setRevision(next.revision);
    setSelectedId(provider?.id ?? null);
    setDraft(provider?.configuration ?? { ...decisionPresets.openai });
    setKey('');
    setClearKey(false);
    setConfirmRemoval(false);
    setServiceError('');
    setTestError('');
    setResult(null);
  };
  const reload = async (preferredId?: string | null) => {
    try {
      const next = await desktopHost()?.decision?.snapshot();
      if (alive.current && next) {
        setSnapshot(next);
        const selected = preferredId === null || (preferredId !== undefined && next.providers.some(entry => entry.id === preferredId))
          ? preferredId : next.activeProviderId ?? next.providers[0]?.id ?? null;
        selectProvider(next, selected);
      }
    } catch (e) {
      if (alive.current) setServiceError(e instanceof Error ? e.message : String(e));
    }
  };
  useEffect(() => {
    alive.current = true; const api = desktopHost();
    void reload();
    void api?.providerAccounts?.snapshot().then(next => { if (alive.current) setAccounts(next.accounts); }).catch(() => undefined);
    const off = api?.decision?.onChanged(next => { if (alive.current) { setSnapshot(next); setResult(null); setTestError(''); } });
    return () => { alive.current = false; imageSelection.current?.abort(); off?.(); if (operation.current) void api?.decision?.cancel(operation.current); };
  }, []);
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
        ? next.activeProviderId ?? next.providers[0]?.id ?? null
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
    if (!api || !selected || operation.current || busy.current) return;
    const id = crypto.randomUUID(); operation.current = id; setRunning(true); setTestError(''); setResult(null);
    try {
      const input = { ...buildDecisionInput(state, json, questions), images: images.map(({ data_url }) => ({ data_url })) };
      assertDecisionInputBudget(input);
      const next = await api.evaluate(id, input, selected.id);
      if (alive.current && operation.current === id) setResult(next);
    }
    catch (e) { if (alive.current && operation.current === id) setTestError(e instanceof Error ? e.message : String(e)); }
    finally { if (operation.current === id) { operation.current = null; if (alive.current) setRunning(false); } }
  };
  const chooseImages = async (files: FileList | null) => {
    imageSelection.current?.abort();
    const selection = new AbortController(); imageSelection.current = selection;
    try {
      const selected = Array.from(files ?? []);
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
    } finally { if (imageSelection.current === selection) imageSelection.current = null; }
  };
  const clearImages = () => { imageSelection.current?.abort(); imageSelection.current = null; setImages([]); };
  const updateQuestion = (index: number, patch: Partial<QuestionDraft>) => setQuestions(current => current.map((q, i) => i === index ? { ...q, ...patch } : q));
  const selected = snapshot?.providers.find(provider => provider.id === selectedId);
  const saved = selected?.configuration;
  const savedKey = selected?.credentialConfigured && saved?.endpoint === draft.endpoint && saved?.protocol === draft.protocol;
  const showKeyHint = (savedKey && !clearKey) || draft.source === 'custom';
  const sourceName = { openai: 'OpenAI Decisions', jev: 'Jev · TypeSafe', custom: tr('decision_custom') };
  const active = !!selected && selected.id === snapshot?.activeProviderId;
  const locked = saving || running;
  const providersTitle = `${id}-providers`;
  const serviceTitle = `${id}-service`;
  const testTitle = `${id}-test`;
  const keyHint = `${id}-key-hint`;
  const attachmentList = `${id}-attachments`;
  const conflict = snapshot && snapshot.revision !== revision;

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
      <p className="decision-description">{tr('decision_description')}</p>

      <section aria-labelledby={providersTitle}>
        <header className="decision-section-header">
          <h2 id={providersTitle}>{tr('decision_providers')}</h2>
          {snapshot && snapshot.providers.length > 0 && (
            <button type="button" disabled={!selectedId || locked} onClick={() => {
              selectProvider(snapshot, null);
              providerNameField.current?.focus();
            }}>
              {tr('decision_add_provider')}
            </button>
          )}
        </header>
        <Card>
          {snapshot?.providers.length ? (
            <ul className="decision-providers">
              {snapshot.providers.map(provider => {
                const config = provider.configuration;
                return (
                  <li key={provider.id}>
                    <button type="button" aria-pressed={provider.id === selectedId} disabled={locked} onClick={() => {
                      if (provider.id !== selectedId) selectProvider(snapshot, provider.id);
                    }}>
                      <span className="decision-provider-label">
                        <strong>{config.name || sourceName[config.source]}</strong>
                        <span>{config.model}</span>
                      </span>
                      {provider.id === snapshot.activeProviderId && <span className="decision-active">{tr('decision_active_provider')}</span>}
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : <p className="decision-provider-empty" role="status">{tr(snapshot ? 'decision_unconfigured' : 'decision_loading')}</p>}
        </Card>
      </section>

      <section aria-labelledby={serviceTitle}>
        <header className={selectedId ? 'decision-visually-hidden' : 'decision-section-header'}>
          <h2 id={serviceTitle}>{tr(selectedId ? 'decision_edit_provider' : 'decision_new_provider')}</h2>
        </header>
        <Card>
          <form method="post" aria-labelledby={serviceTitle} onSubmit={e => {
            e.preventDefault();
            void mutate({ action: 'save', revision, providerId: selectedId ?? undefined, configuration: draft,
              credential: savedKey && clearKey ? '' : key || undefined });
          }}>
            <fieldset className="decision-service-fields" disabled={saving || !snapshot}>
              <legend className="decision-visually-hidden">{tr(selectedId ? 'decision_edit_provider' : 'decision_new_provider')}</legend>
              <label>{tr('decision_service_name')}
                <input ref={providerNameField} name="serviceName" value={draft.name ?? ''} maxLength={128} onChange={e => setDraft({ ...draft, name: e.target.value })} />
              </label>
              <div className="decision-pair">
                <label>{tr('decision_backend')}
                  <select name="service" value={draft.source} onChange={e => { setDraft({ ...decisionPresets[e.target.value as DecisionConfiguration['source']], name: draft.name }); setKey(''); setClearKey(false); }}>
                    <option value="openai">{sourceName.openai}</option>
                    <option value="jev">{sourceName.jev}</option>
                    <option value="custom">{sourceName.custom}</option>
                  </select>
                </label>
                <label>{tr('decision_model')}
                  <input name="model" spellCheck={false} autoCapitalize="none" value={draft.model} onChange={e => setDraft({ ...draft, model: e.target.value })} />
                </label>
              </div>
              {draft.source === 'custom' && (
                <label>{tr('decision_protocol')}
                  <select name="protocol" value={draft.protocol} onChange={e => setDraft({ ...draft, protocol: e.target.value as DecisionConfiguration['protocol'] })}>
                    <option value="openai_decisions">OpenAI Decisions</option>
                    <option value="typesafe_systemone">TypeSafe System One</option>
                  </select>
                </label>
              )}
              <label>{tr('decision_endpoint')}
                <input name="endpoint" inputMode="url" spellCheck={false} autoCapitalize="none" value={draft.endpoint} readOnly={draft.source !== 'custom'} onChange={e => setDraft({ ...draft, endpoint: e.target.value })} />
              </label>
              <div className="decision-auth decision-pair">
                {draft.source === 'openai' && (
                  <label>{tr('decision_account')}
                    <select name="account" value={draft.accountId ?? ''} onChange={e => { setDraft({ ...draft, accountId: e.target.value || undefined }); setKey(''); setClearKey(false); }}>
                      <option value="">{tr('decision_separate_key')}</option>
                      {accounts.filter(a => a.providerId === 'openai' && a.executionBindingId === 'openai' && a.authKind === 'api_key' && a.enabled).map(a => (
                        <option key={a.accountId} value={a.accountId}>{a.displayName}</option>
                      ))}
                    </select>
                  </label>
                )}
                {!draft.accountId && (
                  <div className="decision-key">
                    <label>{tr('decision_api_key')}
                      <input type="password" autoComplete="new-password" value={key} aria-describedby={showKeyHint ? keyHint : undefined} onChange={e => { setKey(e.target.value); setClearKey(false); }} />
                    </label>
                    {savedKey && !clearKey ? <p id={keyHint} className="decision-hint">{tr('decision_key_saved')}</p>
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
            {serviceError && <p className="decision-error" role="alert">{serviceError}</p>}
            {conflict && <p className="decision-conflict" role="status">{tr('decision_conflict')}</p>}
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
              {selected && !confirmRemoval && <button type="button" disabled={locked} onClick={() => setConfirmRemoval(true)}>{tr('decision_remove_provider')}</button>}
              <div className="decision-actions">
                {(conflict || serviceError) && <button type="button" disabled={locked} onClick={() => void reload(selectedId)}>{tr('decision_reload')}</button>}
                {selected && (
                  <button type="button" disabled={locked} onClick={() => void mutate({ action: 'activate', revision, providerId: active ? null : selected.id })}>
                    {tr(active ? 'decision_disable' : 'decision_set_active')}
                  </button>
                )}
                <button className="decision-primary" type="submit" disabled={locked || !snapshot}>{tr(saving ? 'decision_saving' : 'decision_save')}</button>
              </div>
            </div>
          </form>
        </Card>
      </section>

      <section aria-labelledby={testTitle}>
        <header className="decision-section-header">
          <h2 id={testTitle}>{tr('decision_test')}</h2>
        </header>
        <Card>
          <form method="post" aria-labelledby={testTitle} onSubmit={e => { e.preventDefault(); void evaluate(); }}>
            <div className="decision-test-fields">
              <p className="decision-hint">{tr('decision_test_hint')}</p>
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
              <button type="button" disabled={questions.length >= 400} onClick={() => setQuestions(current => [...current, { id: `answer_${current.length + 1}`, type: 'binary', instructions: '', criteria: '' }])}>{tr('decision_add_question')}</button>
            </div>
            {testError && <p className="decision-error" role="alert">{testError}</p>}
            <div className="decision-footer">
              {snapshot && !saved && <p className="decision-hint">{tr('decision_save_before_test')}</p>}
              <div className="decision-actions">
                {running && <button type="button" onClick={() => { if (operation.current) void desktopHost()?.decision.cancel(operation.current); }}>{tr('decision_cancel')}</button>}
                <button className="decision-primary" type="submit" disabled={running || !saved || saving}>{tr(running ? 'decision_running' : 'decision_run')}</button>
              </div>
            </div>
            <div className={result ? 'decision-result' : undefined}>
              <p role="status">{result && `${result.actual_model ?? tr('decision_not_reported')} · ${result.elapsed_ms} ms`}</p>
              {result && <pre tabIndex={0} aria-label={tr('decision_test_result')}>{resultJson}</pre>}
            </div>
          </form>
        </Card>
      </section>
    </article>
  );
}
