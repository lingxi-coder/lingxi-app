import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactElement } from 'react';
import { executionCommand, type ChatSchedule, type ChatScheduleChange, type ChatScheduleChangeResult,
  type ChatScheduleFields, type ChatScheduleListResult, type ExecutionScope } from './execution.js';
import { messageErrorText } from './errors.js';
import { intlTag, tk, useTeamsText, type TeamsKey, type TeamsText } from './i18n.js';
import type { MessageApi } from './messages.js';
import { Icon } from './ui';

const statuses = {
  active: tk('teams_chat_schedule_active'), paused: tk('teams_chat_schedule_paused'), cancelled: tk('teams_chat_schedule_cancelled'),
} as const;
const pendingLabels = {
  offline: tk('teams_chat_schedule_run_offline'), busy: tk('teams_chat_schedule_run_busy'),
} as const;
const runStates: ReadonlyMap<string, TeamsKey> = new Map([
  ['queued', tk('teams_chat_schedule_run_queued')], ['running', tk('teams_chat_schedule_run_running')],
  ['completed', tk('teams_chat_schedule_run_succeeded')], ['succeeded', tk('teams_chat_schedule_run_succeeded')],
  ['failed', tk('teams_chat_schedule_run_failed')], ['missed', tk('teams_chat_schedule_run_missed')],
  ['offline', pendingLabels.offline], ['busy', pendingLabels.busy],
  ['paused', tk('teams_chat_schedule_run_paused')], ['skipped', tk('teams_chat_schedule_run_skipped')],
  ['waiting', tk('teams_task_waiting')], ['expired', tk('teams_run_expired')], ['interrupted', tk('teams_run_interrupted')],
  ['authorization_required', tk('teams_run_authorization_required')], ['revoked', tk('teams_run_revoked')], ['cancelled', tk('teams_task_cancelled')],
  ['needs_reconciliation', tk('teams_task_needs_checking')], ['awaiting_approval', tk('teams_task_waiting_approval')], ['declined', tk('teams_task_declined')],
]);
const runReasons: ReadonlyMap<string, TeamsKey> = new Map([
  ['SCHEDULE_COALESCED', tk('teams_chat_schedule_reason_coalesced')],
  ['SCHEDULE_CATCHUP_EXPIRED', tk('teams_chat_schedule_reason_catchup_expired')],
  ['SCHEDULE_ALREADY_RUNNING', tk('teams_chat_schedule_reason_already_running')],
  ['CHANNEL_POST_REQUIRED', tk('teams_chat_schedule_reason_channel_post_required')],
  ['SCHEDULE_SOURCE_CHANGED', tk('teams_chat_schedule_reason_source_changed')],
  ['SCHEDULE_MAINTAINER_CHANGED', tk('teams_chat_schedule_reason_maintainer_changed')],
  ['SCHEDULE_INPUTS_CHANGED', tk('teams_chat_schedule_reason_inputs_changed')],
  ['WORKSPACE_PREPARATION_FAILED', tk('teams_chat_schedule_reason_workspace_failed')],
  ['WORKSPACE_PREPARATION_RETRY', tk('teams_chat_schedule_reason_workspace_retry')],
  ['CHAT_SCHEDULE_HOST_UNSUPPORTED', tk('teams_chat_schedule_reason_host_unsupported')],
  ['DEPLOYMENT_REQUIRED', tk('tw_error_host')], ['HOST_UNAVAILABLE', tk('tw_error_host')],
  ['REQUEST_QUOTA_EXCEEDED', tk('tw_error_quota')],
  ['CONVERSATION_REQUIRED', tk('tw_error_access_changed')], ['STALE_MEMBERSHIP', tk('tw_error_access_changed')],
  ['STALE_CHANNEL_MEMBERSHIP', tk('teams_settings_channel_membership_changed')], ['CHANNEL_POSTING_DENIED', tk('tw_channel_posting_changed')],
  ['BOT_USE_REQUIRED', tk('teams_error_bot_access_changed')], ['BOT_PARTICIPANT_REQUIRED', tk('teams_error_bot_access_changed')],
  ['BOT_MAINTAINER_CHANGED', tk('teams_error_bot_access_changed')],
]);

const formatterLimit = 32;
const formatters = new Map<string, Intl.DateTimeFormat>();
const dateOptions: Intl.DateTimeFormatOptions = {
  year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
};

