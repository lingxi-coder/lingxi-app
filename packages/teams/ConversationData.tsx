import { useCallback, useEffect, useRef, useState } from 'react';
import type { TeamsApi } from './index.js';
import { dataText } from './data-text.js';
import { datasetErrorText } from './dataset-errors.js';
import { useTeamsText } from './i18n.js';
import { Dialog, Icon, PopupMenu } from './ui.js';
import { invalidateVisualizationGrant, type TeamVisualization, type VisualizationScope } from './visualization.js';

type Access = 'live' | 'edit';
type Grant = { dataset: string; grant: string; title: string; mode: Access; canManage: boolean; canChangeMode: boolean; renewal?: string };
type Proposal = {
  id: string; title: string; action: 'create' | 'insert' | 'patch'; dataset?: string; record?: string;
  fields?: { id: string; label: string; type: string }[]; value?: Record<string, unknown>; previous?: Record<string, unknown>;
  saving?: boolean; savingMode?: Access; requester: string; botName: string; sharedBotId: string; teamOwned: boolean; canDecide: boolean; expiresAt: number;
};
type PendingAccess = { dataset: string; title?: string; grant: string; mode: Access | 'revoke'; operation: string };
type Listing = { grants: Grant[]; proposals: Proposal[]; pendingAccess?: PendingAccess[] };
type Props = { api: TeamsApi; scope: VisualizationScope; locale: string; title: string; participantName?(uid: string): string };
type Target = { messageId: string; alias: string };
type Change = { action: 'access'; dataset: string; grant: string; mode: Access | 'revoke'; operation: string; renewal?: string }
  | { action: 'decide'; id: string; decision: 'approve' | 'deny'; mode?: Access };
const reason = (error: unknown) => error instanceof Error ? error.message : 'DATA_UNAVAILABLE';

// The in-chat prompt and the conversation dialog can be mounted together.
const observers = new Set<(api: TeamsApi, key: string) => void>();
function visibleProposals(list?: Listing) {
  return list?.proposals.filter(item => item.canDecide === true && item.expiresAt > Date.now()) ?? [];
}

// Keep the operation and decision fixed when the response is lost. Never
// assume a successful UI update grants access; re-read the service's list.
function useConversationData({ api, scope }: Props, target?: Target, latest?: number) {
  const pendingOnly = latest !== undefined;
  const { teamId, conversationId, generation } = scope;
  const scopeKey = JSON.stringify([teamId, generation, conversationId]);
  const [list, setList] = useState<Listing>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [changed, setChanged] = useState(false);
  const active = useRef<AbortController>();
  const inFlight = useRef(false);
  const retry = useRef<Change>();
  const request = useCallback(<T,>(body: Change | ({ action: 'list'; pendingOnly?: true } & Partial<Target>), signal?: AbortSignal) =>
    api.datasets!<T>({ action: 'conversationData', teamId, conversationId, generation, request: body }, signal),
  [api, teamId, conversationId, generation]);
  const refresh = useCallback(async () => {
    if (inFlight.current) return;
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    try {
      const data = await request<Listing>({ action: 'list', ...target, ...(pendingOnly ? { pendingOnly: true } : {}) }, controller.signal);
      if (controller.signal.aborted) return;
      if (!Array.isArray(data?.grants) || !Array.isArray(data?.proposals)) throw new Error('DATA_UNAVAILABLE');
      setList(data);
      if (!retry.current) setError('');
    } catch (failure) {
      if (controller.signal.aborted) return;
      setList(undefined);
      setError(reason(failure));
    }
  }, [request, target, pendingOnly]);
  useEffect(() => () => active.current?.abort(), [request]);
  useEffect(() => {
    const invalidate = (source: TeamsApi, key: string) => {
      if (source === api && key === scopeKey) void refresh();
    };
    observers.add(invalidate);
    return () => { observers.delete(invalidate); };
  }, [api, scopeKey, refresh]);
  useEffect(() => {
    const check = () => { if (!document.hidden) void refresh(); };
    check();
    document.addEventListener('visibilitychange', check);
    // A proposal may arrive after the message snapshot or without a new
    // message. Only poll the active conversation, never every visible card.
    const timer = pendingOnly ? window.setInterval?.(check, 20000) : undefined;
    return () => { document.removeEventListener('visibilitychange', check); if (timer !== undefined) window.clearInterval(timer); };
  }, [refresh, latest, pendingOnly]);
  const send = async (change: Change) => {
    if (inFlight.current) return;
    inFlight.current = true;
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    setChanged(false);
    const old = retry.current;
    const command = old?.action === 'access' && change.action === 'access' && old.mode === change.mode &&
      old.dataset === change.dataset && old.grant === change.grant && old.renewal === change.renewal ? old : change;
    retry.current = command;
    try {
      const { status } = await request<{ status: string }>(command);
      if (controller.signal.aborted) return;
      if (status !== (command.action === 'access' ? command.mode === 'revoke' ? 'revoked' : 'updated' :
        command.decision === 'approve' ? 'approved' : 'denied')) throw new Error('DATA_UNAVAILABLE');
      if (command.action === 'access') invalidateVisualizationGrant(api, scope, command.grant);
      retry.current = undefined;
      setChanged(command.action === 'access');
      for (const invalidate of observers) invalidate(api, scopeKey);
      setList(undefined);
    } catch (failure) {
      setError(reason(failure));
    } finally {
      inFlight.current = false;
      if (!controller.signal.aborted) { setBusy(false); await refresh(); }
    }
  };
  const unresolved = retry.current?.action === 'access' ? retry.current : undefined;
  return { list, busy, changed, error, refresh, send, unresolved };
}

