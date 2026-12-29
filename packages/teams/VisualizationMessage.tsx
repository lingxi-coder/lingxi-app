import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TeamsApi } from './index.js';
import { type SurfaceRequest, type SurfaceValue, VisualizationSurface } from './VisualizationSurface.js';
import { VisualizationComposer } from './VisualizationComposer.js';
import { readVisualizationWatch, visualizationPageChanged, visualizationWatchEnded, watchVisualization } from './visualization-watch.js';
import { forgetVisualization, openVisualization } from './visualization-transfer.js';
import { type TeamVisualization, type VisualizationBundle, type VisualizationScope, observeVisualization, visualizationAccessLost, visualizationLabels, visualizationRequest } from './visualization.js';

import { dataText } from './data-text.js';
import { datasetErrorText } from './dataset-errors.js';
import { useTeamsText } from './i18n.js';
import { formTarget, guestPage, localActionDisabled, openRecordForm, parseDraft, prepareDraft, recordChanges,
  type PageData, type Prepared, type RecordForm } from './visualization-draft.js';
import { CardDataPermissions } from './ConversationData.js';

type Watch = {
  subscription: number;
  lifetime: AbortController;
  ready: Promise<void>;
  resolve(): void;
  reject(reason: unknown): void;
  snapshot?: PageData;
  polling?: AbortController;
};

function createWatch(subscription: number): Watch {
  const lifetime = new AbortController();
  // Share one readiness promise across visibility changes without retaining the first page.
  let resolve!: () => void, reject!: (reason: unknown) => void;
  const ready = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  lifetime.signal.addEventListener('abort', () => reject(new Error('DATA_CANCELLED')), { once: true });
  return { subscription, lifetime, ready, resolve, reject };
}
type Pending = Prepared & {
  view: object; busy?: boolean; error?: string; form?: RecordForm;
  resolve(answer: unknown): void; reject(error: Error): void;
};
const code = (error: unknown) => error instanceof Error ? error.message : 'DATA_UNAVAILABLE';
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

