import { lazy, Suspense, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { AccountStatus } from './AccountStatus';
import { AccountKeyUsage } from './AccountKeyUsage';
import { accountUsageByAccount } from '../../shared/accountUsage';
import { canDisplayProviderIdentity, logicalProviderId, type ProviderDisplayIdentity } from '../../shared/providerAccounts';
import { providerById } from '../../shared/providers';
import { identityOf, isSubscription, modelBinding, needsMeteredConfirmation, sameAccount, sessionAccountRows,
  type AccountIdentity, type SessionAccountRequest, type SessionAccountState } from '../../shared/sessionModelAccount';
import type { UseBridge } from '../bridge/bridgeTypes';
import { sessionProviders } from '../bridge/sessionProviders';
import { modelReference } from '../bridge/modelCatalog';
import { tr } from '../i18n/locale';
import { useT } from '../theme/ThemeContext';
import { Icon } from './Icon';
import { ProviderBrandIcon } from './settings/pages/ProviderBrandIcon';
import { useSessionAccountGestures } from './useSessionAccountGestures';
import './SidebarModelButton.css';

import type { AccountDialogRequest } from './settings/pages/ProviderAccounts';

const AccountDialog = lazy(async () => ({ default: (await import('./settings/pages/ProviderAccounts')).ProviderAccounts }));

const brandNames = new Map([['qwen', 'Qwen'], ['minimax', 'MiniMax'], ['xai', 'xAI']]);

type Props = {
  bridge: Pick<UseBridge, 'desktop' | 'cost' | 'activeSession' | 'bootstrap' | 'providerAccounts' | 'running' | 'connected' | 'refreshModelPicker'>;
  onOpenSettings(pageId: string, providerId?: string): void;
};

export function SidebarModelButton({ bridge, onOpenSettings }: Props) {
  const t = useT();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const requestId = useRef(0);
  const [state, setState] = useState<SessionAccountState>();
  const [open, setOpen] = useState(false);
  const queuedOrder = useRef<SessionAccountRequest | undefined>(undefined);
  const [pendingOrder, setPendingOrder] = useState<{ sessionId: string; request: SessionAccountRequest }>();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [dialog, setDialog] = useState<AccountDialogRequest>();
  const [authRequired, setAuthRequired] = useState<Set<string>>(() => new Set());
  const [confirm, setConfirm] = useState<{ request: SessionAccountRequest; name: string; model?: string }>();
  const { desktop } = bridge;
  const sessionId = bridge.activeSession?.sessionId;
  const sessionAccount = bridge.providerAccounts?.sessionAccount;
  const snapshot = bridge.bootstrap?.providerAccountSnapshot;
  const model = modelReference(desktop.currentModel ?? '');
  const detail = desktop.modelDetails?.find(row => row.reference === model.reference);
  const binding = model.providerId ?? detail?.provider_id;
  const provider = providerById(binding === 'builtin' ? 'anthropic' : logicalProviderId(binding ?? ''));
  const label = desktop.currentModelSource ? modelReference(desktop.currentModelSource).label : detail?.display_name?.trim() || model.label;
  const method = binding === 'openai-chatgpt' ? tr('provider_accounts_subscription')
    : binding === 'openai' ? tr('provider_accounts_key') : undefined;

  useEffect(() => {
    const element = popup.current;
    const toggle = () => {
      const visible = !!element?.matches(':popover-open');
      setOpen(visible);
      setAuthRequired(new Set());
      setConfirm(undefined);
      setFailed(false);
    };
    element?.addEventListener('toggle', toggle);
    return () => element?.removeEventListener('toggle', toggle);
  }, []);

  useEffect(() => {
    if (!sessionAccount || !sessionId || !bridge.connected || saving) return;
    const token = ++requestId.current;
    void sessionAccount(sessionId).then(next => {
      if (token === requestId.current) setState(next);
    }).catch(() => {
      if (token === requestId.current) { setState(undefined); setFailed(true); }
    });
    return () => { requestId.current++; };
  }, [sessionAccount, sessionId, bridge.connected, bridge.running, open, saving, model.reference, snapshot?.configRevision]);

  useEffect(() => {
    if (open) void bridge.providerAccounts?.snapshot?.().catch(() => setFailed(true));
  }, [open, bridge.providerAccounts?.snapshot]);

  const readNames = bridge.providerAccounts?.displayIdentities;
  const scope = snapshot?.storeScope;
  const revision = snapshot?.configRevision;
  const [profiles, setProfiles] = useState<{ scope: string; revision: number; rows: ProviderDisplayIdentity[] }>();
  // A snapshot refresh on open can return a new object for the same directory.
  // Do not issue a second round of profile requests for unchanged slots.
  const profileSlots = JSON.stringify(snapshot?.accounts.filter(a => ['openai', 'github-copilot'].includes(a.providerId)
    && canDisplayProviderIdentity(snapshot, a)).map(a => ({ ...identityOf(a), provider: a.providerId,
      lookup: a.enabled && a.authKind === 'api_key' })) ?? []);
  useEffect(() => {
    if (!open || !readNames || !scope || revision === undefined) return;
    let current = true;
    const slots: (AccountIdentity & { provider: string; lookup: boolean })[] = JSON.parse(profileSlots);
    const providers = [...new Set(slots.map(slot => slot.provider))];
    const results = new Map<string, ProviderDisplayIdentity[]>();
    const publish = (id: string, rows: ProviderDisplayIdentity[]) => {
      results.set(id, rows);
      setProfiles({ scope, revision, rows: Array.from(results.values()).flat() });
    };
    for (const id of providers) {
      void readNames(id, scope, revision, 'saved').catch(() => []).then(async saved => {
        if (!current) return;
        publish(id, saved);
        if (!slots.some(slot => slot.provider === id && slot.lookup && !saved.some(row => sameAccount(row, slot)))) return;
        const found = await readNames(id, scope, revision).catch(() => []);
        if (current && found.length) publish(id, found);
      });
    }
    return () => { current = false; };
  }, [open, readNames, scope, revision, profileSlots]);

  const choice = state?.choice && state.choice.executionBindingId === modelBinding(model.reference) ? state.choice : undefined;
  const preview = pendingOrder && pendingOrder.sessionId === sessionId && pendingOrder.request.model === model.reference
    && pendingOrder.request.storeScope === scope && pendingOrder.request.configRevision === revision ? pendingOrder.request : undefined;
  const order = preview?.order ?? choice?.order;
  const visibility = bridge.bootstrap?.settings.modelPickerVisibility;
  const identities = profiles && profiles.scope === scope && profiles.revision === revision ? profiles.rows : undefined;
  const { rows, available } = useMemo(() => sessionProviders(model.reference, snapshot, desktop.providerModelCatalog,
    visibility, order, identities), [model.reference, snapshot, desktop.providerModelCatalog, visibility, order, identities]);
  const currentRows = useMemo(() => sessionAccountRows(model.reference, snapshot, order),
    [model.reference, snapshot, order]);
  const usage = useMemo(() => {
    const ids = new Set(open ? rows.filter(row => row.account.authKind === 'api_key').map(row => row.account.providerId) : []);
    return new Map([...ids].map(id => [id, accountUsageByAccount(bridge.cost?.by_account, id)]));
  }, [rows, open, bridge.cost?.by_account]);
  const subscriptions = currentRows.filter(row => isSubscription(row.account) && row.account.enabled).map(row => identityOf(row.account));
  const positions = useRef(new Map<HTMLElement, number>());
  const orderKey = JSON.stringify(subscriptions);
  useLayoutEffect(() => {
    const before = positions.current;
    positions.current = new Map();
    if (!open || !popup.current || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    for (const row of popup.current.querySelectorAll<HTMLElement>('.session-account-row')) {
      const start = before.get(row);
      if (start === undefined) continue;
      row.getAnimations().forEach(animation => animation.cancel());
      const delta = start - row.getBoundingClientRect().top;
      if (delta) row.animate([{ transform: `translateY(${delta}px)` }, { transform: 'none' }],
        { duration: 240, easing: 'cubic-bezier(.2,.85,.25,1)' });
    }
  }, [open, orderKey]);
  const pinned = choice?.pinned;
  const selected = rows.find(row => sameAccount(row.account, pinned) && choice?.storeScope === scope);
  const lastUsed = preview ? undefined : rows.find(row => sameAccount(row.account, state?.lastUsed));
  const automatic = currentRows.find(row => row.eligible)?.account;
  const active = pinned ? selected : lastUsed ?? rows.find(row => row.targetModel === model.reference);
  const subscriptionHint = snapshot?.providerPolicies?.openai?.allowSubscriptionToMetered
    && currentRows.some(row => row.eligible && row.account.authKind === 'api_key')
    ? tr('session_account_fallback') : tr('session_account_prefer');
  const title = [label, method ?? provider?.label ?? detail?.provider_label, active?.label].filter(Boolean).join(' · ');
  const ready = !!state;
  useEffect(() => {
    if (open && ready && !confirm && !saving) {
      popup.current?.querySelector('.session-account-choice[aria-current="true"]')?.scrollIntoView({ block: 'nearest' });
    }
  }, [open, ready, confirm, saving, active?.account.accountId]);

  const unavailable = !state || bridge.running || !bridge.connected || !sessionAccount || !sessionId;
  const locked = unavailable || saving;
  const close = () => { popup.current?.hidePopover(); trigger.current?.focus(); };

  async function save(request: SessionAccountRequest, keepOpen = false) {
    if (unavailable || !sessionId || !sessionAccount) return;
    if (keepOpen) {
      setPendingOrder({ sessionId, request });
      if (saving) {
        queuedOrder.current = request;
        return;
      }
    } else if (saving) return;
    setSaving(true);
    setFailed(false);
    setConfirm(undefined);
    try {
      let next: SessionAccountRequest | undefined = request;
      while (next) {
        queuedOrder.current = undefined;
        setState(await sessionAccount(sessionId, next));
        next = queuedOrder.current;
      }
      if (!keepOpen) close();
    } catch { setFailed(true); }
    finally { queuedOrder.current = undefined; setPendingOrder(undefined); setSaving(false); }
  }

  function choose(row?: typeof rows[number], order: AccountIdentity[] = choice?.order.filter(
    item => rows.some(entry => entry.account.enabled && sameAccount(entry.account, item))) ?? [], reorder = false) {
    const target = row?.account ?? automatic;
    if (!snapshot || !target || (row && !row.targetModel)) return;
    const request: SessionAccountRequest = { model: model.reference, storeScope: snapshot.storeScope,
      configRevision: snapshot.configRevision, pinned: row ? identityOf(target) : null, order,
      ...(row && { targetModel: row.targetModel }) };
    if (needsMeteredConfirmation(target, !!row, model.reference)) {
      const preview = row ?? rows.find(entry => entry.account === target);
      setConfirm({ request, name: preview ? [preview.provider.label, preview.label].filter((part, i, list) =>
        list.indexOf(part) === i).join(' · ') : target.displayName, model: preview?.modelLabel });
    } else void save(request, reorder);
  }

  const canReorder = subscriptions.length > 1 && !unavailable && (!saving || !!preview)
    && (pinned ? !!selected && isSubscription(selected.account) && selected.targetModel === model.reference
      : !!automatic && isSubscription(automatic));
  const gestures = useSessionAccountGestures(
    JSON.stringify([open, !!confirm, sessionId, scope, revision, model.reference, orderKey, canReorder, unavailable]),
    locked, move);

  function move(from: number, to: number) {
    if (!canReorder || !subscriptions[from] || !subscriptions[to] || from === to) return;
    // Sample the live presentation so reversing a move never jumps to its destination.
    popup.current?.querySelectorAll<HTMLElement>('.session-account-row').forEach(row => {
      positions.current.set(row, row.getBoundingClientRect().top);
    });
    const order = [...subscriptions];
    order.splice(to, 0, ...order.splice(from, 1));
    choose(selected, order, true);
  }

  useEffect(() => {
    if (dialog && dialog.snapshot.storeScope !== scope) setDialog(undefined);
  }, [dialog, scope]);
  const dialogId = dialog && logicalProviderId(dialog.account.executionBindingId);
  const dialogProvider = dialogId && (providerById(dialogId) ?? {
    ...providerById('openai')!, id: dialogId, label: dialogId, credentialManagementUrl: '',
    authMethod: 'api_key' as const, authMethods: ['api_key'] as const,
  });
  return <>
    {dialog && dialogProvider && bridge.providerAccounts && dialog.snapshot.storeScope === scope &&
      <Suspense fallback={null}>
        <AccountDialog api={bridge.providerAccounts} provider={dialogProvider} running={bridge.running}
          dialogRequest={dialog} onDismiss={() => { setDialog(undefined); trigger.current?.focus(); }}
          onConfigured={() => bridge.refreshModelPicker('manual')} onModelsChanged={() => bridge.refreshModelPicker('manual')} />
      </Suspense>}
    <button ref={trigger} type="button" className="desktop-rail-button desktop-rail-model" title={title}
      aria-label={tr('session_account_title') + ' · ' + title} aria-haspopup="dialog" aria-expanded={open}
      {...{ popovertarget: id }}>
      {provider ? <ProviderBrandIcon provider={provider} className="desktop-rail-model-brand" /> : <Icon name="spark" size={20} />}
    </button>
    <div ref={popup} id={id} {...{ popover: 'auto' }} role="dialog" aria-label={tr('session_account_title')}
      className="session-account-popup no-drag" aria-busy={saving}
      style={{ '--account-surface': t.surface, '--account-danger': t.danger, '--account-warn': t.warn, color: t.text, borderColor: t.border, '--account-muted': t.text2,
        '--account-hover': t.surfaceHover, '--account-line': t.border, '--account-accent': t.accent } as CSSProperties}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          if (confirm) setConfirm(undefined);
          else if (gestures.dismiss()) {
            const opener = gestures.expanded ?? gestures.revealed;
            if (opener) document.getElementById(opener)?.focus({ preventScroll: true });
          } else close();
        }
      }}>
      {open && <>
        <header><strong>{tr('session_account_title')}</strong>
          {saving && <small role="status">{tr('provider_accounts_saving')}</small>}
          <button type="button" aria-label={tr('common_close')} onClick={close}><Icon name="x" size={14} /></button>
        </header>
        {confirm ? <div className="session-account-confirm">
          <strong>{tr('session_account_confirm_title', confirm.name)}</strong>
          {confirm.model && <small>{confirm.model}</small>}
          <p>{tr('session_account_confirm_body')}</p>
          <footer>
            <button type="button" autoFocus onClick={() => setConfirm(undefined)}>{tr('common_cancel')}</button>
            <button type="button" disabled={locked} onClick={() => void save({ ...confirm.request, confirmMetered: true })}>{tr('session_account_confirm')}</button>
          </footer>
        </div> : <>
          <div ref={gestures.list} className="session-provider-list">
            {rows.map((row, i) => {
              const { account, provider: entry, label: name, targetModel, modelLabel } = row;
              const index = subscriptions.findIndex(item => sameAccount(item, account));
              const checked = active === row;
              const sortable = canReorder && index >= 0;
              const buttonId = id + '-account-' + row.directoryIndex;
              const expanded = gestures.expanded === buttonId;
              const revealed = gestures.revealed === buttonId;
              const caption = targetModel ? modelLabel : tr('session_account_unavailable');
              const health = snapshot?.health.filter(h => sameAccount(h, account)).sort((a, b) => b.healthRevision - a.healthRevision)[0];
              const contact = row.email && row.email !== name ? row.email : undefined;
              const summary = contact && name.endsWith(' · ' + contact) ? name.slice(0, -contact.length - 3) : name;
              const methodLabel = isSubscription(account) ? tr('provider_accounts_subscription')
                : [summary !== entry.label && entry.label, account.authKind === 'api_key' && tr('provider_accounts_key')]
                    .filter(Boolean).join(' · ');
              const usageApi = account.authKind === 'api_key' && account.enabled && bridge.providerAccounts;
              const rowId = JSON.stringify([scope, account.accountId, account.identityGeneration]);
              const reconnect = account.enabled && (health?.status === 'needs_auth' || authRequired.has(rowId));
              const showDialog = (action: AccountDialogRequest['action']) => {
                if (locked || !snapshot || !bridge.providerAccounts) return;
                close();
                setDialog({ action, account, snapshot });
              };
              return <div className="session-account-row" key={rowId} data-order-index={sortable ? index : undefined}>
                {i > 0 && rows[i - 1].provider.id !== entry.id && <hr />}
                <div className="session-account-strip" onWheel={gestures.onWheel}>
                  <button id={buttonId} type="button" className="session-account-choice" {...gestures.pointerHandlers}
                    data-sortable={sortable || undefined}
                    aria-keyshortcuts={sortable ? 'Delete Alt+ArrowUp Alt+ArrowDown' : 'Delete'}
                    onKeyDown={event => {
                      if (event.key === 'Delete' && !locked) {
                        event.preventDefault();
                        gestures.reveal(event.currentTarget);
                        return;
                      }
                      if (!sortable || !event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
                      event.preventDefault();
                      move(index, index + (event.key === 'ArrowUp' ? -1 : 1));
                    }}
                    onContextMenu={event => { if (sortable) event.preventDefault(); }}
                    aria-current={checked || undefined} aria-expanded={expanded} aria-controls={expanded ? buttonId + '-options' : undefined}
                    title={[methodLabel, summary, contact, caption].filter(Boolean).join(' · ')}
                    onClick={event => gestures.toggle(buttonId, event.detail)}>
                    <ProviderBrandIcon provider={entry} className="desktop-rail-model-brand" />
                    <span className="session-provider-label">
                      <span className="session-provider-summary">
                        <strong dir="auto">{summary}</strong>
                        {checked && <Icon name="check" size={15} color={t.accent} stroke={2.1} />}
                        <small>{caption}</small>
                        <span className="session-account-chevron" aria-hidden="true"><Icon name="chevronR" size={13} stroke={2} /></span>
                      </span>
                      {usageApi ? <AccountKeyUsage api={usageApi} account={account} method={methodLabel} contact={contact}
                        session={usage.get(account.providerId)?.get(account.accountId)?.get(account.identityGeneration)} />
                        : (methodLabel || contact) && <small>{methodLabel}{contact && <>{methodLabel && ' · '}<bdi>{contact}</bdi></>}</small>}
                      {bridge.providerAccounts && isSubscription(account) &&
                        <AccountStatus compact api={bridge.providerAccounts} account={account} health={health} onAuthRequired={required => {
                          setAuthRequired(previous => {
                            if (previous.has(rowId) === required) return previous;
                            const next = new Set(previous);
                            if (required) next.add(rowId); else next.delete(rowId);
                            return next;
                          });
                        }} />}
                      {account.authKind === 'api_key' && account.enabled && health && health.status !== 'ready' &&
                        <small data-status={health.status}>{tr(health.status === 'needs_auth' ? 'provider_accounts_limit_invalid' : 'provider_accounts_health_' + health.status)}</small>}
                      {account.authKind === 'api_key' && !account.enabled && <small>{tr('provider_accounts_health_disabled')}</small>}
                    </span>
                  </button>
                  <button type="button" className="session-account-remove" disabled={!revealed || locked}
                    aria-hidden={!revealed} onClick={() => showDialog('remove')}>{tr('provider_accounts_remove')}</button>
                </div>
                <AccountOptions open={expanded} buttonId={buttonId}>
                  {() => <>
                    {reconnect ? <button type="button" className="session-account-reconnect" disabled={locked}
                      onClick={() => showDialog('reconnect')}><Icon name="refresh" size={14} />{tr('provider_accounts_reconnect')}</button>
                      : <div className="session-account-models">
                        {row.modelOptions.map(({ reference, label }) => {
                          const pinnedModel = selected === row && reference === model.reference;
                          return <button type="button" className="session-account-model" key={reference}
                            disabled={locked} aria-pressed={pinnedModel} title={reference}
                            onClick={() => pinnedModel ? close() : choose({ ...row, targetModel: reference, modelLabel: label })}>
                            <span>{label}</span>
                            {pinnedModel && <Icon name="check" size={14} color={t.accent} stroke={2} />}
                          </button>;
                        })}
                      </div>}
                    <div className="session-account-actions">
                      <button type="button" onClick={() => {
                        close();
                        onOpenSettings(providerById(entry.id) ? 'provider-credentials' : 'custom-providers', entry.id);
                      }}>{tr('session_account_manage')}</button>
                      <button type="button" disabled={locked} onClick={() => showDialog('remove')}>{tr('provider_accounts_remove')}</button>
                    </div>
                  </>}
                </AccountOptions>
              </div>;
            })}
            {!!available.length && <>
              <h4>{tr('provider_accounts_configuration_unconfigured')}</h4>
              {available.map(entry => {
                const label = entry.custom ? entry.label : brandNames.get(entry.label) ?? entry.label;
                return <button type="button" key={entry.id} className="session-provider-connect"
                  title={tr('desktop_chat_connect_provider', label)}
                  onClick={() => { close(); onOpenSettings(entry.custom ? 'custom-providers' : 'provider-credentials', entry.id); }}>
                  <ProviderBrandIcon provider={entry} className="desktop-rail-model-brand" />
                  <span>{label}</span><Icon name="plus" size={15} />
                </button>;
              })}
            </>}
          </div>
          {sessionAccount && sessionId && currentRows.length > 0 && <>
            <hr />
            <button className="session-account-auto" type="button" disabled={locked || !automatic}
              aria-pressed={!!state && !pinned} onClick={() => choose()}>
              <span>{tr('session_account_auto')}{!pinned && active && ' · ' + active.label}
                {automatic && isSubscription(automatic) && <small>{subscriptionHint}</small>}
              </span>
            </button>
          </>}
          {failed || (pinned && selected?.targetModel !== model.reference) ? <div role="alert" className="session-account-note" style={{ color: t.danger }}>
            {tr(failed ? 'session_account_failed' : 'session_account_stale')}</div>
            : bridge.running && <small className="session-account-note">{tr('session_account_busy')}</small>}
          <button className="session-account-manage" type="button" onClick={() => {
            close();
            onOpenSettings(!provider && binding ? 'custom-providers' : 'provider-credentials', provider?.id);
          }}>
            <Icon name="cog" size={15} />{tr('session_account_manage')}
          </button>
        </>}
      </>}
    </div>
  </>;
}

