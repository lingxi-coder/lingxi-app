import { useI18n } from '../../../i18n/useI18n';
import { tr } from '../../../i18n/locale';
import { useEffect, useRef, useState } from 'react';
import { useSettingsDraftGuard } from '../useSettingsDraftGuard';
import { Card, Row } from '../rows';
import { useT } from '../../../theme/ThemeContext';
import type { PageContentProps } from '../SettingsScreen';
import type { ModelPickerVisibilitySettings, ProviderModelPickerVisibility } from '../../../../shared/settings';
import {
  modelCapabilitySummary,
  providerVisibilityConfig,
  selectedModelIdsForPickerSettings,
} from '../../../bridge/modelCatalog';
import { ghostButtonStyle } from './ghostButton';
import { ProviderAccounts } from './ProviderAccounts';
import { readVaultSyncPreference, vaultCodeText, writeVaultSyncPreference } from './CloudProviders';
import { vaultSyncResult, watchVaultSyncs } from '../../../bridge/vaultSync';
import { useAccountState } from '../../../bridge/useAccountState';
import { providerById } from '../../../../shared/providers';
import { ProviderRegion } from './ProviderRegion';

/**
 * The nine provider `type` values `settings.providers` accepts. Read from
 * `llm-client/src/provider_settings.rs`'s
 * `SUPPORTED_PROVIDER_TYPES` constant per this task's instruction — NOT
 * retyped from memory — and kept in the engine's own declaration order.
 * the Rust workspace itself is never edited from this side.
 */
export { SUPPORTED_PROVIDER_TYPES, validateCustomProvider } from './customProviderImport';
export type { CustomProviderDraft, CustomProviderModelDraft, SupportedProviderType } from './customProviderImport';
import { validateCustomProvider, validateProfileName, parseProviderImport, validateImportEntry, mergeProviderImport, type CustomProviderDraft, type CustomProviderModelDraft, type ProviderImportEntry } from './customProviderImport';
import { trimProviderDraft, editableProviderDraft } from './customProviderDraft';
import { ProviderEditorFields } from './ProviderEditorFields';
import { equalProviderSettings } from '../../../bridge/providerSettingsSave';

export interface RoutingRetryDraft {
  maxAttempts?: number;
  backoffMs?: number;
}

export interface RoutingDraft {
  aliases?: Record<string, string>;
  fallback?: Record<string, string[]>;
  retry?: RoutingRetryDraft;
}

export function withoutProviderModelPickerVisibility(
  settings: ModelPickerVisibilitySettings | undefined,
  providerId: string,
): ModelPickerVisibilitySettings {
  if (!settings?.[providerId]) return settings ?? {};
  const next = { ...settings };
  delete next[providerId];
  return next;
}

export function visibleCustomProviderModelIds(
  candidates: readonly string[],
  visibility: ProviderModelPickerVisibility | undefined,
): string[] {
  return selectedModelIdsForPickerSettings(candidates, visibility);
}

