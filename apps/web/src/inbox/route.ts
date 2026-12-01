import { inboxKey, type InboxRoute, type InboxNotice, type InboxNoticeTarget } from '../../../../packages/inbox/contracts';
import { remoteSessionRoute } from '../app/router';
import { appendInboxNoticeTarget } from './noticeTarget';
export { noticeTargetFromSearch } from './noticeTarget';

export function sourceRoute(row: InboxRoute, target?: InboxNoticeTarget): string | undefined {
  const { ref } = row;
  if (
    inboxKey(ref) !== row.key ||
    (target?.key && target.key !== row.key) ||
    (target?.generation !== undefined && target.generation !== ref.generation)
  )
    throw new Error('INVALID_INBOX_REF');
  let path: string;
  const params = new URLSearchParams();
  if (ref.kind === 'assistant') {
    if (!row.remoteHostId) return;
    path = remoteSessionRoute(row.remoteHostId, ref.conversationId);
    params.set('inbox', row.key);
  } else if (ref.kind === 'service') {
    path = '/services/' + encodeURIComponent(ref.sourceId);
    params.set('session', ref.conversationId);
  } else if (row.category === 'friend' && row.peerUid) {
    path = '/friends';
    params.set('chat', row.peerUid);
  } else {
    path = '/teams';
    params.set('team', ref.sourceId);
    params.set('chat', ref.conversationId);
  }
  if (target) appendInboxNoticeTarget(params, { ...target, key: row.key, generation: ref.generation });
  return path + '?' + params;
}

/** A canonical key can name a team or service without granting access to its content. */
export function noticeRoute(notice: InboxNotice): InboxRoute | undefined {
  const parts = /^(team|service|assistant):([A-Za-z0-9_-]{1,128}):([A-Za-z0-9_-]{1,128})$/u.exec(notice.key);
  if (!parts || !Number.isSafeInteger(notice.generation) || notice.generation < 1) return;
  const [key, kind, sourceId, conversationId] = parts;
  const ref = { kind: kind as InboxRoute['ref']['kind'], sourceId: sourceId!, conversationId: conversationId!, generation: notice.generation };
  if (notice.route) {
    if (notice.route.key === key && inboxKey(notice.route.ref) === key && notice.route.ref.generation === notice.generation)
      return notice.route;
    return;
  }
  if (ref.kind !== 'assistant') return { key, ref, category: ref.kind };
}