// Mount only the open list (a provider can offer hundreds of models). Keep it
// inert during collapse and reverse from the current height on a second click.
function AccountOptions({ open, buttonId, children }: { open: boolean; buttonId: string; children: () => ReactNode }) {
  const [present, setPresent] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const panel = ref.current;
    if (!panel) return;
    panel.inert = !open;
    const from = present ? panel.getBoundingClientRect().height : 0;
    panel.getAnimations().forEach(animation => animation.cancel());
    const to = open ? panel.scrollHeight : 0;
    if (open) setPresent(true);
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const finish = () => {
      if (open) panel.parentElement?.scrollIntoView({ block: 'nearest', behavior: reduced ? 'instant' : 'smooth' });
      else setPresent(false);
    };
    if (reduced) return finish();
    const animation = panel.animate([{ height: from + 'px' }, { height: to + 'px' }],
      { duration: open ? 220 : 170, easing: 'cubic-bezier(.2,.8,.25,1)', fill: 'both' });
    animation.onfinish = () => {
      if (open) animation.cancel();
      finish();
    };
    return () => { animation.onfinish = null; };
  }, [open]);
  return open || present ? <div ref={ref} className="session-account-options" id={buttonId + '-options'}
    role="group" aria-labelledby={buttonId}>{children()}</div> : null;
}