function scheduleFormatter(locale: string, timeZone: string): Intl.DateTimeFormat {
  const key = JSON.stringify([locale, timeZone]);
  const cached = formatters.get(key);
  if (cached) return cached;
  const tag = intlTag(locale);
  let formatter: Intl.DateTimeFormat;
  try { formatter = new Intl.DateTimeFormat(tag, { ...dateOptions, timeZone }); }
  catch {
    const utcKey = JSON.stringify([locale, 'UTC']);
    formatter = formatters.get(utcKey) ?? new Intl.DateTimeFormat(tag, { ...dateOptions, timeZone: 'UTC' });
  }
  if (formatters.size >= formatterLimit) formatters.delete(formatters.keys().next().value!);
  formatters.set(key, formatter);
  return formatter;
}

function scheduleTime(at: number, locale: string, timeZone: string): string {
  return scheduleFormatter(locale, timeZone).format(at);
}

function missedTime({ lastMissed, timeZone }: ChatSchedule, locale: string, t: TeamsText): string | undefined {
  if (!lastMissed) return;
  const from = scheduleTime(lastMissed.from, locale, timeZone);
  return lastMissed.from === lastMissed.through ? t('teams_chat_schedule_last_missed_fmt', from)
    : t('teams_chat_schedule_last_missed_range_fmt', from, scheduleTime(lastMissed.through, locale, timeZone));
}

function pendingTime({ pendingRun, timeZone }: ChatSchedule, locale: string, t: TeamsText): string | undefined {
  if (!pendingRun) return;
  return `${t(pendingLabels[pendingRun.state] ?? 'teams_chat_schedule_run_unknown')} · ${scheduleTime(pendingRun.scheduledFor, locale, timeZone)}`;
}

function scheduleError(code: string, locale: string): string {
  const t = useTeamsText(locale);
  const reason = runReasons.get(code);
  if (reason) return t(reason);
  switch (code) {
    case 'SCHEDULE_REVISION_CONFLICT':
    case 'SCHEDULE_STATE_CONFLICT': return t('teams_chat_schedule_changed');
    case 'SCHEDULE_MANAGEMENT_DENIED': return t('teams_chat_schedule_denied');
    case 'SCHEDULE_NOT_FOUND':
    case 'SCHEDULE_CHAT_UNSUPPORTED': return t('teams_chat_schedule_unavailable');
    case 'INVALID_SCHEDULE_CRON':
    case 'INVALID_SCHEDULE_TIME_ZONE':
    case 'INVALID_INPUT': return t('teams_chat_schedule_invalid');
    default: return messageErrorText(code, locale);
  }
}

type ScheduleRead = { status: 'ready'; result: ChatScheduleListResult } | { status: 'failed'; error: string };
type ScheduleMode = { kind: 'detail' } | { kind: 'edit'; schedule: ChatSchedule } | { kind: 'cancel'; schedule: ChatSchedule };

const isScheduleConflict = (code: string) => code === 'SCHEDULE_REVISION_CONFLICT' || code === 'SCHEDULE_STATE_CONFLICT';
const rejectedChanges = new Set([
  'SCHEDULE_MANAGEMENT_DENIED', 'SCHEDULE_NOT_FOUND', 'SCHEDULE_CHAT_UNSUPPORTED', 'SCHEDULE_SOURCE_CHANGED',
  'SCHEDULE_MAINTAINER_CHANGED', 'SCHEDULE_INPUTS_CHANGED',
  'INVALID_INPUT', 'INVALID_SCHEDULE_CRON', 'INVALID_SCHEDULE_TIME_ZONE', 'COMMAND_ID_CONFLICT',
  'MEMBERSHIP_REQUIRED', 'STALE_MEMBERSHIP', 'STALE_CHANNEL_MEMBERSHIP', 'CONVERSATION_REQUIRED',
  'BOT_PARTICIPANT_REQUIRED', 'BOT_USE_REQUIRED', 'BOT_MAINTAINER_CHANGED', 'CHANNEL_POST_REQUIRED', 'CHANNEL_POSTING_DENIED',
]);
const pendingChangeLimit = 32;
const pendingChanges = new WeakMap<MessageApi, Map<string, string>>();

