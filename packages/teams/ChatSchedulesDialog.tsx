import { useEffect, useState, type FormEvent, type ReactElement } from 'react';
import { executionCommand, type ChatSchedule, type ChatScheduleChange, type ChatScheduleChangeResult,
  type ChatScheduleFields, type ChatScheduleListResult, type ChatScheduleScope, type ExecutionScope } from './execution.js';
import { messageErrorText } from './errors.js';
import { intlTag, tk, useTeamsText, type TeamsKey, type TeamsText } from './i18n.js';
import type { MessageApi } from './messages.js';
import { Dialog, Icon } from './ui';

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
  ['CHAT_SCHEDULE_HOST_UNSUPPORTED', tk('teams_chat_schedule_reason_host_unsupported')],
  ['DEPLOYMENT_REQUIRED', tk('tw_error_host')], ['HOST_UNAVAILABLE', tk('tw_error_host')],
  ['REQUEST_QUOTA_EXCEEDED', tk('tw_error_quota')],
  ['CONVERSATION_REQUIRED', tk('tw_error_access_changed')], ['STALE_MEMBERSHIP', tk('tw_error_access_changed')],
  ['STALE_CHANNEL_MEMBERSHIP', tk('teams_settings_channel_membership_changed')], ['CHANNEL_POSTING_DENIED', tk('tw_channel_posting_changed')],
  ['BOT_USE_REQUIRED', tk('teams_error_bot_access_changed')], ['BOT_PARTICIPANT_REQUIRED', tk('teams_error_bot_access_changed')],
  ['BOT_MAINTAINER_CHANGED', tk('teams_error_bot_access_changed')],
]);

