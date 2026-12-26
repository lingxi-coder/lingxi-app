import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react';
import { logicalProviderId, type ProviderDisplayIdentity } from '../../shared/providerAccounts';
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
import './SidebarModelButton.css';

type Props = {
  bridge: Pick<UseBridge, 'desktop' | 'activeSession' | 'bootstrap' | 'providerAccounts' | 'running' | 'connected'>;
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
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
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

  const savedNames = bridge.providerAccounts?.displayIdentities;
  const scope = snapshot?.storeScope;
  const revision = snapshot?.configRevision;
  const [profiles, setProfiles] = useState<{ scope: string; revision: number; rows: ProviderDisplayIdentity[] }>();
  useEffect(() => {
    if (!open || !savedNames || !scope || revision === undefined) return;
    let current = true;
    const providers = [...new Set(snapshot?.accounts.map(account => account.providerId))]
      .filter(id => id === 'openai' || id === 'github-copilot');
    void Promise.all(providers.map(id => savedNames(id, scope, revision, 'saved').catch(() => [])))
      .then(groups => { if (current) setProfiles({ scope, revision, rows: groups.flat() }); });
    return () => { current = false; };
  }, [open, savedNames, scope, revision, snapshot?.accounts]);

  const choice = state?.choice && state.choice.executionBindingId === modelBinding(model.reference) ? state.choice : undefined;
  const visibility = bridge.bootstrap?.settings.modelPickerVisibility;
  const identities = profiles && profiles.scope === scope && profiles.revision === revision ? profiles.rows : undefined;
  const { rows, available } = useMemo(() => sessionProviders(model.reference, snapshot, desktop.providerModelCatalog,
    visibility, choice?.order, identities), [model.reference, snapshot, desktop.providerModelCatalog, visibility, choice?.order, identities]);
  const currentRows = useMemo(() => sessionAccountRows(model.reference, snapshot, choice?.order),
    [model.reference, snapshot, choice?.order]);
  const subscriptions = currentRows.filter(row => isSubscription(row.account) && row.account.enabled).map(row => identityOf(row.account));
  const pinned = choice?.pinned;
  const selected = rows.find(row => sameAccount(row.account, pinned) && choice?.storeScope === scope);
  const lastUsed = rows.find(row => sameAccount(row.account, state?.lastUsed));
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

  const locked = !state || saving || bridge.running || !bridge.connected || !sessionAccount || !sessionId;
  const close = () => { popup.current?.hidePopover(); trigger.current?.focus(); };

  async function save(request: SessionAccountRequest, keepOpen = false) {
    if (locked || !sessionId || !sessionAccount) return;
    setSaving(true);
    setFailed(false);
    setConfirm(undefined);
    try {
      const result = await sessionAccount(sessionId, request);
      setState(result);
      if (!keepOpen) close();
    } catch { setFailed(true); }
    finally { setSaving(false); }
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

  function move(index: number, by: number) {
    const order = [...subscriptions];
    [order[index], order[index + by]] = [order[index + by], order[index]];
    choose(undefined, order, true);
  }

  return <>
    <button ref={trigger} type="button" className="desktop-rail-button desktop-rail-model" title={title}
      aria-label={tr('session_account_title') + ' · ' + title} aria-haspopup="dialog" aria-expanded={open}
      {...{ popovertarget: id }}>
      {provider ? <ProviderBrandIcon provider={provider} className="desktop-rail-model-brand" /> : <Icon name="spark" size={20} />}
    </button>
    <div ref={popup} id={id} {...{ popover: 'auto' }} role="dialog" aria-label={tr('session_account_title')}
      className="session-account-popup no-drag" aria-busy={saving}
      style={{ background: t.surface, color: t.text, borderColor: t.border, '--account-muted': t.text3,
        '--account-hover': t.surfaceHover, '--account-line': t.border, '--account-accent': t.accent } as CSSProperties}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          if (confirm) setConfirm(undefined);
          else close();
        }
      }}>
      {open && <>
        <header><strong>{tr('session_account_title')}</strong>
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
          <div className="session-provider-list">
            {rows.map((row, i) => {
              const { account, provider: entry, label: name, targetModel, modelLabel } = row;
              const index = subscriptions.findIndex(item => sameAccount(item, account));
              const checked = active === row;
              const methodLabel = isSubscription(account) ? tr('provider_accounts_subscription')
                : entry.label + (account.authKind === 'api_key' ? ' · ' + tr('provider_accounts_key') : '');
              const caption = targetModel ? modelLabel : tr('session_account_unavailable');
              return <div className="session-account-row" key={account.accountId}>
                {i > 0 && rows[i - 1].provider.id !== entry.id && <hr />}
                <button type="button" className="session-account-choice" disabled={locked || !targetModel}
                  aria-current={checked || undefined} aria-pressed={selected === row} title={[methodLabel, name, caption].join(' · ')}
                  onClick={() => selected === row && targetModel === model.reference ? close() : choose(row)}>
                  <ProviderBrandIcon provider={entry} className="desktop-rail-model-brand" />
                  <span className="session-provider-label">
                    <strong>{methodLabel}</strong>
                    <span className="session-provider-summary"><small>{name}</small><small>{caption}</small></span>
                  </span>
                  {checked && <Icon name="check" size={15} color={t.accent} stroke={2.1} />}
                </button>
                {!pinned && index >= 0 && subscriptions.length > 1 && [-1, 1].map(by =>
                  index + by >= 0 && index + by < subscriptions.length &&
                  <button key={by} type="button" className="session-account-move" disabled={locked || !automatic || !isSubscription(automatic)}
                    title={tr(by < 0 ? 'provider_accounts_move_up' : 'provider_accounts_move_down', name)}
                    aria-label={tr(by < 0 ? 'provider_accounts_move_up' : 'provider_accounts_move_down', name)}
                    onClick={() => move(index, by)}>
                    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                      <path d={by < 0 ? 'm4 10 4-4 4 4' : 'm4 6 4 4 4-4'} />
                    </svg>
                  </button>)}
              </div>;
            })}
            {!!available.length && <>
              <h4>{tr('provider_accounts_configuration_unconfigured')}</h4>
              {available.map(entry => <button type="button" key={entry.id} className="session-provider-connect"
                title={tr('desktop_chat_connect_provider', entry.label)}
                onClick={() => { close(); onOpenSettings(entry.custom ? 'custom-providers' : 'provider-credentials', entry.id); }}>
                <ProviderBrandIcon provider={entry} className="desktop-rail-model-brand" />
                <span>{entry.label}</span><Icon name="plus" size={14} />
              </button>)}
            </>}
          </div>
          {sessionAccount && sessionId && currentRows.length > 0 && <>
            <hr />
            <button className="session-account-auto" type="button" disabled={locked || !automatic}
              aria-pressed={!!state && !pinned} onClick={() => choose()}>
              <svg aria-hidden="true" viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M6 16V4m-3 3 3-3 3 3m5-3v12m-3-3 3 3 3-3" />
              </svg>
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