function PermissionPanel({ onClose, target, ...props }: Props & { target?: Target; onClose(): void }) {
  const { locale, title } = props;
  const t = useTeamsText(locale), d = dataText(locale);
  const { list, busy, error, changed, refresh, send, unresolved } = useConversationData(props, target);
  const proposals = target ? [] : visibleProposals(list);
  const interrupted: PendingAccess[] = [...(list?.pendingAccess ?? [])];
  if (error && unresolved && !interrupted.some(item => item.operation === unresolved.operation)
    && !list?.grants.some(item => item.grant === unresolved.grant) && !['DATA_ACCESS_REQUIRED', 'INVALID_SESSION', 'STALE_MEMBERSHIP'].includes(error)) {
    interrupted.push(unresolved);
  }
  return <Dialog title={d('permissions')} subtitle={title} closeDisabled={busy} closeLabel={t('common_close')} onClose={onClose}>
    <div className="tw-cloud-grants">
      {error && !interrupted.length ? <p className="tw-error" role="alert">{datasetErrorText(error, locale, d('check_result'))} <button type="button" className="tw-link" onClick={() => void refresh()}>{t('common_retry')}</button></p>
        : changed ? <p role="status">{d('grant_updated')}</p> : !list ? <p role="status">{t('teams_loading')}</p> : null}
      {proposals.map(proposal => <DataProposal key={proposal.id} title={title} proposal={proposal} locale={locale}
        requester={props.participantName?.(proposal.requester) || proposal.requester} busy={busy} send={send} />)}
      {interrupted.map(({ dataset, grant, title, mode, operation }) => <section className="tw-cloud-review" key={operation}>
        <strong><bdi>{title || dataset}</bdi> · {mode === 'revoke' ? d('share_stop') : mode === 'live' ? d('view_only') : t('teams_visualization_edit')}</strong>
        <p className="tw-hint">{d('grant_fmt', grant)} · {d('check_result')}</p>
        <div className="tw-dialog-actions"><button type="button" disabled={busy}
          onClick={() => void send({ action: 'access', dataset, grant, mode, operation })}>{t('common_retry')}</button>
          {mode !== 'revoke' && <button type="button" className="tw-btn tw-danger" disabled={busy}
            onClick={() => void send({ action: 'access', dataset, grant, mode: 'revoke', operation: crypto.randomUUID() })}>{d('share_stop')}</button>}
        </div>
      </section>)}
      {list && !proposals.length && !list.grants.length && !interrupted.length && <p className="tw-hint">{d('share_empty')}</p>}
      {list?.grants.filter(grant => !interrupted.some(item => item.grant === grant.grant)).map(grant =>
        <GrantRow key={grant.grant} grant={grant} locale={locale} busy={busy} send={send} />)}
    </div>
  </Dialog>;
}

