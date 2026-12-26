import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { InboxNoticeTarget } from './contracts.js';
import type { MessageAttachment } from '../teams/attachments.js';
import { ChatScheduleReceipt } from '../teams/ChatScheduleReceipt.js';
import { executionCommand, type TeamTaskView } from '../teams/execution.js';
import { readHeldRepliesOf } from '../teams/held-replies.js';
import { serviceCommand, type HostedServicesApi } from '../teams/hosted-service.js';
import { MessageFiles } from '../teams/MessageFiles.js';
import { useTeamsText } from '../teams/i18n.js';
import type { MessageApi } from '../teams/messages.js';
import type { RenderMarkdown } from '../teams/ui.js';

interface Scope {
  kind: 'team' | 'service';
  sourceId: string;
  generation: number;
  conversationId: string;
}
type SourceApi = Pick<MessageApi, 'messages' | 'historyPage'> | Pick<HostedServicesApi, 'serviceMessages'>;
interface Preview {
  text?: string;
  recalled?: boolean;
  task?: TeamTaskView;
  attachments?: MessageAttachment[];
  markdown?: true;
  chatScheduleId?: string;
}
type SourceMessage = {
  id: string; seq: number; text: string; recalled?: boolean; taskId?: string; waitId?: string;
  author?: { kind: string }; attachments?: MessageAttachment[]; chatScheduleId?: string;
};

export async function readSourceNotice(api: SourceApi, scope: Scope, target: InboxNoticeTarget): Promise<Preview> {
  const key = [scope.kind, scope.sourceId, scope.conversationId].join(':');
  if ((target.key && target.key !== key) || (target.generation !== undefined && target.generation !== scope.generation))
    throw Error('STALE_MEMBERSHIP');
  const teamScope = { teamId: scope.sourceId, generation: scope.generation };
  const serviceScope = { serviceId: scope.sourceId, generation: scope.generation };
  let task: TeamTaskView | undefined;
  let messageId = target.messageId;
  const waitNotice = target.kind === 'approval' || target.kind === 'input';
  if (target.taskId) {
    const payload = { taskId: target.taskId };
    task = 'messages' in api
      ? await api.messages<TeamTaskView>(executionCommand(teamScope, 'getTask', payload))
      : await api.serviceMessages<TeamTaskView>(serviceCommand(serviceScope, 'getTask', payload));
    if (task.taskId !== target.taskId || task.conversationId !== scope.conversationId)
      throw Error('TARGET_UNAVAILABLE');
    if (task.state === 'awaiting_approval' && target.kind === 'approval' && !messageId && 'messages' in api) {
      const replies = await readHeldRepliesOf(api, teamScope, [task.sharedBotId], scope.conversationId);
      return { task, text: replies.find(reply => reply.taskId === task?.taskId)?.text, markdown: true };
    }
    if (target.kind === 'failure') return { task };
    if (target.kind === 'completion' || (!target.kind && task.state === 'completed')) {
      if (task.state !== 'completed' || !task.replyId || (messageId && task.replyId !== messageId))
        return { task };
      messageId = task.replyId;
    } else if (!waitNotice || !messageId) {
      return { task };
    }
  }
  if (!Number.isSafeInteger(target.through) || target.through < 1 || target.through >= Number.MAX_SAFE_INTEGER)
    throw Error('TARGET_UNAVAILABLE');
  type Page = { messages: SourceMessage[] };
  const command = { action: 'noticeMessage' as const, conversationId: scope.conversationId, seq: target.through,
    ...(messageId ? { messageId } : {}) };
  // A notice is an explicit preview. Reauthorize current source and membership on the service on every load.
  const page = 'messages' in api
    ? await api.messages<Page>({ ...command, ...teamScope })
    : await api.serviceMessages<Page>({ ...command, ...serviceScope });
  const found = page.messages.find(row => row.seq === target.through && (!messageId || row.id === messageId));
  if (!found || (task && waitNotice &&
    (found.taskId !== task.taskId || !found.waitId || found.author?.kind !== 'shared_bot')))
    throw Error('TARGET_UNAVAILABLE');
  return {
    text: found.recalled ? '' : found.text,
    recalled: found.recalled,
    ...(task ? { task } : {}),
    ...(!found.recalled && found.attachments?.length ? { attachments: found.attachments } : {}),
    ...(!found.recalled && found.author?.kind === 'shared_bot' ? { markdown: true as const } : {}),
    ...(scope.kind === 'team' && !found.recalled && found.author?.kind === 'shared_bot' && typeof found.chatScheduleId === 'string'
      && /^[A-Za-z0-9_-]{8,64}$/u.test(found.chatScheduleId) ? { chatScheduleId: found.chatScheduleId } : {}),
  };
}

