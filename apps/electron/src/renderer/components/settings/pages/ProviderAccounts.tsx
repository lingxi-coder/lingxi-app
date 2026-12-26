import './ProviderAccounts.css';
import { providerAccountPoll } from './providerAccountPoll';
import { DragDropProvider } from '@dnd-kit/react';
import { isSortable, useSortable } from '@dnd-kit/react/sortable';
import { PointerActivationConstraints, PointerSensor } from '@dnd-kit/dom';
import { currentLocale, tr } from '../../../i18n/locale';
import { useI18n } from '../../../i18n/useI18n';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { AccountUsageRowDto } from '@lingxi/bridge-client';
import { accountUsageByAccount, formatSessionTokens, formatSessionUsd, sessionUsageFromIndex, type AccountSessionUsage } from '../../../../shared/accountUsage';
import type { ProviderAccountCommand, ProviderAccountHealth, ProviderAccountRouting, ProviderAccountsApi, ProviderAccountSnapshot, ProviderDisplayIdentity, ProviderAccountMetadata, ProviderSignInProgress } from '../../../../shared/providerAccounts';
import { canDisplayProviderIdentity, logicalProviderId, orderedProviderAccounts } from '../../../../shared/providerAccounts';
import type { ProviderDefinition } from '../../../../shared/providers';
import { useT } from '../../../theme/ThemeContext';
import { Icon } from '../../Icon';
import { ProviderBrandIcon } from './ProviderBrandIcon';
import { ProviderFeedback, ProviderInfo } from './ProviderPopups';
import { useAccountState } from '../../../bridge/useAccountState';
import type { AccountApi } from '../../../../shared/account';
import { readVaultSyncPreference, vaultCodeText, writeVaultSyncPreference } from './CloudProviders';
import { vaultSyncResult, watchVaultSyncs } from '../../../bridge/vaultSync';

export function providerAccountHealthLabel(health?: ProviderAccountHealth): string {
  if (!health) return tr('provider_accounts_health_unknown');
  const recovery = health.cooldownUntilMs && health.cooldownUntilMs > Date.now() ? ` · ${tr('provider_accounts_retry_after', formatReset(health.cooldownUntilMs))}` : '';
  return `${tr(`provider_accounts_health_${health.status}`)}${recovery}`;
}