function GrantRow({ grant, locale, busy, send }: {
  grant: Grant; locale: string; busy: boolean; send(change: Change): Promise<void>;
}) {
  const t = useTeamsText(locale), d = dataText(locale);
  const modeText = (mode: Access) => mode === 'live' ? d('view_only') : t('teams_visualization_edit');
  // A replacement audience needs explicit authorization, even if the owner
  // chooses the same mode. Never carry a stale token into a stop or retry.
  const renewal = grant.renewal;
  const canChange = grant.canChangeMode === true && (renewal === undefined || /^[A-Za-z0-9_-]{43}$/u.test(renewal));
  const change = (mode: Access | 'revoke') => {
    if (!grant.canManage || busy || (mode !== 'revoke' && (!canChange || (!renewal && mode === grant.mode)))) return;
    void send({ action: 'access', dataset: grant.dataset, grant: grant.grant, mode, operation: crypto.randomUUID(),
      ...(mode !== 'revoke' && renewal ? { renewal } : {}) });
  };
  return <section className="tw-cloud-review">
    <strong><bdi>{grant.title || grant.dataset}</bdi></strong>
    <p className="tw-hint"><bdi>{grant.dataset}</bdi> · {d('grant_fmt', grant.grant)}</p>
    {grant.canManage === true ? <>
      <p className="tw-hint">{d('share_effect')}</p>
      {canChange && renewal && <strong>{d('renew_channel')}</strong>}
      <div className="tw-dialog-actions">
        {canChange ? (['live', 'edit'] as const).map(mode => {
          const current = !renewal && mode === grant.mode;
          return <button key={mode} type="button" className="tw-btn" disabled={busy || current}
            aria-pressed={current} onClick={() => change(mode)}>{modeText(mode)}</button>;
        }) : <span>{modeText(grant.mode)}</span>}
        <button type="button" className="tw-btn tw-danger" disabled={busy} onClick={() => change('revoke')}>{d('share_stop')}</button>
      </div>
    </> : <p>{modeText(grant.mode)}</p>}
  </section>;
}

export function DataPermissions(props: Props) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" aria-haspopup="dialog" onClick={() => setOpen(true)}><Icon name="lock" size={16} />{dataText(props.locale)('permissions')}</button>
    {open && <PermissionPanel {...props} onClose={() => setOpen(false)} />}
  </>;
}

export function CardDataPermissions({ visualization, ...props }: Props & { visualization: TeamVisualization }) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState(false);
  const [target, setTarget] = useState<Target>();
  const t = useTeamsText(props.locale), d = dataText(props.locale);
  return <div className="tw-cloud-menu">
    <button type="button" className="tw-icon-btn" ref={anchor} aria-label={t('tw_more')} aria-expanded={menu}
      aria-haspopup="menu" onClick={() => setMenu(value => !value)}><Icon name="more" /></button>
    {menu && <PopupMenu label={t('tw_more')} anchor={anchor} align="end" onClose={focus => {
      setMenu(false);
      if (focus) anchor.current?.focus();
    }} items={visualization.bindings.map(({ alias }) => ({
      id: alias, label: d('permissions'), detail: visualization.bindings.length > 1 ? alias : undefined, icon: 'lock',
      onSelect: () => setTarget({ messageId: visualization.reference.page, alias }),
    }))} />}
    {target && <PermissionPanel {...props} target={target} onClose={() => setTarget(undefined)} />}
  </div>;
}