/** The transcript and its read observer mount after the person leaves the preview. */
export function SourceNoticePreview({ api, kind, sourceId, generation, conversationId, target, locale, renderMarkdown, renderChatSchedule, onReturn }: Scope & {
  api: SourceApi;
  target: InboxNoticeTarget;
  locale: string;
  renderMarkdown?: RenderMarkdown;
  renderChatSchedule?(id: string, onClose: () => void): ReactNode;
  onReturn(): void;
}) {
  const t = useTeamsText(locale);
  const request = useMemo(() => ({ api, scope: { kind, sourceId, generation, conversationId }, target: { ...target } }),
    [api, kind, sourceId, generation, conversationId, target.key, target.generation, target.through, target.messageId, target.taskId, target.kind, target.noticeId]);
  const [result, setResult] = useState<{ request: typeof request; preview: Preview | null }>();
  const [openScheduleId, setOpenScheduleId] = useState<string>();
  useEffect(() => {
    let active = true, loading = false;
    const load = async () => {
      if (loading || globalThis.document?.visibilityState === 'hidden') return;
      loading = true;
      try {
        const preview = await readSourceNotice(request.api, request.scope, request.target);
        if (active) setResult({ request, preview });
      } catch {
        if (active) setResult({ request, preview: null });
      } finally {
        loading = false;
      }
    };
    void load();
    globalThis.document?.addEventListener('visibilitychange', load);
    globalThis.addEventListener?.('online', load);
    const timer = setInterval(load, 10_000);
    return () => {
      active = false;
      clearInterval(timer);
      globalThis.document?.removeEventListener('visibilitychange', load);
      globalThis.removeEventListener?.('online', load);
    };
  }, [request]);
  const value = result?.request === request ? result.preview : undefined;
  const task = value?.task;
  const chatScheduleId = value?.chatScheduleId;
  const status = target.kind === 'approval' ? t('teams_task_waiting_approval')
    : target.kind === 'input' ? t('teams_task_waiting')
    : target.kind === 'failure' ? t('inbox_preview_task_failed')
    : target.kind === 'completion' ? t('inbox_preview_task_completed')
    : task?.state === 'awaiting_approval' ? t('teams_task_waiting_approval') : undefined;
  return (
    <section className="tw-scope tw-conv" aria-label={t('inbox_notice')}>
      <header className="tw-conv-head"><h2>{t('inbox_notice')}</h2></header>
      {value === undefined ? <p role="status">{t('inbox_notice_loading')}</p>
        : value === null ? <p role="alert">{t('inbox_notice_unavailable')}</p>
        : <>
          {status ? <p>{status}</p> : null}
          {value.recalled ? <p>{t('teams_message_recalled')}</p>
            : value.text && value.markdown && renderMarkdown ? <div className="tw-md">{renderMarkdown(value.text)}</div>
            : value.text ? <p>{value.text}</p> : null}
          {value.attachments?.length && 'messages' in api ? <MessageFiles api={api} scope={{ teamId: sourceId, generation }}
            files={value.attachments} locale={locale} /> : null}
          {chatScheduleId && renderChatSchedule ? <ChatScheduleReceipt locale={locale}
            onOpen={() => setOpenScheduleId(chatScheduleId)} /> : null}
        </>}
      <button type="button" onClick={onReturn}>{t('tw_panel_back_chat')}</button>
      {openScheduleId && openScheduleId === chatScheduleId ? renderChatSchedule?.(openScheduleId, () => setOpenScheduleId(undefined)) : null}
    </section>
  );
}