export function VisualizationMessage({ api, scope, visualization, online, locale, forwardTargets, participantName, conversationTitle }: {
  api: TeamsApi; scope: VisualizationScope; visualization: TeamVisualization; online: boolean; locale: string;
  conversationTitle?: string;
  forwardTargets?: { id: string; title: string }[];
  participantName?(uid: string): string;
}) {
  const labels = visualizationLabels(locale);
  const t = useTeamsText(locale), d = dataText(locale);
  const reconnecting = useRef(false);
  const [localAction, setLocalAction] = useState(false);
  const { teamId, conversationId, generation } = scope;
  const { page: message, version } = visualization.reference;
  const [visible, setVisible] = useState(false);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [forward, setForward] = useState(false);
  const [pending, setPending] = useState<Pending>();
  const root = useRef<HTMLDivElement>(null);
  const channel = useRef<(message: SurfaceValue) => void>();
  const viewer = useRef<symbol>();
  const proposal = useRef<Pending>();
  const editing = useRef<symbol>();
  const watches = useRef(new Map<string, Watch>());
  const stopWatches = useCallback(() => {
    for (const watch of watches.current.values()) {
      watch.lifetime.abort();
      watch.polling?.abort();
    }
    watches.current.clear();
  }, []);
  const call = useCallback(<T,>(body: Record<string, unknown>, signal?: AbortSignal) => visualizationRequest<T>(api, { teamId, conversationId, generation },
    { ...body, message, version }, signal), [api, teamId, conversationId, generation, message, version]);
  // The parent pane is keyed by uid and membership. A new scope or version
  // also gets a new slot, even if the same component instance survives.
  const cacheSlot = useMemo(() => Symbol(), [call]);
  useEffect(() => () => forgetVisualization(cacheSlot), [cacheSlot]);
  // Message snapshots recreate binding objects. Compare the ordered binding values,
  // including changes to the source or grant under an otherwise unchanged alias.
  const bindingKey = JSON.stringify(visualization.bindings.map(({ alias, grant, mode, reference }) =>
    [alias, grant, mode, Object.entries(reference ?? {}).sort()]));
  const view = useMemo(() => ({ aliases: visualization.bindings.map(binding => binding.alias), locale, cacheSlot }),
    [bindingKey, locale, cacheSlot]);
  // Keep an ambiguous in-flight draft through a temporary network/visibility
  // change. Never move it between accounts, memberships, bindings or cards.
  useEffect(() => {
    setLocalAction(false);
    return () => {
      proposal.current?.reject(new Error('DATA_CANCELLED'));
      proposal.current = undefined;
      setPending(undefined);
    };
  }, [view]);
  const [loaded, setOpen] = useState<{ bundle: VisualizationBundle; state: unknown; view: typeof view }>();
  // Unmount the previous surface before it can initialize with stale viewer state.
  const open = visible && online && loaded?.view === view ? loaded : undefined;
  const data = useCallback(<T,>(alias: string, request: Record<string, unknown>, operation?: string, signal?: AbortSignal) => call<T>({
    action: 'data', alias, request, ...(operation ? { operation } : {}),
  }, signal), [call]);

  useEffect(() => {
    const element = root.current;
    if (!element || typeof IntersectionObserver === 'undefined') { setVisible(true); return; }
    const observer = new IntersectionObserver(entries => setVisible(entries.some(entry => entry.isIntersecting)),
      { rootMargin: '250px 0px' });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!online) forgetVisualization(cacheSlot);
    if (!visible || !online) { setOpen(undefined); return; }
    const mounted = Symbol();
    viewer.current = mounted;
    setError('');
    const transfer = new AbortController();
    let retry: ReturnType<typeof setTimeout> | undefined;
    void openVisualization(call, transfer.signal, cacheSlot).then(async value => {
      if (viewer.current !== mounted) return;
      // Template access alone does not authorize displaying a previous edit.
      const held = proposal.current;
      if (held?.view === view) {
        const { alias, record } = held.draft;
        const latest = await data<PageData>(alias, { action: 'read', ...(record ? { record } : {}) }, undefined, transfer.signal);
        if (viewer.current !== mounted) return;
        if (latest.access !== 'edit' || localActionDisabled(latest) || (!record && !latest.canInsert)) {
          throw new Error('DATA_ACCESS_REQUIRED');
        }
      }
      reconnecting.current = false;
      setOpen({ ...value, view });
    }).catch(failure => {
      if (viewer.current !== mounted) return;
      forgetVisualization(cacheSlot);
      setError(code(failure));
      if (visualizationWatchEnded(failure)) {
        reconnecting.current = false;
        proposal.current?.reject(failure);
        proposal.current = undefined;
        setPending(undefined);
      } else if (reconnecting.current) {
        retry = setTimeout(() => setAttempt(n => n + 1), 3000);
      }
    });
    return () => {
      clearTimeout(retry);
      transfer.abort();
      viewer.current = undefined;
      stopWatches();
      setOpen(undefined);
    };
  }, [attempt, visible, online, call, data, cacheSlot, view, stopWatches]);

  const closeCard = useCallback((error: string) => {
    forgetVisualization(cacheSlot);
    viewer.current = undefined;
    proposal.current?.reject(new Error('DATA_CANCELLED'));
    proposal.current = undefined;
    setPending(undefined);
    stopWatches();
    channel.current?.({ type: 'suspend' });
    setOpen(undefined);
    setError(error);
  }, [cacheSlot, stopWatches]);
  useEffect(() => {
    if (!open) return;
    return observeVisualization(api, { teamId, conversationId, generation }, { message, version, grants: visualization.bindings.map(binding => binding.grant), close: closeCard });
  }, [open, api, teamId, conversationId, generation, message, version, closeCard]);

  const startWatch = useCallback((alias: string, watch: Watch) => {
    const mounted = viewer.current;
    if (!mounted || watch.lifetime.signal.aborted || watch.polling || document.hidden) return;
    const polling = new AbortController();
    watch.polling = polling;
    const signal = AbortSignal.any([watch.lifetime.signal, polling.signal]);
    const current = () => viewer.current === mounted && watches.current.get(alias) === watch && !signal.aborted;
    const read = <T,>(body: Record<string, unknown>, signal: AbortSignal) => data<T>(alias, body, undefined, signal);
    const run = async () => {
      if (!watch.snapshot) {
        const initial = await readVisualizationWatch<PageData['data']>(read, signal);
        if (!current()) return;
        watch.snapshot = initial;
        if (localActionDisabled(initial)) setLocalAction(true);
        watch.resolve();
      }
      await watchVisualization(watch.snapshot, signal, read, fresh => {
        if (!current()) return;
        const previous = watch.snapshot;
        watch.snapshot = fresh;
        if (localActionDisabled(fresh)) setLocalAction(true);
        if (visualizationPageChanged(previous, fresh)) {
          channel.current?.({ type: 'data', value: { alias, subscription: watch.subscription, value: guestPage(fresh) } });
        }
      }, failure => {
        if (current()) closeCard(failure.message);
      }, () => {
        if (!current()) return;
        reconnecting.current = true;
        viewer.current = undefined;
        setOpen(undefined);
        setAttempt(n => n + 1);
      });
    };
    void run().catch(failure => {
      if (!current()) return;
      watches.current.delete(alias);
      watch.reject(failure);
      if (visualizationWatchEnded(failure)) closeCard(failure.message);
    }).finally(() => {
      if (watch.polling === polling) watch.polling = undefined;
    });
  }, [data, closeCard]);

  useEffect(() => {
    if (!open) return;
    const pause = () => {
      for (const watch of watches.current.values()) {
        watch.polling?.abort();
        watch.polling = undefined;
      }
    };
    const resume = () => {
      if (document.hidden) { pause(); return; }
      for (const [alias, watch] of watches.current) startWatch(alias, watch);
    };
    document.addEventListener('visibilitychange', resume);
    resume();
    return () => {
      document.removeEventListener('visibilitychange', resume);
      pause();
    };
  }, [open, startWatch]);

  function review(value?: Pending) {
    proposal.current = value;
    setPending(value);
  }

  // Requests from the guest can only populate the host form. There is no
  // message type that submits it. The Save handler below is the only writer.
  async function stage(alias: string, action: 'insert' | 'patch' | 'form', raw: unknown, mounted: symbol) {
    const binding = visualization.bindings.find(item => item.alias === alias);
    if (binding?.mode !== 'edit' || binding.reference.kind !== 'dataset') throw new Error('DATA_READ_ONLY');
    const draft = action === 'form' ? formTarget(alias, binding.reference.dataset, raw)
      : parseDraft(action, alias, binding.reference.dataset, raw);
    const current = await data<PageData>(alias, { action: 'read', ...(draft.record ? { record: draft.record } : {}) });
    if (viewer.current !== mounted) throw new Error('DATA_CANCELLED');
    if (localActionDisabled(current)) setLocalAction(true);
    if (current.access !== 'edit' || localActionDisabled(current) || (!draft.record && !current.canInsert)) throw new Error('DATA_READ_ONLY');
    const prepared = prepareDraft(draft, current);
    const form = action === 'form' ? openRecordForm(current, prepared) : undefined;
    return new Promise((resolve, reject) => review({ ...prepared, form, view, resolve, reject }));
  }

  function edit(shown: Pending, field: string, text: string) {
    if (shown !== proposal.current || !shown.form || shown.busy || shown.error) return;
    review({ ...shown, form: { ...shown.form, values: { ...shown.form.values, [field]: text } } });
  }

  async function save(shown: Pending) {
    if (!open || shown.view !== view || !viewer.current || shown !== proposal.current || shown.busy || document.hidden) return;
    const fields = shown.form ? recordChanges(shown.form, shown.previous) : shown.draft.changes;
    if (!fields) return;
    const sending = { ...shown, busy: true, draft: { ...shown.draft, changes: fields },
      request: { ...shown.request, [shown.draft.record ? 'changes' : 'value']: fields } };
    review(sending);
    const { draft, request, operation } = sending;
    try {
      const result = await data(draft.alias, request, operation);
      if (proposal.current !== sending) return;
      review();
      sending.resolve(result);
    } catch (failure) {
      if (proposal.current !== sending) return;
      if (visualizationAccessLost(failure)) { closeCard(code(failure)); return; }
      if (code(failure) === 'DATA_CONFLICT' && draft.record) {
        try {
          const latest = await data<PageData>(draft.alias, { action: 'read', record: draft.record });
          if (proposal.current !== sending) return;
          const updated = prepareDraft(draft, latest);
          const form = shown.form && openRecordForm(latest, updated, shown.form);
          review({ ...shown, ...updated, form, changed: true, error: undefined });
          return;
        } catch (refreshError) {
          if (proposal.current !== sending) return;
          if (visualizationAccessLost(refreshError)) { closeCard(code(refreshError)); return; }
        }
      }
      // An unknown outcome is retried with exactly the same payload and
      // operation. Core checks its receipt before applying the change.
      review({ ...sending, busy: false, error: code(failure) });
    }
  }

  async function request(message: SurfaceRequest) {
    const mounted = viewer.current;
    if (!mounted) throw new Error('VISUALIZATION_UNAVAILABLE');
    try {
      const result = await respond(message, mounted);
      if (viewer.current !== mounted) throw new Error('DATA_CANCELLED');
      return result;
    } catch (failure) {
      // A guest read or patch of a missing record is the guest's error, not lost access.
      if (viewer.current === mounted && visualizationAccessLost(failure)
          && (code(failure) !== 'DATA_NOT_FOUND' || message.action === 'watch')) closeCard(code(failure));
      throw failure;
    }
  }

  async function respond(message: SurfaceRequest, mounted: symbol) {
    if (message.action === 'expand') { setExpanded(true); return; }
    if (message.action === 'viewerState') return (await call<{ state: unknown }>({ action: 'open' })).state;
    if (message.action === 'state' && Number.isSafeInteger(message.expected) && object(message.state)) {
      return call({ action: 'state', expected: message.expected, state: message.state });
    }
    const alias = message.alias;
    if (typeof alias !== 'string' || !view.aliases.includes(alias)) throw new Error('DATA_ACCESS_REQUIRED');
    if (message.action === 'patch' || message.action === 'insert' || message.action === 'form') {
      if (editing.current === mounted || proposal.current) throw new Error('DATA_BUSY');
      editing.current = mounted;
      try { return await stage(alias, message.action, message.changes, mounted); }
      finally { if (editing.current === mounted) editing.current = undefined; }
    }
    if (message.action === 'read') {
      const result = await data<PageData>(alias, { action: 'read', after: message.after, block: message.block });
      if (viewer.current === mounted && localActionDisabled(result)) setLocalAction(true);
      return guestPage(result);
    }
    const subscription = message.subscription;
    if ((message.action === 'watch' || message.action === 'unwatch') && typeof subscription === 'number' && Number.isSafeInteger(subscription)) {
      let watch = watches.current.get(alias);
      if (message.action === 'unwatch') {
        if (watch?.subscription === subscription) {
          watch.lifetime.abort();
          watches.current.delete(alias);
        }
        return;
      }
      if (watch?.subscription !== subscription) {
        watch?.lifetime.abort();
        watch = createWatch(subscription);
        watches.current.set(alias, watch);
        startWatch(alias, watch);
      }
      if (!watch.snapshot) await watch.ready;
      if (viewer.current !== mounted || watches.current.get(alias) !== watch || !watch.snapshot) throw new Error('DATA_CANCELLED');
      return guestPage(watch.snapshot);
    }
    throw new Error('INVALID_DATA_REQUEST');
  }

  const editLabel = pending?.draft.record ? t('tw_dataset_edit_record') : t('tw_dsw_record_add');
  const target = pending && <p className="tw-hint"><bdi>{pending.draft.dataset}</bdi> · <bdi>{pending.draft.alias}</bdi> · <bdi>{String(pending.request.partition)}</bdi></p>;
  const editor = open && pending?.view === view && <section className="tw-cloud-review" aria-label={editLabel}>
      {pending.form ? <details>
        <summary><strong>{editLabel}</strong> · <bdi>{visualization.title}</bdi></summary>
        {target}
        {pending.draft.record && <p className="tw-hint"><bdi>{pending.draft.record}</bdi></p>}
      </details> : <>
        <strong>{pending.draft.record ? t('tw_dsw_record_edit_fmt', pending.draft.record) : editLabel}</strong>
        {target}
      </>}
      {pending.changed && <p role="status">{labels.conflict}</p>}
      {pending.form ? <div className="tw-record-fields">
        {pending.form.fields.map(({ id, label, type }) => {
          const value = pending.form!.values[id];
          const disabled = pending.busy || !!pending.error;
          return <label key={id}>
            <span><bdi>{label}</bdi> <small>· <bdi>{id}</bdi></small></span>
            {type === 'boolean' ? <select required value={value} disabled={disabled}
              onChange={event => edit(pending, id, event.currentTarget.value)}>
              <option value="">—</option>
              <option value="true">{t('tw_dsw_yes')}</option>
              <option value="false">{t('tw_dsw_no')}</option>
            </select> : <input type={type === 'string' ? 'text' : 'number'} value={value} required disabled={disabled}
              step={type === 'integer' ? 1 : type === 'number' ? 'any' : undefined}
              onChange={event => edit(pending, id, event.currentTarget.value)} />}
            {pending.changed && pending.previous && <small>{labels.current} · <bdi>{String(pending.previous[id])}</bdi></small>}
          </label>;
        })}
      </div> : <dl>{Object.entries(pending.draft.changes).map(([field, value]) => <div key={field}>
        <dt><bdi>{field}</bdi></dt><dd>{pending.previous && <><bdi>{JSON.stringify(pending.previous[field]) ?? '—'}</bdi> → </>}
          <bdi>{JSON.stringify(value)}</bdi></dd>
      </div>)}</dl>}
      {pending.error && <p className="tw-error" role="alert">{datasetErrorText(pending.error, locale, d('check_result'))}</p>}
      <div className="tw-dialog-actions">
        <button type="button" className="tw-btn" disabled={pending.busy} onClick={() => {
          if (pending !== proposal.current) return;
          review();
          pending.reject(new Error('DATA_CANCELLED'));
        }}>{labels.cancel}</button>
        <button type="button" className="tw-primary" disabled={pending.busy || (!!pending.form && !recordChanges(pending.form, pending.previous))} onClick={event => {
          if (event.isTrusted) void save(pending);
        }}>{pending.error ? labels.retry : t('common_save')}</button>
      </div>
    </section>;

  return <div ref={root} className="tw-visualization">
    <div className="tw-visualization-title">
      <strong>{visualization.title}</strong>
      {open && !!forwardTargets?.length && <button type="button" className="tw-link" onClick={() => setForward(true)}>{labels.forward}</button>}
      {open && <button type="button" className="tw-link" onClick={() => setExpanded(value => !value)}>
        {expanded ? labels.collapse : labels.expand}
      </button>}
      {online && visualization.bindings.length > 0 && <CardDataPermissions api={api} scope={scope} locale={locale}
        visualization={visualization} title={conversationTitle ?? conversationId} />}
    </div>
    {open && localAction && <p className="tw-hint" role="status">{d('local_action_disabled')}</p>}
    {error && <p role="status">{labels.unavailable} <button type="button" className="tw-link" onClick={() => setAttempt(value => value + 1)}>{labels.retry}</button></p>}
    {pending?.form && editor}
    {open && !error && <VisualizationSurface bundle={open.bundle} aliases={view.aliases} locale={locale} expanded={expanded}
      initialState={open.state} channel={channel} request={request} onFailure={closeCard} />}
    {open && forward && forwardTargets && <VisualizationComposer api={api} scope={scope} locale={locale}
      source={open.bundle} participantName={participantName ?? (uid => uid)}
      forward={{ targets: forwardTargets, close: () => setForward(false) }} />}
    {!pending?.form && editor}
  </div>;
}
