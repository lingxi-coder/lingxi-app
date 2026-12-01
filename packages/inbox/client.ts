import type { InboxCommand } from './contracts.js';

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
      return {};
    });
    if (!response.ok)
      throw new Error(
        typeof body.error === 'string'
          ? body.error
          : body.error?.code ||
            (response.status === 401
              ? 'INVALID_SESSION'
              : response.status === 403
                ? 'SOURCE_ACCESS_REQUIRED'
                : 'INBOX_REQUEST_FAILED'),
      );
    return body as T;
  };
}
