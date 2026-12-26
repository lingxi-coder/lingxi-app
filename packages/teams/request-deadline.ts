/** Include token acquisition and body parsing in the same deadline. Some
 * authentication APIs do not accept AbortSignal, so also bound the wait. */
export async function requestDeadline<T>(run: (signal: AbortSignal) => Promise<T>, outer?: AbortSignal,
  milliseconds = 20_000): Promise<T> {
  outer?.throwIfAborted();
  const deadline = new AbortController();
  const signal = outer ? AbortSignal.any([deadline.signal, outer]) : deadline.signal;
  const timer = setTimeout(() => deadline.abort(new DOMException('Request timed out', 'TimeoutError')), milliseconds);
  let abort!: () => void;
  try {
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    });
    return await Promise.race([cancelled, run(signal)]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}
