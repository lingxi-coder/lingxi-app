import type { InboxCommand, InboxItem, InboxReadBatch } from './contracts.js';

/** Only a matching cloud receipt can retire a durable outbox operation. */
export function checkInboxMutationReceipt(command: object, body: unknown): void {
  const mutation = command as InboxCommand;
  const receipt = body as { item?: InboxItem; results?: { key: string; ok: boolean }[] } | null;
  switch (mutation.action) {
    case 'markRead':
    case 'markUnread':
    case 'preferences':
      if (receipt?.item?.key !== mutation.key || receipt?.item?.ref?.generation !== mutation.generation)
        throw new Error('INBOX_REQUEST_FAILED');
      break;
    case 'markAllRead': {
      // Firestore returns one result per input, including explicit refusals, in request order.
      const results = receipt?.results;
      if (!Array.isArray(results) || results.length !== mutation.entries.length ||
          results.some((result, i) => result?.key !== mutation.entries[i]?.key || typeof result?.ok !== 'boolean'))
        throw new Error('INBOX_REQUEST_FAILED');
      break;
    }
    case 'markAllReadSnapshot':
    case 'readBatchStatus': {
      // Desktop applies its frozen local rows only after the cloud accepts the same job.
      const id = mutation.action === 'markAllReadSnapshot' ? mutation.operationId : mutation.jobId;
      const job = body as InboxReadBatch | null;
      if (!job || job.jobId !== id || !['queued', 'running', 'complete', 'expired'].includes(job.state) ||
          [job.processed, job.changed].some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 0)))
        throw new Error('INBOX_REQUEST_FAILED');
      break;
    }
  }
}

function tokenBeforeAbort(getToken: () => Promise<string>, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    void Promise.resolve().then(getToken).then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', abort);
    });
  });
}

/** The token provider must check that the original account is still signed in. */
export function createInboxRequest<Command extends object = InboxCommand>(
  endpoint: string,
  getToken: () => Promise<string>,
  fetcher = fetch,
) {
  return async <T>(command: Command, options?: { signal?: AbortSignal }): Promise<T> => {
    const timeout = AbortSignal.timeout(25_000);
    const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const token = await tokenBeforeAbort(getToken, signal);
    signal.throwIfAborted();
    const response = await fetcher(endpoint, {
      method: 'POST',
      credentials: 'omit',
      cache: 'no-store',
      signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(command),
    });
    const body = await response.json().catch(() => {
      signal.throwIfAborted();
      if (response.ok) throw new Error('INBOX_REQUEST_FAILED');
      return {};
    });
    signal.throwIfAborted();
    if (!response.ok)
      throw new Error(
        typeof body?.error === 'string'
          ? body.error
          : body?.error?.code ||
            (response.status === 401
              ? 'INVALID_SESSION'
              : response.status === 403
                ? 'SOURCE_ACCESS_REQUIRED'
                : 'INBOX_REQUEST_FAILED'),
      );
    checkInboxMutationReceipt(command, body);
    return body as T;
  };
}
