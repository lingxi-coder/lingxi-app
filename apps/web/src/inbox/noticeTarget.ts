import type { InboxNoticeTarget } from '../../../../packages/inbox/contracts';

const safe = /^[A-Za-z0-9_-]{1,128}$/u;
export function noticeTargetFromSearch(search: string): InboxNoticeTarget | undefined {
  const params = new URLSearchParams(search);
  if (params.get('preview') !== '1') return;
  const raw = params.get('through'),
    through = raw && /^\d+$/u.test(raw) ? Number(raw) : -1;
  const messageId = params.get('messageId'),
    taskId = params.get('taskId');
  const kind = params.get('kind'), noticeId = params.get('noticeId');
  const gen = params.get('generation'),
    key = params.get('inbox');
  return {
    through:
      Number.isSafeInteger(through) && (!messageId || safe.test(messageId)) && (!taskId || safe.test(taskId))
        ? through
        : -1,
    ...(messageId && safe.test(messageId) ? { messageId } : {}),
    ...(taskId && safe.test(taskId) ? { taskId } : {}),
    ...(kind && /^[a-z_]{1,32}$/u.test(kind) ? { kind } : {}),
    ...(noticeId && /^[a-f0-9]{64}$/u.test(noticeId) ? { noticeId } : {}),
    ...(gen ? { generation: Number(gen) } : {}),
    ...(key ? { key } : {}),
  };
}
export function appendInboxNoticeTarget(params: URLSearchParams, target: InboxNoticeTarget) {
  params.set('preview', '1');
  params.set('through', String(target.through));
  if (target.kind) params.set('kind', target.kind);
  if (target.noticeId) params.set('noticeId', target.noticeId);
  if (target.key) params.set('inbox', target.key);
  if (target.generation !== undefined) params.set('generation', String(target.generation));
  if (target.messageId) params.set('messageId', target.messageId);
  if (target.taskId) params.set('taskId', target.taskId);
}
