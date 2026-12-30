import type { Locale } from '../utils/locale';

const messages = {
  none: { en: 'No deletion request found.', zh: '未查到删除申请。' },
  pending: { en: 'Request received. Deletion is pending.', zh: '已收到申请，正在等待处理。' },
  processing: { en: 'Deletion is in progress.', zh: '正在处理删除申请。' },
  review_required: {
    en: 'A manual review is needed, for example to check shared data. Contact support for timing.',
    zh: '需要人工复核，例如确认共享数据的归属。请联系支持团队了解进度。',
  },
  completed: { en: 'Account deletion is complete.', zh: '账号删除已完成。' },
  failed: {
    en: 'Deletion did not finish. The service will retry. Check again later or contact support.',
    zh: '删除尚未完成，服务将重试。请稍后查询或联系支持团队。',
  },
};
export type DeletionStatus = keyof typeof messages;
export type DeletionResult = { status: DeletionStatus; requestId?: string };

export function statusText(status: DeletionStatus, locale: Locale) {
  return messages[status][locale];
}

export class DeletionError extends Error {}

const receiptPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu;

type Query = { receipt: string } | { token: string; submit?: { requestId: string; appleAccessToken?: string } };

export async function deletionRequest(query: Query): Promise<DeletionResult> {
  const submit = 'token' in query ? query.submit : undefined;
  if (('receipt' in query && !receiptPattern.test(query.receipt)) || (submit && !receiptPattern.test(submit.requestId))) {
    throw new DeletionError('invalid_receipt');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const response = await fetch('/v1/account/deletion', {
      method: submit ? 'POST' : 'GET',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      // Send an origin without a path or query so the backend can enforce its allowlist.
      referrerPolicy: 'origin',
      signal: controller.signal,
      headers: {
        Authorization: 'token' in query ? `Bearer ${query.token}` : `DeletionReceipt ${query.receipt}`,
        ...(submit && { 'Content-Type': 'application/json' }),
      },
      body: submit && JSON.stringify({ confirm: true, requestId: submit.requestId, appleAccessToken: submit.appleAccessToken }),
    });
    const data = await response.json();
    if (!response.ok) throw new DeletionError(data?.error ?? 'temporarily_unavailable');
    if (!data || typeof data.status !== 'string' || !Object.prototype.hasOwnProperty.call(messages, data.status)
        || (submit && data.status === 'none')
        || (data.requestId !== undefined && (typeof data.requestId !== 'string' || !receiptPattern.test(data.requestId)))) {
      throw new DeletionError('temporarily_unavailable');
    }
    return { status: data.status, requestId: data.requestId };
  } finally {
    clearTimeout(timer);
  }
}