async function changeSchedule(api: MessageApi, scope: ExecutionScope, payload: ChatScheduleChange, signal: AbortSignal): Promise<ChatScheduleChangeResult> {
  // Keep unknown outcomes retryable through dialog closure and reopening on this account.
  let pending = pendingChanges.get(api);
  if (!pending) pendingChanges.set(api, pending = new Map());
  const key = JSON.stringify([scope.teamId, scope.generation, payload]);
  const id = pending.get(key) ?? crypto.randomUUID();
  pending.delete(key);
  if (pending.size >= pendingChangeLimit) pending.delete(pending.keys().next().value!);
  pending.set(key, id);
  const settle = () => { if (pending.get(key) === id) pending.delete(key); };
  try {
    const result = await api.messages<ChatScheduleChangeResult>(executionCommand(scope, 'changeChatSchedule', payload, id), signal);
    if (result?.schedule?.id !== payload.scheduleId) throw new Error('SERVICE_UNAVAILABLE');
    settle();
    return result;
  } catch (error) {
    const code = error instanceof Error ? error.message : 'UNKNOWN';
    if (isScheduleConflict(code) || rejectedChanges.has(code)) settle();
    throw error;
  }
}

export function ChatSchedulesContent({ api, scope, conversationId, channelGeneration, initialScheduleId, botName, creatorName, locale }: {
  api: MessageApi; scope: ExecutionScope; conversationId: string; channelGeneration?: number; initialScheduleId?: string;
  botName(id: string): string; creatorName(uid: string): string; locale: string;
}): ReactElement {
  const t = useTeamsText(locale);
  const { teamId, generation } = scope;
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const cursor = cursors.at(-1);
  const [attempt, setAttempt] = useState(0);
  const [selectedId, setSelectedId] = useState(initialScheduleId);
  const query = useMemo(() => ({ api, teamId, generation, conversationId, channelGeneration, selectedId, cursor, attempt }),
    [api, teamId, generation, conversationId, channelGeneration, selectedId, cursor, attempt]);
  const [read, setRead] = useState<{ query: typeof query; value: ScheduleRead }>();
  const current = read?.query === query ? read.value : undefined;
  const result = current?.status === 'ready' ? current.result : undefined;
  const [mode, setMode] = useState<ScheduleMode>({ kind: 'detail' });
  const [changingApi, setChangingApi] = useState<MessageApi>();
  const changing = changingApi === api;
  const [changeError, setChangeError] = useState('');
  const mutation = useRef<AbortController>();
  const conflict = isScheduleConflict(changeError);
  const selected = selectedId ? result?.schedules.find(row => row.id === selectedId) : undefined;
  const reasonKey = runReasons.get(selected?.lastRun?.reason ?? '');
  const pendingReasonKey = runReasons.get(selected?.pendingRun?.reason ?? '');
  const missedReasonKey = runReasons.get(selected?.lastMissed?.reason ?? '');
  const titleCounts = new Map<string, number>();
  if (result && !selectedId) {
    for (const row of result.schedules) titleCounts.set(row.title, (titleCounts.get(row.title) ?? 0) + 1);
  }

  useEffect(() => {
    const controller = new AbortController();
    const { api, teamId, generation, conversationId, channelGeneration, selectedId, cursor } = query;
    const destination = { conversationId, ...(channelGeneration === undefined ? {} : { channelGeneration }) };
    const payload = selectedId ? { ...destination, scheduleId: selectedId }
      : { ...destination, summary: true as const, ...(cursor === undefined ? {} : { after: cursor }) };
    const load = async () => {
      try {
        const result = await api.messages<ChatScheduleListResult>(executionCommand({ teamId, generation }, 'listChatSchedules', payload), controller.signal);
        if (!controller.signal.aborted) setRead({ query, value: { status: 'ready', result } });
      } catch (error) {
        const code = error instanceof Error ? error.message : 'UNKNOWN';
        if (!controller.signal.aborted) setRead({ query, value: { status: 'failed', error: code } });
      }
    };
    void load();
    return () => controller.abort();
  }, [query]);
  useEffect(() => () => {
    mutation.current?.abort();
    mutation.current = undefined;
  }, [api]);

  const refresh = () => {
    setChangeError('');
    setMode({ kind: 'detail' });
    setAttempt(value => value + 1);
  };
  const change = async (schedule: ChatSchedule, action: ChatScheduleChange['action'], fields?: ChatScheduleFields) => {
    if (mutation.current || conflict) return;
    const controller = new AbortController();
    mutation.current = controller;
    setChangingApi(api);
    setChangeError('');
    try {
      const { schedule: updated } = await changeSchedule(api, scope, {
        conversationId, ...(channelGeneration === undefined ? {} : { channelGeneration }),
        scheduleId: schedule.id, expectedRevision: schedule.revision, action, ...fields,
      }, controller.signal);
      if (controller.signal.aborted) return;
      setRead({ query, value: { status: 'ready', result: { schedules: [updated] } } });
      setMode({ kind: 'detail' });
    } catch (error) {
      if (!controller.signal.aborted) setChangeError(error instanceof Error ? error.message : 'UNKNOWN');
    } finally {
      if (!controller.signal.aborted) {
        mutation.current = undefined;
        setChangingApi(undefined);
      }
    }
  };

  const show = (id?: string) => {
    setSelectedId(id);
    setChangeError('');
    setMode({ kind: 'detail' });
  };
  const back = <button type="button" className="tw-link tw-schedule-back" disabled={changing} autoFocus onClick={() => show()}>
    <Icon name="chevronLeft" size={14} />{t('teams_chat_schedules')}
  </button>;
  const leaveMode = () => { setMode({ kind: 'detail' }); if (!conflict) setChangeError(''); };
  const pendingRun = selected?.pendingRun ? <p>
    {pendingTime(selected, locale, t)}
    {pendingReasonKey ? <span className="tw-hint tw-schedule-reason">{t(pendingReasonKey)}</span> : null}
  </p> : null;
  const lastMissed = selected?.lastMissed ? <p>
    {missedTime(selected, locale, t)}
    {missedReasonKey ? <span className="tw-hint tw-schedule-reason">{t(missedReasonKey)}</span> : null}
  </p> : null;

  const nextCursor = result?.nextCursor;
  const pauseReason = selected?.pauseReason && runReasons.get(selected.pauseReason);
  return (
    <div className="tw-form tw-schedules">
      {selectedId ? back : null}
      {!current ? <p role="status">{t('teams_loading')}</p> : null}
      {current?.status === 'failed' ? <p role="alert" className="tw-error">{scheduleError(current.error, locale)}</p> : null}
      {result && !selectedId ? result.schedules.length ?
        <ul className="tw-schedule-list">{result.schedules.map(row => <li key={row.id}>
          <button type="button" className="tw-schedule-row" onClick={() => show(row.id)}>
            <span><strong>{row.title || t('teams_chat_schedule_hidden_title')}</strong><small>{botName(row.sharedBotId)} · {creatorName(row.creatorUid)}</small>
              {row.pendingRun ? <small>{pendingTime(row, locale, t)}</small> : null}
              {row.lastMissed ? <small>{missedTime(row, locale, t)}</small> : null}
              {(titleCounts.get(row.title) ?? 0) > 1 ? <small>{row.id}</small> : null}</span>
            <span className="tw-hint">{t(statuses[row.status])}</span>
          </button>
        </li>)}</ul> : <p>{t('teams_chat_schedule_empty')}</p> : null}
      {result && selectedId && !selected ? <p role="status">{t('teams_chat_schedule_unavailable')}</p> : null}
      {selected ? <>
        <div className="tw-schedule-heading"><h2>{selected.title || t('teams_chat_schedule_hidden_title')}</h2><span className="tw-hint">{t(statuses[selected.status])}</span></div>
        <p className="tw-hint">{botName(selected.sharedBotId)} · {t('teams_chat_schedule_creator_fmt', creatorName(selected.creatorUid))}</p>
        {pauseReason ? <p className="tw-hint">{t(pauseReason)}</p> : null}
        {mode.kind === 'edit' ? <>
          {pendingRun}
          {lastMissed}
          <ChatScheduleEditor key={mode.schedule.revision} schedule={mode.schedule} locale={locale}
            busy={changing} conflict={conflict} onBack={leaveMode} onSave={fields => void change(mode.schedule, 'update', fields)} />
        </> : <>
          {selected.prompt ? <p className="tw-schedule-prompt">{selected.prompt}</p> : null}
          <p><code>{selected.cron}</code> · {selected.timeZone}</p>
          <p>{selected.nextRunAt === undefined ? t('teams_chat_schedule_no_next_run')
            : t('teams_chat_schedule_next_run_fmt', scheduleTime(selected.nextRunAt, locale, selected.timeZone))}</p>
          {pendingRun}
          {selected.lastRun ? <p>
            {t('teams_chat_schedule_last_run_fmt', scheduleTime(selected.lastRun.scheduledFor, locale, selected.timeZone),
              t(runStates.get(selected.lastRun.state) ?? 'teams_chat_schedule_run_unknown'))}
            {reasonKey ? <span className="tw-hint tw-schedule-reason">{t(reasonKey)}</span> : null}
          </p> : <p>{t('teams_chat_schedule_run_never')}</p>}
          {selected.lastRun?.resultText ? <p className="tw-schedule-result">{selected.lastRun.resultText}</p> : null}
          {lastMissed}
          {mode.kind === 'cancel' ? <>
            <p>{t(selected.canManage ? 'teams_chat_schedule_cancel_confirm' : 'teams_chat_schedule_disable_confirm')}</p>
            <div className="tw-dialog-actions">
              <button type="button" disabled={changing} autoFocus onClick={leaveMode}>{t('remote_back')}</button>
              <button type="button" className="tw-danger-btn" disabled={changing || conflict} onClick={() => void change(mode.schedule, 'cancel')}>
                {t(selected.canManage ? 'teams_chat_schedule_cancel' : 'teams_chat_schedule_disable')}
              </button>
            </div>
          </> : selected.status !== 'cancelled' && (selected.canManage || selected.canDisable) ? <div className="tw-dialog-actions">
            {selected.canManage ? <button type="button" disabled={changing || conflict} onClick={() => setMode({ kind: 'edit', schedule: selected })}>{t('teams_chat_schedule_edit')}</button> : null}
            {selected.status === 'active' ? <button type="button" disabled={changing || conflict} onClick={() => void change(selected, 'pause')}>{t('teams_chat_schedule_pause')}</button> : null}
            {selected.status === 'paused' && selected.canManage ? <button type="button" disabled={changing || conflict} onClick={() => void change(selected, 'resume')}>{t('teams_chat_schedule_resume')}</button> : null}
            <button type="button" className="tw-danger-btn" disabled={changing || conflict} onClick={() => setMode({ kind: 'cancel', schedule: selected })}>
              {t(selected.canManage ? 'teams_chat_schedule_cancel' : 'teams_chat_schedule_disable')}
            </button>
          </div> : null}
        </>}
      </> : null}
      {changeError ? <p className="tw-error" role="alert">{scheduleError(changeError, locale)}</p> : null}
      <div className="tw-dialog-actions">
        {!selectedId && cursors.length > 1 ? <button type="button" onClick={() => setCursors(cursors.slice(0, -1))}>
          {t('tw_dsw_previous')}
        </button> : null}
        {!selectedId && nextCursor ? <button type="button" onClick={() => setCursors([...cursors, nextCursor])}>
          {t('tw_dataset_next')}
        </button> : null}
        <button type="button" onClick={refresh} disabled={!current || changing}>
          {t(current?.status === 'failed' ? 'common_retry' : 'teams_list_refresh')}
        </button>
      </div>
    </div>
  );
}