function formatReset(ms: number) {
  return new Date(ms).toLocaleString(currentLocale(), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

type Limits = Awaited<ReturnType<NonNullable<ProviderAccountsApi['accountLimits']>>>;

function AccountStatus({ api, account, health, refresh }: {
  api: ProviderAccountsApi; account: ProviderAccountMetadata; health?: ProviderAccountHealth; refresh: number;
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
      windows.push(<span className="pa-window" key={name} data-full={quota.usedPercent === 100}>
        <strong>{name} · {used}</strong>
        <span className="pa-track" aria-hidden="true"><span style={{ width: quota.usedPercent + '%' }} /></span>
        {quota.resetsAt && <span>{tr('provider_accounts_limit_reset', formatReset(quota.resetsAt))}</span>}
      </span>);
    }
  }
  return <>
    <span className="pa-health" data-status={status} role="status"><i />{label}</span>
    {windows.length > 0 && <span className="pa-windows">{windows}</span>}
    {read && limits !== undefined && !windows.length && status !== 'needs_auth' && status !== 'disabled' &&
      <span>{tr('provider_accounts_limit_unavailable')}</span>}
  </>;
}

function ScopedLimits({ account, rows }: { account: ProviderAccountMetadata; rows: ProviderAccountSnapshot['scopedHealth'] }) {
  if (!account.enabled || !rows?.length) return null;
  const lines = new Set<string>();
  for (const row of rows) {
    if (row.accountId !== account.accountId || row.identityGeneration !== account.identityGeneration ||
        (row.unavailableUntilMs ?? Infinity) <= Date.now()) continue;
    const reason = row.reason === 'rate_limited' ? 'provider_accounts_health_cooling_down'
      : row.reason === 'quota_exhausted' ? 'provider_accounts_health_quota_exhausted'
      : row.reason === 'model_permission_denied' ? 'provider_accounts_model_forbidden'
      : 'provider_accounts_temporarily_unavailable';
    // Only display model IDs, never raw endpoint URLs or provider errors.
    const model = row.scopeKind === 'model' ? row.scopeId : undefined;
    const retry = row.unavailableUntilMs && tr('provider_accounts_retry_after', formatReset(row.unavailableUntilMs));
    lines.add([model, tr(reason), retry].filter(Boolean).join(' · '));
  }
  return Array.from(lines, line => <span key={line}>{line}</span>);
}

function AccountSessionUsageLines({ usage }: { usage: AccountSessionUsage }) {
  if (!usage.current.models.length && !usage.earlier.length) return null;
  return <details className="pa-usage">
    <summary>{tr('su_session_usage')}
    {usage.current.models.length > 0 && <span> · {tr('provider_accounts_session_usage_current', formatSessionTokens(usage.current.inputTokens), formatSessionTokens(usage.current.outputTokens), formatSessionUsd(usage.current.nanoUsd))}</span>}</summary>
    {usage.current.models.map(model => <p className="pa-caption" key={model.model}>{tr('provider_accounts_session_usage_model', model.model, formatSessionTokens(model.inputTokens), formatSessionTokens(model.outputTokens), formatSessionTokens(model.cacheReadTokens), formatSessionTokens(model.cacheCreationTokens), formatSessionUsd(model.nanoUsd), model.requestCount)}</p>)}
    {usage.earlier.map(item => <p className="pa-caption" key={item.generation}>{tr('provider_accounts_session_usage_earlier', item.generation, formatSessionTokens(item.usage.inputTokens), formatSessionTokens(item.usage.outputTokens), formatSessionUsd(item.usage.nanoUsd))}</p>)}
  </details>;
}

const rowControls = 'button:not(.pa-rank), input, label, details, a, .pa-account-actions';
const dragThreshold = 6;
const accountPointer = PointerSensor.configure({
  // Keep the numbered keyboard handle, but allow grabbing the row itself.
  activatorElements: source => [source.element],
  preventActivation: event => event.ctrlKey || !(event.target instanceof Element) || Boolean(event.target.closest(rowControls)),
  activationConstraints: [new PointerActivationConstraints.Distance({ value: dragThreshold })],
});

function AccountRow({ account, title, index, locked, single, sortable, onTest, children }: {
  account: ProviderAccountMetadata; title: string; index: number; locked: boolean; single: boolean; sortable: boolean; onTest: () => void; children: ReactNode;
}) {
  const { ref, handleRef, isDragging } = useSortable({
    id: account.accountId, index, disabled: !sortable,
    transition: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? null : undefined,
  });
  const press = useRef<{ x: number; y: number; timer: number; row: HTMLElement }>();
  const cancelPress = useCallback(() => {
    if (!press.current) return;
    window.clearTimeout(press.current.timer);
    delete press.current.row.dataset.pressing;
    press.current = undefined;
    window.removeEventListener('blur', cancelPress);
    window.removeEventListener('scroll', cancelPress, true);
  }, []);
  useEffect(() => cancelPress, [cancelPress, locked, isDragging, account.configRevision]);
  const label = `${tr('provider_accounts_priority')} ${index + 1} · ${title}`;
  return <article ref={ref} className="pa-account" data-enabled={account.enabled} data-sortable={sortable} data-dragging={isDragging}
    onPointerDown={event => {
      cancelPress();
      if (locked || !event.isPrimary || event.button !== 0 || event.ctrlKey ||
          (event.target as Element).closest(`${rowControls}, .pa-rank`)) return;
      const { currentTarget: row, clientX: x, clientY: y } = event;
      row.dataset.pressing = 'true';
      window.addEventListener('blur', cancelPress);
      window.addEventListener('scroll', cancelPress, true);
      press.current = { row, x, y, timer: window.setTimeout(() => {
        cancelPress();
        onTest();
      }, 500) };
    }}
    onPointerMove={event => {
      const start = press.current;
      if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) >= dragThreshold) cancelPress();
    }}
    onPointerUp={cancelPress} onPointerLeave={cancelPress} onPointerCancel={cancelPress} onContextMenu={cancelPress}>
    {single ? <span className="pa-rank" aria-label={label}>1</span> :
      <button type="button" className="pa-rank" ref={handleRef} disabled={!sortable} aria-label={label}>
        <svg width="10" height="16" viewBox="0 0 10 16" fill="currentColor" aria-hidden="true">
          <circle cx="2.5" cy="3" r="1.3" /><circle cx="7.5" cy="3" r="1.3" />
          <circle cx="2.5" cy="8" r="1.3" /><circle cx="7.5" cy="8" r="1.3" />
          <circle cx="2.5" cy="13" r="1.3" /><circle cx="7.5" cy="13" r="1.3" />
        </svg>
        {index + 1}
      </button>}
    {children}
  </article>;
}