/** `"gpt-x, gpt-y"` / one-per-line → `[{id:'gpt-x'},{id:'gpt-y'}]`, blank entries dropped. Pure so the parsing itself is testable independent of any form state. */
export function parseModelsInput(text: string): CustomProviderModelDraft[] {
  return text
    .split(/[,\n]/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((id) => ({ id }));
}

const inputStyle = (t: ReturnType<typeof useT>) => ({
  padding: '6px 10px', borderRadius: 7, border: `0.5px solid ${t.border}`,
  background: t.surface, color: t.text, fontSize: 12.5, fontFamily: 'inherit',
} as const);

/** Edit provider definitions and routing in the Host-wide configuration. */
export function CustomProviders({ bridge, snapshot, editingLayer, onJumpToLayer, onLayerLockChange, onNavigate, onClose, onRegisterNavigationRequest, onRegisterCloseRequest, linkRequest }: PageContentProps) {
  useI18n();
  const t = useT();
  const primaryButtonStyle = { ...ghostButtonStyle(t), background: `color-mix(in srgb, ${t.accent} 85%, #000)`, borderColor: t.accent, color: '#fff', fontWeight: 600 };
  const providers = (bridge.providerSettings?.providers ?? {}) as Record<string, CustomProviderDraft>;
  const routing = (bridge.providerSettings?.routing ?? {}) as RoutingDraft;

  const credentialConfigured = (name: string) => bridge.bootstrap?.providerAccountSnapshot?.accounts.some(entry => entry.executionBindingId === name) === true;
  const importEntryError = (entry: ProviderImportEntry) => validateImportEntry(entry);
  const [profileName, setProfileName] = useState('');
  const [originalName, setOriginalName] = useState<string | null>(null);
  const [draft, setDraft] = useState<CustomProviderDraft>({ type: 'openai', models: [{ id: '' }] });
  const [apiKey, setApiKey] = useState('');
  const signedIn = Boolean(useAccountState().state?.user);
  const [cloudSync, setCloudSync] = useState(readVaultSyncPreference);
  /** The cloud sync of the last save: under way or done (neutral), or failed (an alert, the key is still saved here). */
  const [syncNotice, setSyncNotice] = useState<{ text: string; failed: boolean } | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState('');
  const [entries, setEntries] = useState<ProviderImportEntry[] | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [importWarning, setImportWarning] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [pendingCredentials, setPendingCredentials] = useState<Record<string, string>>({});
  /** Whether the save that left `pendingCredentials` asked for cloud sync, so its retry does too. */
  const [pendingSync, setPendingSync] = useState(false);
  const generation = useRef(0);
  const fileRef = useRef<HTMLInputElement>(null);

  const [aliasName, setAliasName] = useState('');
  const [aliasTarget, setAliasTarget] = useState('');
  const [maxAttempts, setMaxAttempts] = useState(routing.retry?.maxAttempts?.toString() ?? '');
  const [backoffMs, setBackoffMs] = useState(routing.retry?.backoffMs?.toString() ?? '');
  const [routingError, setRoutingError] = useState<string | null>(null);
  const [routingSaving, setRoutingSaving] = useState(false);
  const busy = saving || routingSaving || !bridge.providerSettings || Boolean(bridge.providerSettingsLocked?.some(key => key === 'providers' || key === 'routing'));


  const resetForm = () => {
    setProfileName(''); setOriginalName(null); setDraft({ type: 'openai', models: [{ id: '' }] });
    setApiKey(''); setFormError(null); setEditorOpen(false);
  };
  useEffect(() => {
    generation.current += 1;
    resetForm(); setImportOpen(false); setImportText(''); setEntries(null); setPendingCredentials({});
    setSaveError(null); setImportError(null); setAliasName(''); setAliasTarget(''); setRoutingError(null);
    setMaxAttempts(routing.retry?.maxAttempts?.toString() ?? '');
    setBackoffMs(routing.retry?.backoffMs?.toString() ?? '');
    return () => { generation.current += 1; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingLayer, bridge.activeSession?.sessionId]);
  const appliedLink = useRef<string>();
  useEffect(() => {
    if (linkRequest?.kind !== 'provider' || !linkRequest.payload || appliedLink.current === linkRequest.requestId) return;
    appliedLink.current = linkRequest.requestId;
    const text = JSON.stringify(linkRequest.payload, null, 2);
    setImportOpen(true); setImportText(text);
    const result = parseProviderImport(text, providers);
    setEntries(result.diagnostics.some(entry => entry.severity === 'error') ? null : result.entries);
    setImportError(result.diagnostics.filter(entry => entry.severity === 'error').map(entry => entry.message).join('\n') || null);
    setImportWarning(result.diagnostics.filter(entry => entry.severity === 'warning').map(entry => entry.message).join('\n') || null);
  }, [linkRequest]);
  const closePrompt = useSettingsDraftGuard({ onClose, onNavigate, onRegisterCloseRequest, onRegisterNavigationRequest }, Boolean(importOpen && importText.trim()) || editorOpen, true);
  const loadForEdit = (name: string, value: CustomProviderDraft) => {
    setProfileName(name); setOriginalName(name); setDraft(editableProviderDraft(value)); setApiKey('');
    setFormError(null); setEditorOpen(true); setImportOpen(false);
  };
  const persist = async (next: Record<string, CustomProviderDraft> | null, credentials: Record<string, string> = {}, removedProviderId?: string, sync = false) => {
    if (busy) return false;
    const token = generation.current;
    setSaving(true); onLayerLockChange?.(true); setSaveError(null); setSyncNotice(null);
    const configurationChanged = next !== null && !equalProviderSettings(providers, next);
    let configSaved = !configurationChanged;
    const remaining = { ...credentials };
    try {
      if (configurationChanged) await bridge.updateProviderSettings({ providers: next });
      if (generation.current !== token) return false;
      configSaved = true;
      // Continue only in the page/session that initiated this save.
      for (const [name, key] of Object.entries(credentials)) {
        if (generation.current !== token) return false;
        if (!bridge.providerAccounts) throw new Error(tr('provider_accounts_status_error'));
        const accounts = await bridge.providerAccounts.snapshot();
        if (sync) watchVaultSyncs();
        const saved = await bridge.providerAccounts.command({ action: 'add', expectedRevision: accounts.configRevision, providerId: name, executionBindingId: name, authKind: 'api_key', displayName: name, ...(sync ? { cloudSync: true } : {}) }, key);
        delete remaining[name];
        // The key is saved here; the cloud sync reports on its own and never holds up the save.
        if (saved.cloudSync && generation.current === token) {
          setSyncNotice({ text: tr('provider_vault_syncing'), failed: false });
          void vaultSyncResult(saved.cloudSync.syncId).then(result => {
            if (generation.current === token) setSyncNotice(result.ok ? { text: tr('provider_vault_synced'), failed: false } : { text: tr('provider_vault_sync_failed', vaultCodeText(result.code)), failed: true });
          });
        }
      }
      if (generation.current !== token) return false;
      if (removedProviderId) await bridge.setModelPickerVisibility(withoutProviderModelPickerVisibility(modelPickerVisibility, removedProviderId));
      if (generation.current === token) {
        resetForm(); setImportOpen(false); setImportText(''); setEntries(null); setPendingCredentials({}); setPendingSync(false);
      }
      return true;
    } catch {
      if (generation.current === token) {
        setPendingCredentials(configSaved ? remaining : {}); setPendingSync(configSaved && sync);
        setSaveError(configSaved ? removedProviderId ? tr('desktop_settings_a131e886ff') : tr('desktop_settings_df8a4e50ad') : tr('desktop_settings_dce9e3b7a8'));
      }
      return false;
    } finally {
      if (generation.current === token) setSaving(false);
      onLayerLockChange?.(false);
    }
  };
  const handleSaveProvider = () => {
    const name = profileName.trim();
    const normalizedDraft = trimProviderDraft(draft);
    const error = (!originalName ? validateProfileName(name) : null) || validateCustomProvider(normalizedDraft);
    if (error) { setFormError(error); return; }
    if (!originalName && providers[name]) { setFormError(tr('desktop_settings_db858f13d7')); return; }
    setFormError(null);
    void persist({ ...providers, [name]: normalizedDraft }, apiKey.trim() ? { [name]: apiKey.trim() } : {}, undefined, signedIn && cloudSync && Boolean(apiKey.trim()));
  };
  const handleRemoveProvider = (name: string) => {
    const next = { ...providers }; delete next[name];
    return persist(next, {}, name);
  };
  const parseImport = () => {
    setImportWarning(null);
    try {
      const result = parseProviderImport(importText, providers);
      setEntries(result.diagnostics.some((entry) => entry.severity === 'error') ? null : result.entries);
      setImportError(result.diagnostics.filter((entry) => entry.severity === 'error').map((entry) => entry.message).join('\n') || null);
      setImportWarning(result.diagnostics.filter((entry) => entry.severity === 'warning').map((entry) => entry.message).join('\n') || null);
    } catch { setImportError(tr('settings_parity_import_invalid')); setEntries(null); }
  };
  const writeRouting = (next: RoutingDraft) => {
    if (busy) return;
    const token = generation.current;
    setRoutingSaving(true); onLayerLockChange?.(true); setRoutingError(null);
    void bridge.updateProviderSettings({ routing: next })
      .catch(() => { if (token === generation.current) setRoutingError(tr('desktop_settings_2174340bd9')); })
      .finally(() => { if (token === generation.current) setRoutingSaving(false); onLayerLockChange?.(false); });
  };

  const handleAddAlias = () => {
    const alias = aliasName.trim();
    const target = aliasTarget.trim();
    if (!alias || !target) { setRoutingError(tr('desktop_settings_de2ae34802')); return; }
    setRoutingError(null);
    const nextAliases = { ...(routing.aliases ?? {}), [alias]: target };
    writeRouting({ ...routing, aliases: nextAliases });
    setAliasName('');
    setAliasTarget('');
  };

  const handleRemoveAlias = (alias: string) => {
    const nextAliases = { ...(routing.aliases ?? {}) };
    delete nextAliases[alias];
    writeRouting({ ...routing, aliases: nextAliases });
  };

  const handleSaveRetry = () => {
    const parsedMaxAttempts = maxAttempts.trim() ? Number(maxAttempts) : undefined;
    const parsedBackoffMs = backoffMs.trim() ? Number(backoffMs) : undefined;
    if (maxAttempts.trim() && (!Number.isSafeInteger(parsedMaxAttempts) || (parsedMaxAttempts as number) <= 0)) {
      setRoutingError(tr('desktop_settings_a64f420970'));
      return;
    }
    if (backoffMs.trim() && (!Number.isSafeInteger(parsedBackoffMs) || (parsedBackoffMs as number) < 0)) {
      setRoutingError(tr('desktop_settings_7f1ee746ed'));
      return;
    }
    setRoutingError(null);
    writeRouting({
      ...routing,
      retry: (parsedMaxAttempts === undefined && parsedBackoffMs === undefined)
        ? undefined
        : { maxAttempts: parsedMaxAttempts, backoffMs: parsedBackoffMs },
    });
  };

  const providerNames = Object.keys(providers).sort();
  const aliasNames = Object.keys(routing.aliases ?? {}).sort();
  const modelPickerVisibility = bridge.bootstrap?.settings.modelPickerVisibility;
  const providerModelCatalog = bridge.desktop.providerModelCatalog ?? [];
  const catalogByProviderId = new Map(
    providerModelCatalog.map((provider) => [provider.provider_id, provider] as const),
  );
  const draftProviderId = profileName.trim();
  const draftModelIds = draft.models.map((model) => model.id).filter(Boolean);
  const updateVisibility = (providerId: string, next: ProviderModelPickerVisibility) => {
    if (busy) return;
    void bridge.setModelPickerVisibility({
      ...(modelPickerVisibility ?? {}),
      [providerId]: next,
    });
  };

  return (
    <>
      {closePrompt}
      {bridge.providerSettingsError && <p role="alert">{bridge.providerSettingsError}</p>}
      {bridge.providerSettingsApplyPending && <p role="alert">Provider settings were saved but are not applied to every session. <button disabled={bridge.running} onClick={() => { void bridge.updateProviderSettings({}).catch(error => setSaveError(error instanceof Error ? error.message : 'Could not apply provider settings.')); }}>Retry</button></p>}
      {bridge.providerSettingsLocked?.some(key => key === 'providers' || key === 'routing') && <p>Managed provider settings are locked.</p>}
      {!bridge.providerSettings && <p role="status">Loading provider settings…</p>}
      {!editorOpen && !importOpen && <ProviderRegion bridge={bridge} snapshot={snapshot} editingLayer={editingLayer} onJumpToLayer={onJumpToLayer} onLayerLockChange={onLayerLockChange} />}
      {(editorOpen || importOpen) && <button disabled={busy} style={{ ...ghostButtonStyle(t), marginBottom: 16 }} onClick={() => { resetForm(); setImportOpen(false); setImportText(''); setEntries(null); setImportError(null); }}>{tr('desktop_settings_27e5805bb9')}</button>}
      {!editorOpen && !importOpen && <Card title={tr('desktop_settings_d2b6b0cd42')}>
        <div style={{ padding: 18, display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
          <span style={{ color: t.text3, fontSize: 12.5 }}>{tr('desktop_settings_custom_providers_count', providerNames.length)}</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button disabled={busy} style={ghostButtonStyle(t)} onClick={() => { resetForm(); setEditorOpen(true); setImportOpen(false); }}>{tr('desktop_settings_39e0768a3f')}</button>
            <button disabled={busy} style={ghostButtonStyle(t)} onClick={() => { resetForm(); setImportOpen(true); }}>{tr('desktop_settings_8f6e8682a3')}</button>
          </div>
        </div>
        {providerNames.length === 0 && <div style={{ padding: '24px 18px 32px', color: t.text3, textAlign: 'center' }}>{tr('desktop_settings_cb6216aa42')}</div>}
        {providerNames.map((name) => {
          const value = providers[name];
          const validValue = value && typeof value === 'object' && !Array.isArray(value);
          const accountSnapshot = bridge.bootstrap?.providerAccountSnapshot;
          const accountIds = accountSnapshot?.accounts.filter(entry => entry.executionBindingId === name).map(entry => entry.accountId) ?? [];
          const storageUnavailable = accountSnapshot?.health.some(entry => accountIds.includes(entry.accountId) && entry.status === 'storage_unavailable');
          return <div key={name} style={{ display: 'flex', flexWrap: 'wrap', padding: 18, gap: 14, alignItems: 'center', borderTop: `1px solid ${t.border}` }}>
            <div style={{ flex: '1 1 200px', minWidth: 0, display: 'grid', gap: 6 }}>
              <strong className="mono" style={{ fontSize: 13, overflowWrap: 'anywhere' }}>{name}</strong>
              <span style={{ color: t.text3, fontSize: 12, overflowWrap: 'anywhere' }}>{validValue ? tr('desktop_settings_e33ef5df43', value.type, value.models?.length ?? 0, value.baseUrl ? ` · ${value.baseUrl}` : '') : tr('desktop_settings_58cbac7217')}</span>
              <span style={{ color: t.text3, fontSize: 12, overflowWrap: 'anywhere' }}>{storageUnavailable ? tr('settings_provider_secure_storage_unavailable') : credentialConfigured(name) ? tr('desktop_settings_faf39dbce4') : validValue && value.apiKeyEnv ? tr('desktop_settings_39fbedcedd', value.apiKeyEnv) : tr('desktop_settings_bbcaaa9e88')}</span>
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <button disabled={busy} onClick={() => loadForEdit(name, value)} style={ghostButtonStyle(t)}>{tr('settings_title_edit')}</button>
              <button disabled={busy} onClick={() => void handleRemoveProvider(name)} style={ghostButtonStyle(t, busy, true)}>{tr('settings_parity_remove')}</button>
            </div>
          </div>;
        })}
      </Card>}
        {saveError && <div role="alert" style={{ padding: 18, color: t.danger }}>{saveError}
          {Object.keys(pendingCredentials).length > 0 && <button disabled={busy} onClick={() => void persist(null, pendingCredentials, undefined, pendingSync)} style={ghostButtonStyle(t)}>{tr('desktop_settings_65f36ab91c')}</button>}
        </div>}
      {editorOpen && originalName && bridge.providerAccounts && <ProviderAccounts api={bridge.providerAccounts} provider={{ ...providerById('openai')!, id: originalName, label: originalName, credentialManagementUrl: '', authMethod: 'api_key', authMethods: ['api_key'] }} running={bridge.running} providerBusy={busy} onConfigured={() => bridge.refreshModelPicker('manual')} usageRows={bridge.cost?.by_account} cloudSyncable />}
      {syncNotice && <p role={syncNotice.failed ? 'alert' : 'status'} style={{ padding: '0 18px', color: syncNotice.failed ? t.danger : t.text3, fontSize: 13 }}>{syncNotice.text}</p>}
      {editorOpen && <Card title={originalName ? tr('desktop_settings_39e42e9346', originalName) : tr('desktop_settings_7add78b882')}>
        <fieldset disabled={busy} style={{ border: 0, padding: 20, margin: 0, minWidth: 0 }}>
          <ProviderEditorFields key={originalName ?? "new"} name={profileName} onName={setProfileName} nameLocked={originalName !== null} draft={draft} onDraft={setDraft} apiKey={apiKey} onApiKey={setApiKey} credentialConfigured={credentialConfigured(profileName)} />
          {signedIn && apiKey.trim() && <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', marginTop: 14, fontSize: 13, color: t.text }}><input type="checkbox" checked={cloudSync} onChange={event => { setCloudSync(event.target.checked); writeVaultSyncPreference(event.target.checked); }} style={{ marginTop: 2 }} /><span>{tr('provider_vault_sync')}<br /><small style={{ color: t.text3 }}>{tr('provider_vault_sync_hint')}</small></span></label>}
          {formError && <p role="alert" style={{ color: t.danger }}>{formError}</p>}
          <div style={{ display: 'flex', gap: 8, marginTop: 20, flexWrap: 'wrap' }}>
            <button onClick={handleSaveProvider} style={primaryButtonStyle}>{saving ? tr('desktop_settings_ff509c9ba0') : tr('desktop_settings_e6cf84ee3a')}</button>
            <button onClick={resetForm} style={ghostButtonStyle(t)}>{tr('common_cancel')}</button>

          </div>
        </fieldset>
        {draftProviderId && (
          <Row
            title={tr('desktop_settings_a148f7060d')}
            desc={tr('desktop_settings_2fd722a104')}
            align="start"
          >
            <div style={{ display: 'grid', gap: 7, minWidth: 260 }}>
              {(() => {
                const catalog = catalogByProviderId.get(draftProviderId);
                const candidates = [...new Set([
                  ...(catalog?.models.map((model) => model.model_id) ?? []),
                  ...draftModelIds,
                ])];
                const visibility = providerVisibilityConfig(modelPickerVisibility, draftProviderId);
                const visible = visibleCustomProviderModelIds(candidates, visibility);
                const detailsByModelId = new Map(
                  (catalog?.models ?? []).map((model) => [model.model_id, model] as const),
                );
                return (
                  <>
                    <button
                      type="button"
                      onClick={() => updateVisibility(draftProviderId, {
                        showInModelPicker: visibility?.showInModelPicker === false,
                        visibleModelIds: visibility?.visibleModelIds,
                      })}
                      disabled={busy}
                      style={ghostButtonStyle(t)}
                    >
                      {visibility?.showInModelPicker === false ? tr('desktop_settings_ed4cd1fe2f') : tr('desktop_settings_71de9d8dbd')}
                    </button>
                    {candidates.length === 0
                      ? <span style={{ color: t.text4, fontSize: 12.5 }}>{tr('desktop_settings_bbe70ea126')}</span>
                      : candidates.map((modelId) => {
                        const selected = visible.includes(modelId);
                        const detail = detailsByModelId.get(modelId);
                        return (
                          <button
                            key={modelId}
                            type="button"
                            onClick={() => {
                              const base = visibility?.visibleModelIds ?? candidates;
                              const next = base.includes(modelId)
                                ? base.filter((entry) => entry !== modelId)
                                : [...base, modelId];
                              updateVisibility(draftProviderId, {
                                showInModelPicker: visibility?.showInModelPicker,
                                visibleModelIds: [...new Set(next)],
                              });
                            }}
                            disabled={busy}
                            style={{ ...ghostButtonStyle(t), justifyContent: 'space-between' }}
                          >
                            <span style={{ display: 'grid', gap: 2, textAlign: 'left' }}>
                              <span>{detail?.display_name || modelId}</span>
                              <span className="mono" style={{ color: t.text4, fontSize: 11 }}>
                                {[modelId, detail ? modelCapabilitySummary(detail) : ''].filter(Boolean).join(' · ')}
                              </span>
                            </span>
                            <span>{selected ? tr('settings_provider_show_key') : tr('settings_provider_hide_key')}</span>
                          </button>
                        );
                      })}
                    {visibility?.showInModelPicker !== false && visible.length === 0 && (
                      <span style={{ color: t.warn, fontSize: 12.5 }}>
                        {tr('settings_provider_picker_hidden_empty')}
                      </span>
                    )}
                  </>
                );
              })()}
            </div>
          </Row>
        )}
      </Card>}

      {importOpen && <Card title={tr('desktop_settings_8f6e8682a3')}>
        <fieldset disabled={busy} style={{ border: 0, padding: 20, margin: 0, minWidth: 0 }}>
          <p style={{ color: t.text3, marginTop: 0 }}>{tr('desktop_settings_19476e81da')}</p>
          {!entries ? <>
            <label style={{ display: 'grid', gap: 8 }}>{tr('desktop_settings_b567dbfe1b')}<textarea aria-label={tr('desktop_settings_b567dbfe1b')} value={importText} onChange={(event) => setImportText(event.target.value)} spellCheck={false} rows={10} style={{ ...inputStyle(t), width: '100%', boxSizing: 'border-box', fontFamily: 'monospace', resize: 'vertical' }} /></label>
            <input ref={fileRef} hidden type="file" accept=".json,application/json" onChange={(event) => {
              const file = event.target.files?.[0]; const token = generation.current;
              if (file) void file.text().then((text) => { if (token === generation.current) { setImportText(text); setImportError(null); } }).catch(() => { if (token === generation.current) setImportError(tr('desktop_settings_d892392166')); });
              event.target.value = '';
            }} />
            <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}><button style={ghostButtonStyle(t)} onClick={() => { setImportText(JSON.stringify({ providers: { 'my-provider': { type: 'openai', baseUrl: 'https://api.example.com/v1', apiKeyEnv: 'MY_PROVIDER_API_KEY', models: [{ id: 'my-model' }] } } }, null, 2)); setImportError(null); }}>{tr('desktop_settings_9c8caa7e26')}</button><button style={ghostButtonStyle(t)} onClick={() => fileRef.current?.click()}>{tr('desktop_settings_6886fee215')}</button><button disabled={!importText.trim()} style={primaryButtonStyle} onClick={parseImport}>{tr('desktop_settings_6f9dc2f701')}</button><button style={ghostButtonStyle(t)} onClick={() => { setImportOpen(false); setImportText(''); }}>{tr('common_cancel')}</button></div>
          </> : <>
            {entries.map((entry, index) => <section key={index} style={{ padding: '16px 0', borderBottom: `1px solid ${t.border}` }}>
              <label style={{ display: 'flex', gap: 8, marginBottom: 16, fontWeight: 600 }}><input type="checkbox" checked={entry.selected} onChange={(event) => setEntries(entries.map((value, i) => i === index ? { ...value, selected: event.target.checked } : value))} />{entry.name} · {entry.conflict ? tr('desktop_settings_a8ff0154b4') : tr('desktop_settings_0006d696d8')}</label>
              <div hidden={!entry.selected}><ProviderEditorFields credentialConfigured={credentialConfigured(entry.name)} name={entry.name} onName={(name) => setEntries(entries.map((value, i) => i === index ? { ...value, name, conflict: Object.prototype.hasOwnProperty.call(providers, name), selected: Object.prototype.hasOwnProperty.call(providers, name) ? false : value.selected } : value))} draft={entry.draft} onDraft={(value) => setEntries(entries.map((item, i) => i === index ? { ...item, draft: value } : item))} apiKey={entry.apiKey ?? ''} onApiKey={(value) => setEntries(entries.map((item, i) => i === index ? { ...item, apiKey: value } : item))} /></div>
              {entry.diagnostics.map((diagnostic, i) => <p key={i} style={{ color: diagnostic.severity === 'error' ? t.danger : t.warn }}>{diagnostic.message}</p>)}
              {entry.selected && importEntryError(entry) && <p role="alert" style={{ color: t.danger }}>{importEntryError(entry)}</p>}
            </section>)}
            <div style={{ display: 'flex', gap: 8, marginTop: 16 }}><button style={ghostButtonStyle(t)} onClick={() => setEntries(null)}>{tr('desktop_settings_1632335e35')}</button><button disabled={!entries.some((entry) => entry.selected) || entries.some((entry) => entry.selected && importEntryError(entry) !== null)} style={primaryButtonStyle} onClick={() => {
              try { const result = mergeProviderImport(providers, entries); void persist(result.providers, result.credentials); } catch { setImportError(tr('desktop_settings_5380a1b745')); }
            }}>{saving ? tr('desktop_settings_2f58b6eddc') : tr('desktop_settings_2cd60a1b04', entries.filter((entry) => entry.selected).length)}</button></div>
          </>}
          {entries && importWarning && <p style={{ color: t.warn, whiteSpace: 'pre-wrap' }}>{importWarning}</p>}
          {importError && <p role="alert" style={{ color: t.danger, whiteSpace: 'pre-wrap' }}>{importError}</p>}
        </fieldset>
      </Card>}
      <details style={{ marginTop: 24 }}><summary style={{ cursor: 'pointer', color: t.text3, fontWeight: 600, marginBottom: 16 }}>{tr('desktop_settings_0a4c35c853')}</summary>
      <Card title={tr('desktop_settings_c789f347d6')}>
        <Row title={tr('desktop_settings_4efe005895')} desc="alias → profile/model" align="start">
          <div style={{ display: 'grid', gap: 7 }}>
            {aliasNames.length === 0 && <span style={{ color: t.text4, fontSize: 12.5 }}>{tr('desktop_settings_5b2c0b3776')}</span>}
            {aliasNames.map((alias) => (
              <div key={alias} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span className="mono" style={{ fontSize: 12 }}>{alias} → {routing.aliases?.[alias]}</span>
                <button type="button" disabled={busy} onClick={() => handleRemoveAlias(alias)} style={ghostButtonStyle(t, routingSaving, true)}>{tr('settings_parity_remove')}</button>
              </div>
            ))}
            <div style={{ display: 'flex', gap: 7, flexWrap: 'wrap' }}>
              <input value={aliasName} onChange={(e) => setAliasName(e.target.value)} placeholder="alias" aria-label={tr('desktop_settings_bea7817bab')} style={inputStyle(t)} />
              <input value={aliasTarget} onChange={(e) => setAliasTarget(e.target.value)} placeholder="profile/model" aria-label={tr('desktop_settings_ad9f1d22f6')} style={inputStyle(t)} />
              <button type="button" disabled={busy} onClick={handleAddAlias} style={ghostButtonStyle(t, routingSaving)}>{tr('workspace_confirm_add')}</button>
            </div>
          </div>
        </Row>
        <Row title={tr('desktop_settings_da4adfe674')} desc="retry.maxAttempts / retry.backoffMs" align="center">
          <div style={{ display: 'flex', gap: 7, flexWrap: 'wrap' }}>
            <input value={maxAttempts} onChange={(e) => setMaxAttempts(e.target.value)} placeholder="maxAttempts" aria-label="maxAttempts" style={{ ...inputStyle(t), width: 110 }} />
            <input value={backoffMs} onChange={(e) => setBackoffMs(e.target.value)} placeholder="backoffMs" aria-label="backoffMs" style={{ ...inputStyle(t), width: 110 }} />
            <button type="button" disabled={busy} onClick={handleSaveRetry} style={ghostButtonStyle(t, routingSaving)}>{routingSaving ? tr('desktop_settings_ff509c9ba0') : tr('settings_save')}</button>
          </div>
        </Row>
        {routingError && (
          <Row title={tr('cron_error_section')} align="center"><span role="alert" style={{ color: t.danger, fontSize: 12.5 }}>{routingError}</span></Row>
        )}
      </Card>
      </details>
    </>
  );
}