function ChatScheduleEditor({ schedule, locale, busy, conflict, onBack, onSave }: {
  schedule: ChatSchedule; locale: string; busy: boolean; conflict: boolean; onBack(): void; onSave(fields: ChatScheduleFields): void;
}): ReactElement {
  const t = useTeamsText(locale);
  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const read = (key: keyof ChatScheduleFields) => String(data.get(key) ?? '').trim();
    onSave({ title: read('title'), prompt: read('prompt'), cron: read('cron'), timeZone: read('timeZone') });
  };
  return <form className="tw-form" onSubmit={save}>
    <label>{t('teams_chat_schedule_title')}<input name="title" defaultValue={schedule.title} maxLength={120} required autoFocus /></label>
    <label>{t('teams_chat_schedule_prompt')}<textarea name="prompt" defaultValue={schedule.prompt} rows={4} required /></label>
    <label>{t('teams_chat_schedule_cron')}<input name="cron" defaultValue={schedule.cron} maxLength={160} required spellCheck={false} /></label>
    <label>{t('teams_chat_schedule_time_zone')}<input name="timeZone" defaultValue={schedule.timeZone} maxLength={128} required spellCheck={false} /></label>
    <div className="tw-dialog-actions">
      <button type="button" onClick={onBack} disabled={busy}>{t('common_cancel')}</button>
      <button type="submit" className="tw-primary" disabled={busy || conflict}>{t('common_save')}</button>
    </div>
  </form>;
}