/** User priority stays stable; observed availability is shown independently. */
export function ProviderAccounts({ api, provider, running, providerBusy = false, onConfigured, onModelsChanged, usageRows, cloudSyncable = false, account }: {
  api: ProviderAccountsApi; provider: ProviderDefinition; running: boolean; providerBusy?: boolean; onConfigured?: () => Promise<unknown>;
  onModelsChanged?: () => Promise<unknown>;
  usageRows?: readonly AccountUsageRowDto[];
  /** Offer "sync to my LingXi account" for a key: a provider the cloud vault can hold. Shown only while signed in. */
  cloudSyncable?: boolean;
  account?: AccountApi;
}) {
  useI18n();
  const t = useT();
  const signedIn = Boolean(useAccountState(account).state?.user);
  const [cloudSync, setCloudSync] = useState(readVaultSyncPreference);
  /** A cloud sync that failed: the key is saved on this Mac, so this is a warning beside the success, not instead of it. */
  const [syncWarning, setSyncWarning] = useState<string>();
  const [routing, setRouting] = useState<ProviderAccountRouting>();
  const [snapshot, setSnapshot] = useState<ProviderAccountSnapshot>();
  const [identities, setIdentities] = useState<{ key: string; refresh: number; rows: ProviderDisplayIdentity[] }>();
  const [identityRefresh, setIdentityRefresh] = useState(0);
  const [editingAlias, setEditingAlias] = useState<string>();
  const [name, setName] = useState('');
  const [showName, setShowName] = useState(false);
  const [key, setKey] = useState('');
  const [target, setTarget] = useState<{
    action: 'remove' | 'reconnect'; scope: string; accountId: string; identityGeneration: number;
  }>();
  const replacementId = target?.action === 'reconnect' ? target.accountId : undefined;
  const removalId = target?.action === 'remove' ? target.accountId : undefined;
  const [formOpen, setFormOpen] = useState(false);
  const [authKind, setAuthKind] = useState<'api_key' | 'oauth'>('api_key');
  const [busy, setBusy] = useState(false);
  const [signInPhase, setSignInPhase] = useState<'browser' | Exclude<ProviderSignInProgress['phase'], 'saved'>>();
  const [pending, setPending] = useState<{ action: string; accountId?: string; accountIds?: string[] }>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const generation = useRef(0);
  const busyRef = useRef(false);
  const activeOperation = useRef<{ id: number; unsubscribe?: () => void; cancelling?: boolean }>();
  const form = useRef<HTMLFormElement>(null);
  const confirmation = useRef<HTMLDialogElement>(null);
  const accountDialog = useRef<HTMLDialogElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const firstHeight = useRef(0);
  const dragStart = useRef<string>();
  const [listVersion, setListVersion] = useState(0);
  const poll = useRef<ReturnType<typeof providerAccountPoll>>();
  useEffect(() => {
    const current = ++generation.current;
    busyRef.current = false;
    setBusy(false); setSignInPhase(undefined); setPending(undefined);
    setSnapshot(undefined); setIdentities(undefined); setRouting(undefined); setError(undefined);
    const reader = providerAccountPoll(() => api.snapshot(), (value, reloadIdentity) => {
      setSnapshot(value);
      if (reloadIdentity) setIdentityRefresh(n => n + 1);
    }, () => setError(tr('provider_accounts_status_error')));
    poll.current = reader;
    reader.refresh();
    void api.routing?.().then(value => { if (generation.current === current) setRouting(value); }).catch(() => undefined);
    const unsubscribe = api.onRouting?.(event => { if (generation.current === current) setRouting(event); });
    return () => {
      ++generation.current; reader.dispose(); poll.current = undefined; unsubscribe?.();
      const operation = activeOperation.current;
      operation?.unsubscribe?.();
      if (operation && busyRef.current) void api.cancel(operation.id).catch(() => undefined);
      activeOperation.current = undefined;
    };
  }, [api, provider.id]);
  useEffect(() => {
    if (removalId) { if (!confirmation.current?.open) confirmation.current?.showModal(); }
    else confirmation.current?.close();
  }, [removalId]);
  const accounts = snapshot ? orderedProviderAccounts(snapshot, provider.id) : [];
  const scope = snapshot?.storeScope;
  const revision = snapshot?.configRevision;
  const identityProvider = logicalProviderId(provider.id);
  // Renaming and reordering advance the directory revision but do not
  // change who owns a credential. Avoid new profile requests on those edits.
  const identityKey = JSON.stringify([scope, identityProvider,
    accounts.map(a => [a.accountId, a.identityGeneration, a.authKind, a.enabled, a.executionBindingId,
      snapshot && canDisplayProviderIdentity(snapshot, a)]).sort()]);
  useEffect(() => {
    if ((identities?.key === identityKey && identities.refresh === identityRefresh) || !accounts.length || !api.displayIdentities || !scope || revision === undefined ||
      (identityProvider !== 'openai' && identityProvider !== 'github-copilot')) return;
    let cancelled = false;
    // A refresh is a request, not a credential change. Keep the validated
    // labels visible until this read settles, but never across a slot change.
    const force = identityRefresh > 0 && identities?.refresh !== identityRefresh;
    void api.displayIdentities(identityProvider, scope, revision, force ? 'refresh' : undefined).then(rows => {
      if (!cancelled) setIdentities({ key: identityKey, refresh: identityRefresh, rows });
    }).catch(() => { if (!cancelled) setIdentities({ key: identityKey, refresh: identityRefresh, rows: [] }); });
    return () => { cancelled = true; };
  }, [api, identityProvider, scope, revision, identityKey, identityRefresh, identities?.key, identities?.refresh, accounts.length]);
  function identityFor(account: ProviderAccountMetadata) {
    if (identities?.key !== identityKey || account.providerId !== identityProvider ||
        !snapshot || !canDisplayProviderIdentity(snapshot, account)) return;
    return identities.rows.find(row => row.accountId === account.accountId && row.identityGeneration === account.identityGeneration);
  }
  function authLabel(account: ProviderAccountMetadata) {
    return account.authKind === 'oauth' ? tr('provider_accounts_subscription') : tr('provider_accounts_key');
  }
  function isGeneric(account: ProviderAccountMetadata) {
    return account.displayName === provider.label || account.displayName === provider.id;
  }
  function accountTitle(account: ProviderAccountMetadata) {
    const profile = identityFor(account);
    const contact = profile?.email || profile?.login;
    return [profile?.name, contact, !isGeneric(account) && account.displayName]
      .filter((value, index, all) => value && all.indexOf(value) === index).join(' · ') || authLabel(account);
  }
  function selectTarget(action: 'remove' | 'reconnect', account?: ProviderAccountMetadata) {
    setTarget(account && scope ? { action, scope, accountId: account.accountId, identityGeneration: account.identityGeneration } : undefined);
  }
  // A background refresh may replace the credential while a dialog is open.
  const selected = target && target.scope === scope ? accounts.find(row =>
    row.accountId === target.accountId && row.identityGeneration === target.identityGeneration) : undefined;
  const targetLabel = selected && `${tr('provider_accounts_priority')} ${accounts.indexOf(selected) + 1} · ${accountTitle(selected)}`;
  useEffect(() => {
    if (!target || selected || busy) return;
    setTarget(undefined); setFormOpen(false); setKey(''); setName(''); setError(undefined);
  }, [target, selected, busy]);
  // Keep the dropped order visible until the registry returns the committed snapshot.
  const priorities = pending?.accountIds;
  if (priorities) accounts.sort((a, b) => priorities.indexOf(a.accountId) - priorities.indexOf(b.accountId));
  const sortable = accounts.length > 1 && !busy;
  // A poll may advance the global revision for another provider. Only the
  // ordered slots in this scope determine whether the gesture is still valid.
  const dragOrder = JSON.stringify([scope, provider.id, accounts.map(a => [a.accountId, a.identityGeneration, a.executionBindingId])]);
  const usageByAccount = useMemo(() => accountUsageByAccount(usageRows, provider.id), [usageRows, provider.id]);
  const healthByAccount = useMemo(() => {
    const map = new Map<string, ProviderAccountHealth>();
    for (const health of snapshot?.health ?? []) {
      const key = `${health.accountId}:${health.identityGeneration}`;
      if (health.healthRevision > (map.get(key)?.healthRevision ?? -1)) map.set(key, health);
    }
    return map;
  }, [snapshot]);
  const mutationBusy = busy || providerBusy || !snapshot;
  const locked = mutationBusy || running;
  const formLocked = mutationBusy || (running && Boolean(replacementId));
  const supportsKey = provider.authMethods.includes('api_key') || provider.authMethods.includes('token');
  const supportsOAuth = provider.authMethods.includes('oauth');
  const showForm = Boolean(snapshot) && provider.available && formOpen && (!replacementId || Boolean(selected));
  const offerCloudSync = cloudSyncable && signedIn && authKind === 'api_key';
  useEffect(() => {
    if (!showForm) {
      if (accountDialog.current?.open) { accountDialog.current.close(); addButton.current?.focus(); }
      return;
    }
    if (!accountDialog.current?.open) accountDialog.current?.showModal();
    const target = form.current?.querySelector<HTMLElement>('input[type="password"]:not(:disabled), button[type="submit"]:not(:disabled)');
    (target ?? form.current?.querySelector<HTMLElement>('.pa-segment [aria-pressed="true"], footer button:not(:disabled)'))?.focus({ preventScroll: true });
  }, [showForm, authKind, formOpen, Boolean(signInPhase)]);
  const perform = async (command: Omit<ProviderAccountCommand, 'expectedRevision'>, credential?: string) => {
    if (!snapshot || busyRef.current) return;
    const current = generation.current;
    poll.current?.pause();
    let reload = false;
    const operation: NonNullable<typeof activeOperation.current> = { id: Math.floor(Math.random() * Number.MAX_SAFE_INTEGER) };
    activeOperation.current = operation;
    const isCurrent = () => generation.current === current && activeOperation.current === operation;
    busyRef.current = true; setBusy(true); setPending({ action: command.action, accountId: command.accountId, accountIds: command.accountIds });
    const oauth = command.authKind === 'oauth';
    if (oauth) setSignInPhase('browser');
    setError(undefined); setNotice(undefined); setSyncWarning(undefined);
    if (command.cloudSync) watchVaultSyncs();
    const release = () => {
      operation.unsubscribe?.();
      operation.unsubscribe = undefined;
      poll.current?.resume(reload);
      busyRef.current = false; setBusy(false); setSignInPhase(undefined); setPending(undefined);
    };
    let saved = false;
    const accountSaved = (next: ProviderAccountSnapshot) => {
      saved = true;
      setSnapshot(next);
      setKey(''); setName(''); setTarget(undefined); setFormOpen(false);
      setNotice(tr(next.cloudSync ? 'provider_vault_syncing' : 'provider_accounts_connected'));
      release();
    };
    try {
      if (oauth) operation.unsubscribe = api.onSignInProgress?.(event => {
        if (saved || !isCurrent() || event.operationId !== operation.id) return;
        // The command still waits for runtime delivery before a pending model
        // can be selected. Close the dialog as soon as local storage confirms.
        if (event.phase === 'saved') accountSaved(event.snapshot);
        else {
          if (event.phase === 'saving') operation.cancelling = false;
          setSignInPhase(event.phase);
        }
      });
      const next = await api.command({ ...command, operationId: operation.id, expectedRevision: snapshot.configRevision }, credential);
      if (!isCurrent()) return;
      if (command.action === 'add' || command.action === 'reconnect') {
        if (!saved) accountSaved(next);
        // The key is saved here and the account is usable now; the cloud sync reports on its own.
        if (next.cloudSync) void vaultSyncResult(next.cloudSync.syncId).then(result => {
          if (generation.current !== current) return;
          if (result.ok) setNotice(tr('provider_vault_synced'));
          else { setNotice(undefined); setSyncWarning(tr('provider_vault_sync_failed', vaultCodeText(result.code))); }
        });
        await onConfigured?.();
        return;
      }
      setSnapshot(next);
      if (command.action === 'set_additional_openai_models') await onModelsChanged?.();
      if (command.action === 'remove') setTarget(undefined);
      if (command.action === 'test') setNotice(tr('provider_accounts_test_success'));
    } catch (cause) {
      if (isCurrent()) {
        if (saved) {
          setNotice(undefined);
          setSyncWarning(tr('provider_accounts_refresh_failed'));
          return;
        }
        if (operation.cancelling) return;
        const message = cause instanceof Error
          ? cause.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '')
          : '';
        setError(message.includes('cancel the active turn before changing engine settings')
          ? tr('provider_accounts_running') : message || tr('provider_accounts_error'));
        reload = true;
      }
    } finally {
      if (isCurrent()) {
        activeOperation.current = undefined;
        if (!saved) release();
      }
    }
  };
  const closeForm = () => {
    if (busy) return;
    setFormOpen(false); setKey(''); setName(''); setTarget(undefined); setError(undefined);
  };
  const openForm = (accountId?: string) => {
    const existing = accounts.find(account => account.accountId === accountId);
    setShowName(false);
    selectTarget('reconnect', existing); setName(existing?.displayName ?? ''); setKey(''); setError(undefined);
    setAuthKind(existing?.authKind ?? (supportsOAuth ? 'oauth' : 'api_key')); setFormOpen(true);
  };
  const move = (from: number, to: number) => {
    if (!sortable || from < 0 || to < 0 || to >= accounts.length || from === to) return;
    const ids = accounts.map(a => a.accountId);
    ids.splice(to, 0, ...ids.splice(from, 1));
    void perform({ action: 'reorder', providerId: accounts[from].providerId, accountIds: ids });
  };
  const dismissForm = () => {
    if (!signInPhase) return closeForm();
    // Once the credential commit begins it must finish, even if the user leaves.
    if (signInPhase === 'saving') { setFormOpen(false); return; }
    const operation = activeOperation.current;
    if (!operation || operation.cancelling) return;
    operation.cancelling = true;
    void api.cancel(operation.id).catch(() => {
      operation.cancelling = false;
      if (activeOperation.current === operation && busyRef.current) setError(tr('desktop_settings_02d84a144f'));
    });
  };
  const submitForm = () => {
    if (formLocked || (authKind === 'api_key' && !key.trim())) return;
    void perform({
      action: replacementId ? 'reconnect' : 'add', accountId: replacementId, providerId: logicalProviderId(provider.id),
      displayName: name.trim() || provider.label, authKind,
      executionBindingId: authKind === 'oauth' ? 'openai-chatgpt' : logicalProviderId(provider.id),
      ...(offerCloudSync && cloudSync ? { cloudSync: true } : {}),
    }, authKind === 'api_key' ? key : undefined);
  };
  const theme = { '--pa-bg': t.surface, '--pa-text': t.text, '--pa-secondary': t.text2, '--pa-border': t.border, '--pa-accent': t.accent, '--pa-link': t.link ?? t.accent, '--pa-ok': t.ok, '--pa-danger': t.danger } as CSSProperties;
  const closeMenu = (menu: HTMLDetailsElement) => {
    menu.open = false;
    menu.querySelector('summary')?.focus({ preventScroll: true });
  };
  const menuAction = (button: HTMLButtonElement, action: () => void) => {
    const menu = button.closest('details');
    if (menu) closeMenu(menu);
    action();
  };
  return <section className="pa-panel" style={theme} aria-label={tr('provider_accounts_accounts')}>
    <header className="pa-section-heading">
      <div className="pa-heading-with-info">
        <h3>{tr('provider_accounts_accounts')} {snapshot && <span className="pa-count">{accounts.length}</span>}</h3>
        <ProviderInfo label={tr('provider_accounts_accounts')}>
          {accounts.length > 1 && <p>{tr('provider_accounts_priority_desc')}</p>}
          {accounts.length > 0 ? <p>{tr('provider_accounts_session_usage_note')}</p> : <p>{tr('provider_accounts_empty_desc')}</p>}
        </ProviderInfo>
      </div>
      <div className="pa-toolbar">
        <button className="pa-icon-button" aria-label={tr('provider_accounts_refresh')} disabled={busy} onClick={() => { setError(undefined); poll.current?.refresh(true); }}><Icon name="refresh" size={16} /></button>
        {provider.available && <button ref={addButton} className="pa-button pa-primary" disabled={mutationBusy} onClick={() => openForm()}><Icon name="plus" size={15} />{tr('provider_accounts_add')}</button>}
      </div>
    </header>
    {running && <p className="pa-dialog-note" role="status">{tr(sortable ? 'provider_accounts_running_sortable' : 'provider_accounts_running')}</p>}
    <DragDropProvider
      sensors={defaults => defaults.map(sensor => sensor === PointerSensor ? accountPointer : sensor)}
      onDragStart={() => { dragStart.current = dragOrder; }}
      onDragEnd={({ canceled, operation: { source, target, position, activatorEvent } }) => {
        const start = dragStart.current;
        dragStart.current = undefined;
        if (canceled || !isSortable(source)) return;
        // The sortable plugin has already moved DOM nodes. A rejected drop
        // needs a fresh list even if React sees no change to the account data.
        if (start !== dragOrder || !sortable) {
          setListVersion(n => n + 1);
          return;
        }
        const from = accounts.findIndex(item => item.accountId === source.id);
        // Rows vary in height. The dragged rectangle can miss the first row
        // even with the pointer over it, or just above the list after scrolling.
        const bounds = list.current?.getBoundingClientRect();
        const { x, y } = position.current;
        const atTop = from > 0 && activatorEvent instanceof PointerEvent && bounds &&
          x >= bounds.left && x <= bounds.right && y >= bounds.top - 40 && y <= bounds.top + firstHeight.current;
        const inside = bounds && x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom + 40;
        const to = atTop ? 0 : source.index;
        if (from >= 0 && to >= 0 && to < accounts.length && from !== to && (target || inside)) move(from, to);
        else if (from !== source.index) setListVersion(n => n + 1);
      }}>
    <div key={listVersion} className="pa-list" ref={list} aria-busy={busy} onPointerDownCapture={event => {
      firstHeight.current = event.currentTarget.firstElementChild?.getBoundingClientRect().height ?? 0;
    }}>
      {!snapshot ? <div className="pa-empty" role="status"><span className="pa-spinner" />{tr('provider_accounts_loading')}</div>
        : accounts.length === 0 ? <div className="pa-empty"><span className="pa-empty-icon"><Icon name="user" size={24} /></span><h4>{tr('provider_accounts_empty')}</h4></div>
        : accounts.map((account, index) => {
          const health = healthByAccount.get(`${account.accountId}:${account.identityGeneration}`);
          const testing = pending?.action === 'test' && pending.accountId === account.accountId;
          const profile = identityFor(account);
          const contact = profile?.email || profile?.login;
          const primary = profile?.name || contact;
          const title = accountTitle(account);
          const generic = isGeneric(account);
          const heading = primary || (generic ? authLabel(account) : undefined);
          const editing = editingAlias === account.accountId;
          const testConnection = () => void perform({ action: 'test', accountId: account.accountId });
          return <AccountRow key={account.accountId} account={account} title={title} index={index} locked={locked} single={accounts.length === 1} sortable={sortable} onTest={testConnection}>
            <ProviderBrandIcon provider={provider} className="pa-account-icon" />
            <div className="pa-account-copy">
              {heading && <div className="pa-identity">
                <strong dir="auto">{heading}</strong>
                {contact && contact !== primary && <span dir="auto">{contact}</span>}
              </div>}
              <input className="pa-name" hidden={!editing && (generic || account.displayName === primary || account.displayName === contact)}
                autoFocus={editing} aria-label={tr('provider_accounts_row_name', index + 1)} key={`${account.accountId}:${account.configRevision}:${editing}`} defaultValue={account.displayName} onFocus={event => { if (editing) event.currentTarget.select(); }} disabled={locked} maxLength={128}
                onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); if (event.key === 'Escape') { event.currentTarget.value = account.displayName; event.currentTarget.blur(); event.stopPropagation(); } }}
                onBlur={event => { if (editing) setEditingAlias(undefined); const displayName = event.currentTarget.value.trim(); if (!displayName) event.currentTarget.value = account.displayName; else if (displayName !== account.displayName) void perform({ action: 'update', accountId: account.accountId, displayName }); }} />
              <div className="pa-meta">{(primary || !generic) && <span>{authLabel(account)}</span>}
                {testing ? <span className="pa-health" role="status"><span className="pa-spinner" />{tr('provider_accounts_testing')}</span>
                  : <AccountStatus key={JSON.stringify([scope, account.identityGeneration])} api={api} account={account} health={health} refresh={identityRefresh} />}
                <ScopedLimits account={account} rows={snapshot.scopedHealth} />
              </div>
              {account.providerId === 'openai' && account.executionBindingId === 'openai' && account.authKind === 'api_key' && (
                <div className="pa-account-models">
                  <label className="pa-account-model-toggle">
                    <span className="pa-switch">
                      <input type="checkbox" role="switch" checked={account.additionalOpenaiModels === true}
                        disabled={locked} onChange={event => void perform({ action: 'set_additional_openai_models', accountId: account.accountId, enabled: event.currentTarget.checked })} />
                      <span />
                    </span>
                    {tr('provider_accounts_additional_openai_models')}
                  </label>
                  <ProviderInfo label={tr('provider_accounts_additional_openai_models')}>
                    <p>{tr('provider_accounts_additional_openai_models_desc')}</p>
                  </ProviderInfo>
                </div>
              )}
              <AccountSessionUsageLines usage={sessionUsageFromIndex(usageByAccount, account)} />
              {routing?.selectedAccountId === account.accountId && routing.identityGeneration === account.identityGeneration && <p className="pa-caption">{tr('provider_accounts_last_used', routing.model, routing.attempt)}</p>}
            </div>
            <div className="pa-account-actions">
              <label className="pa-switch"><input type="checkbox" role="switch" aria-label={`${tr(account.enabled ? 'provider_accounts_disable' : 'provider_accounts_enable')} ${title}`} checked={account.enabled} disabled={locked} onChange={() => void perform({ action: 'enable', accountId: account.accountId, enabled: !account.enabled })} /><span /></label>
              <details className="pa-more" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false; }} onKeyDown={event => { if (event.key === 'Escape') { closeMenu(event.currentTarget); event.stopPropagation(); } }}>
                <summary className="pa-icon-button" aria-label={tr('provider_accounts_more', title)}><Icon name="more" /></summary>
                <div className="pa-menu">
                  <button data-testid={`provider-account-test-${account.accountId}`} disabled={locked} onClick={event => menuAction(event.currentTarget, testConnection)}>{tr('provider_accounts_test')}</button>
                  <button className="pa-rename" disabled={locked} onClick={event => menuAction(event.currentTarget, () => setEditingAlias(account.accountId))}>{tr('desktop_rename')}</button>
                  <button disabled={locked} onClick={event => menuAction(event.currentTarget, () => openForm(account.accountId))}>{tr('provider_accounts_reconnect')}</button>
                  <button className="pa-destructive" disabled={mutationBusy} onClick={event => menuAction(event.currentTarget, () => { setError(undefined); selectTarget('remove', account); })}>{tr('provider_accounts_remove')}</button>
                </div>
              </details>
            </div>
          </AccountRow>;
        })}
    </div>
    </DragDropProvider>
    {logicalProviderId(provider.id) === 'openai' && snapshot && accounts.length > 0 && <div className="pa-billing"><div className="pa-heading-with-info"><h4>{tr('provider_accounts_billing')}</h4><ProviderInfo label={tr('provider_accounts_billing')}><p>{tr('provider_accounts_billing_desc')}</p></ProviderInfo></div><label className="pa-switch"><input type="checkbox" role="switch" aria-label={tr('provider_accounts_billing_allow')} checked={snapshot.providerPolicies?.openai?.allowSubscriptionToMetered === true} disabled={locked} onChange={event => void perform({ action: 'set_policy', providerId: 'openai', allowSubscriptionToMetered: event.currentTarget.checked })} /><span /></label></div>}
    <ProviderFeedback error={showForm || removalId ? undefined : [error, syncWarning].filter(Boolean).join('\n')} notice={showForm || removalId ? undefined : notice} />
    <dialog ref={accountDialog} className="pa-dialog pa-account-dialog" aria-labelledby="pa-form-title" data-dark={t.dark}
      onCancel={event => { event.preventDefault(); dismissForm(); }}>
      {showForm && <form ref={form} aria-labelledby="pa-form-title"
        onKeyDown={event => {
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); dismissForm(); }
        }}
        onSubmit={event => { event.preventDefault(); submitForm(); }}>
        <header>
          <ProviderBrandIcon provider={provider} className="pa-dialog-icon" />
          <div>
            <h3 id="pa-form-title">{tr(replacementId
              ? authKind === 'oauth' ? 'provider_accounts_reconnect' : 'provider_accounts_replace'
              : signInPhase ? 'provider_accounts_add_oauth' : 'provider_accounts_add')}</h3>
            <p>{replacementId ? targetLabel : provider.label}</p>
          </div>
        </header>
        {signInPhase ? <div className="pa-progress pa-sign-in" role="status" aria-atomic="true" data-phase={signInPhase}>
          <span className="pa-sign-in-indicator" aria-hidden="true">
            <span className="pa-spinner" /><Icon name="clock" size={16} />
          </span>
          <div>
            <strong>{tr(signInPhase === 'browser' ? 'provider_accounts_browser_wait'
              : signInPhase === 'exchanging' ? 'provider_accounts_verifying' : 'provider_accounts_saving')}</strong>
            <p>{tr(signInPhase === 'browser' ? 'provider_accounts_auto_close' : 'provider_accounts_close_tab')}</p>
          </div>
        </div> : <>
          {supportsKey && supportsOAuth && !replacementId && <div className="pa-segment" role="group" aria-label={tr('provider_accounts_method')}>
            <button type="button" aria-pressed={authKind === 'oauth'} disabled={busy}
              onClick={() => { setError(undefined); setAuthKind('oauth'); }}>ChatGPT</button>
            <button type="button" aria-pressed={authKind === 'api_key'} disabled={busy}
              onClick={() => { setError(undefined); setAuthKind('api_key'); }}>{tr('provider_accounts_key')}</button>
          </div>}
          {authKind === 'api_key' && <>
            <div className="pa-field">
              <div className="pa-key-heading">
                <label htmlFor="pa-api-key">{tr('provider_accounts_key')}</label>
                {provider.credentialManagementUrl && <span className="pa-key-link">
                  <a href={provider.credentialManagementUrl} target="_blank" rel="noopener noreferrer">{tr('desktop_settings_aab39b9ba5')}</a>
                </span>}
              </div>
              <input id="pa-api-key" type="password" autoComplete="new-password" value={key} onChange={event => setKey(event.target.value)} disabled={busy} required />
            </div>
            {offerCloudSync && <label className="pa-check">
              <input type="checkbox" checked={cloudSync} disabled={busy} onChange={event => {
                setCloudSync(event.target.checked); writeVaultSyncPreference(event.target.checked);
              }} />
              <span>{tr('provider_vault_sync')}<small>{tr('provider_vault_sync_hint')}</small></span>
            </label>}
          </>}
          {busy
            ? <p className="pa-progress" role="status"><span className="pa-spinner" />{tr('provider_accounts_saving')}</p>
            : <p className="pa-dialog-note">{tr(authKind === 'oauth' ? 'provider_accounts_browser_hint' : 'provider_accounts_storage')}</p>}
          {!replacementId && <details className="pa-form-options" open={showName} onToggle={event => setShowName(event.currentTarget.open)}>
            <summary>{tr('provider_accounts_optional_name')}</summary>
            <div className="pa-field">
              <input aria-label={tr('provider_accounts_optional_name')} autoComplete="off" value={name}
                onChange={event => setName(event.target.value)} disabled={busy} maxLength={128} placeholder={provider.label} />
            </div>
          </details>}
          {running && replacementId && !busy && <p className="pa-dialog-note" role="status">{tr('provider_accounts_running')}</p>}
        </>}
        {error && <p className="pa-feedback pa-error" role="alert">{error}</p>}
        <footer>
          <button type="button" className="pa-button" disabled={busy && !signInPhase} onClick={dismissForm}>
            {tr(signInPhase === 'saving' ? 'common_close' : signInPhase ? 'provider_accounts_cancel_login' : 'provider_accounts_cancel')}
          </button>
          {!signInPhase && <button type="submit" className="pa-button pa-primary"
            disabled={formLocked || (authKind === 'api_key' && !key.trim())}>
            {tr(replacementId ? authKind === 'oauth' ? 'provider_accounts_reconnect' : 'provider_accounts_save'
              : authKind === 'oauth' ? 'provider_accounts_add_oauth' : 'provider_accounts_add_key')}
          </button>}
        </footer>
      </form>}
    </dialog>
    <dialog ref={confirmation} className="pa-dialog" aria-labelledby="pa-remove-title" onCancel={event => { event.preventDefault(); if (!busy) { setError(undefined); setTarget(undefined); } }} onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation(); }}><h3 id="pa-remove-title">{tr('provider_accounts_remove')} {targetLabel}?</h3><p className="pa-dialog-note">{tr('provider_accounts_remove_hint')}</p>{error && <p className="pa-feedback pa-error" role="alert">{error}</p>}<footer><button className="pa-button" disabled={busy} onClick={() => { setError(undefined); setTarget(undefined); }}>{tr('provider_accounts_cancel')}</button><button className="pa-button pa-danger-button" disabled={mutationBusy || !selected} onClick={() => removalId && selected && void perform({ action: 'remove', accountId: removalId })}>{tr('provider_accounts_remove')}</button></footer></dialog>
  </section>;
}