function scheduleTime(at: number, locale: string, timeZone: string): string {
  const options: Intl.DateTimeFormatOptions = {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  };
  try { return new Intl.DateTimeFormat(intlTag(locale), { ...options, timeZone }).format(at); }
  catch { return new Intl.DateTimeFormat(intlTag(locale), { ...options, timeZone: 'UTC' }).format(at); }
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

type ScheduleList = { status: 'loading' } | { status: 'ready'; rows: ChatSchedule[] } | { status: 'failed'; error: string };
type ScheduleMode = { kind: 'detail' } | { kind: 'edit'; schedule: ChatSchedule } | { kind: 'cancel'; schedule: ChatSchedule };

export function ChatScheduleReceipt({ locale, onOpen }: { locale: string; onOpen(): void }): ReactElement {
  const t = useTeamsText(locale);
  return <button type="button" className="tw-link" aria-haspopup="dialog" onClick={onOpen}>
    <Icon name="clock" size={14} />{t('teams_chat_schedule_open')}
  </button>;
}

export function ChatSchedulesDialog({ api, scope, conversation, channelGeneration, initialScheduleId, botName, creatorName, locale, onClose }: {
  api: MessageApi; scope: ExecutionScope; conversation: { id: string; title: string }; channelGeneration?: number; initialScheduleId?: string;
  botName(id: string): string; creatorName(uid: string): string; locale: string; onClose(): void;
}): ReactElement {
  const t = useTeamsText(locale);
  const { teamId, generation } = scope, conversationId = conversation.id;
  const [list, setList] = useState<ScheduleList>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [selectedId, setSelectedId] = useState(initialScheduleId);
  const [mode, setMode] = useState<ScheduleMode>({ kind: 'detail' });
  const [changing, setChanging] = useState(false);
  const [changeError, setChangeError] = useState('');
  const selected = list.status === 'ready' ? list.rows.find(row => row.id === selectedId) : undefined;
  const reasonKey = runReasons.get(selected?.lastRun?.reason ?? '');
  const pendingReasonKey = runReasons.get(selected?.pendingRun?.reason ?? '');
  const missedReasonKey = runReasons.get(selected?.lastMissed?.reason ?? '');
  const titleCounts = new Map<string, number>();
  if (list.status === 'ready' && !selectedId) {
    for (const row of list.rows) titleCounts.set(row.title, (titleCounts.get(row.title) ?? 0) + 1);
  }
  const payloadScope: ChatScheduleScope = { conversationId, ...(channelGeneration !== undefined ? { channelGeneration } : {}) };

  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      try {
        const payload = { conversationId, ...(channelGeneration !== undefined ? { channelGeneration } : {}) };
        const result = await api.messages<ChatScheduleListResult>(executionCommand({ teamId, generation }, 'listChatSchedules', payload), controller.signal);
        if (!controller.signal.aborted) setList({ status: 'ready', rows: result.schedules });
      } catch (error) {
        if (!controller.signal.aborted) setList({ status: 'failed', error: error instanceof Error ? error.message : 'UNKNOWN' });
      }
    };
    void load();
    return () => controller.abort();
  }, [api, teamId, generation, conversationId, channelGeneration, attempt]);

  const refresh = () => {
    setChangeError('');
    setMode({ kind: 'detail' });
    setList({ status: 'loading' });
    setAttempt(value => value + 1);
  };
  const change = async (schedule: ChatSchedule, action: ChatScheduleChange['action'], fields?: ChatScheduleFields) => {
    if (changing) return;
    setChanging(true);
    setChangeError('');
    try {
      const result = await api.messages<ChatScheduleChangeResult>(executionCommand(scope, 'changeChatSchedule', {
        ...payloadScope, scheduleId: schedule.id, expectedRevision: schedule.revision, action, ...fields,
      }));
      setList(current => current.status === 'ready'
        ? { status: 'ready', rows: current.rows.map(row => row.id === result.schedule.id ? result.schedule : row) } : current);
      setMode({ kind: 'detail' });
    } catch (error) {
      setChangeError(error instanceof Error ? error.message : 'UNKNOWN');
    } finally { setChanging(false); }
  };

  const show = (id?: string) => {
    setSelectedId(id);
    setChangeError('');
    setMode({ kind: 'detail' });
  };
  const back = <button type="button" className="tw-link tw-schedule-back" disabled={changing} autoFocus onClick={() => show()}>
    <Icon name="chevronLeft" size={14} />{t('teams_chat_schedules')}
  </button>;
  const leaveMode = () => { setMode({ kind: 'detail' }); setChangeError(''); };
  const pendingRun = selected?.pendingRun ? <p>
    {pendingTime(selected, locale, t)}
    {pendingReasonKey ? <span className="tw-hint tw-schedule-reason">{t(pendingReasonKey)}</span> : null}
  </p> : null;
  const lastMissed = selected?.lastMissed ? <p>
    {missedTime(selected, locale, t)}
    {missedReasonKey ? <span className="tw-hint tw-schedule-reason">{t(missedReasonKey)}</span> : null}
  </p> : null;

  return <Dialog title={t('teams_chat_schedules')} subtitle={conversation.title} closeLabel={t('common_close')} onClose={onClose}>
    <div className="tw-form tw-schedules">
      {list.status === 'loading' ? <p role="status">{t('teams_loading')}</p> : null}
      {list.status === 'failed' ? <p role="alert" className="tw-error">{scheduleError(list.error, locale)}</p> : null}
      {list.status === 'ready' && !selectedId ? list.rows.length ?
        <ul className="tw-schedule-list">{list.rows.map(row => <li key={row.id}>
          <button type="button" className="tw-schedule-row" onClick={() => show(row.id)}>
            <span><strong>{row.title}</strong><small>{botName(row.sharedBotId)} · {creatorName(row.creatorUid)}</small>
              {row.pendingRun ? <small>{pendingTime(row, locale, t)}</small> : null}
              {row.lastMissed ? <small>{missedTime(row, locale, t)}</small> : null}
              {(titleCounts.get(row.title) ?? 0) > 1 ? <small>{row.id}</small> : null}</span>
            <span className="tw-hint">{t(statuses[row.status])}</span>
          </button>
        </li>)}</ul> : <p>{t('teams_chat_schedule_empty')}</p> : null}
      {list.status === 'ready' && selectedId && !selected ? <>{back}<p role="status">{t('teams_chat_schedule_unavailable')}</p></> : null}
      {selected ? <>
        {back}
        <div className="tw-schedule-heading"><h2>{selected.title}</h2><span className="tw-hint">{t(statuses[selected.status])}</span></div>
        <p className="tw-hint">{botName(selected.sharedBotId)} · {t('teams_chat_schedule_creator_fmt', creatorName(selected.creatorUid))}</p>
        {mode.kind === 'edit' ? <>
          {pendingRun}
          {lastMissed}
          <ChatScheduleEditor key={mode.schedule.revision} schedule={mode.schedule} locale={locale}
            busy={changing} onBack={leaveMode} onSave={fields => void change(mode.schedule, 'update', fields)} />
        </> : <>
          <p className="tw-schedule-prompt">{selected.prompt}</p>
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
              <button type="button" className="tw-danger-btn" disabled={changing} onClick={() => void change(mode.schedule, 'cancel')}>
                {t(selected.canManage ? 'teams_chat_schedule_cancel' : 'teams_chat_schedule_disable')}
              </button>
            </div>
          </> : selected.status !== 'cancelled' && (selected.canManage || selected.canDisable) ? <div className="tw-dialog-actions">
            {selected.canManage ? <button type="button" disabled={changing} onClick={() => setMode({ kind: 'edit', schedule: selected })}>{t('teams_chat_schedule_edit')}</button> : null}
            {selected.status === 'active' ? <button type="button" disabled={changing} onClick={() => void change(selected, 'pause')}>{t('teams_chat_schedule_pause')}</button> : null}
            {selected.status === 'paused' && selected.canManage ? <button type="button" disabled={changing} onClick={() => void change(selected, 'resume')}>{t('teams_chat_schedule_resume')}</button> : null}
            <button type="button" className="tw-danger-btn" disabled={changing} onClick={() => setMode({ kind: 'cancel', schedule: selected })}>
              {t(selected.canManage ? 'teams_chat_schedule_cancel' : 'teams_chat_schedule_disable')}
            </button>
          </div> : null}
        </>}
      </> : null}
      {changeError ? <p className="tw-error" role="alert">{scheduleError(changeError, locale)}</p> : null}
      <div className="tw-dialog-actions">
        <button type="button" onClick={refresh} disabled={list.status === 'loading' || changing}>
          {t(list.status === 'failed' ? 'common_retry' : 'teams_list_refresh')}
        </button>
      </div>
    </div>
  </Dialog>;
}

function ChatScheduleEditor({ schedule, locale, busy, onBack, onSave }: {
  schedule: ChatSchedule; locale: string; busy: boolean; onBack(): void; onSave(fields: ChatScheduleFields): void;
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
      <button type="submit" className="tw-primary" disabled={busy}>{t('common_save')}</button>
    </div>
  </form>;
}