function DataProposal({ proposal, locale, title, requester, busy, send }: {
  proposal: Proposal; locale: string; title: string; requester: string; busy: boolean; send(change: Change): Promise<void>;
}) {
  const t = useTeamsText(locale), d = dataText(locale);
  const [selected, setMode] = useState<Access>('live');
  const mode = proposal.saving ? proposal.savingMode ?? 'live' : selected;
  const { id, action, value, previous, fields, teamOwned } = proposal;
  const create = action === 'create';
  const decide = (decision: 'approve' | 'deny') => {
    if ((proposal.saving && decision === 'deny') || Date.now() >= proposal.expiresAt || proposal.canDecide !== true) return;
    void send({ action: 'decide', id, decision, ...(decision === 'approve' && create ? { mode: teamOwned ? mode : 'edit' } : {}) });
  };
  return <section className="tw-cloud-review">
    <strong>{create ? t('tw_dsw_create') : action === 'insert' ? t('tw_dsw_record_add') : t('tw_dataset_edit_record')} · <bdi>{proposal.title}</bdi></strong>
    <p className="tw-hint">{teamOwned ? d('team_table') : d('personal_table')} · {title} · {d('requested_fmt', requester)}</p>
    {!create && proposal.dataset && <p className="tw-hint"><bdi>{proposal.dataset}</bdi>{proposal.record && <> · <bdi>{proposal.record}</bdi></>}</p>}
    {create && fields?.length ? <dl>{fields.map(field => <div key={field.id}>
      <dt><bdi>{field.label || field.id}</bdi></dt><dd><bdi>{field.id}</bdi> · {field.type}</dd>
    </div>)}</dl> : null}
    {create && value && <strong>{t('tw_dsw_record_add')}</strong>}
    {value && <dl>{Object.entries(value).map(([key, next]) => <div key={key}>
      <dt><bdi>{fields?.find(field => field.id === key)?.label || key}</bdi></dt>
      <dd>{previous && <><bdi>{JSON.stringify(previous[key]) ?? '—'}</bdi> → </>}<bdi>{JSON.stringify(next)}</bdi></dd>
    </div>)}</dl>}
    {create && <p className="tw-hint">{d('bot_access_fmt', proposal.botName || proposal.sharedBotId)}</p>}
    <div className="tw-dialog-actions">
      {proposal.saving && <span className="tw-hint">{d('check_result')}</span>}
      {teamOwned && create && <select aria-label={d('permissions')} disabled={busy || proposal.saving} value={mode} onChange={event => setMode(event.currentTarget.value as Access)}>
        <option value="live">{d('view_only')}</option>
        <option value="edit">{t('teams_visualization_edit')}</option>
      </select>}
      {!proposal.saving && <button type="button" className="tw-btn" disabled={busy} onClick={() => decide('deny')}>{t('teams_approval_decline')}</button>}
      <button type="button" className="tw-primary" disabled={busy} onClick={() => decide('approve')}>{proposal.saving ? t('common_retry') : t('teams_approval_approve')}</button>
    </div>
  </section>;
}

export function DataProposals({ latest, participantName, ...props }: Props & { latest: number; participantName(uid: string): string }) {
  const { list, busy, error, send } = useConversationData(props, undefined, latest);
  const proposals = visibleProposals(list);
  if (!proposals?.length) return null;
  return <div className="tw-cloud-proposals" aria-live="polite">
    {error && <p className="tw-error" role="alert">{datasetErrorText(error, props.locale, dataText(props.locale)('check_result'))}</p>}
    {proposals.map(proposal => <DataProposal key={proposal.id} title={props.title} proposal={proposal} locale={props.locale}
      requester={participantName(proposal.requester)} busy={busy} send={send} />)}
  </div>;
}
