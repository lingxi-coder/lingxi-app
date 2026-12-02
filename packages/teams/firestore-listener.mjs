const transient = new Set([
  'aborted', 'cancelled', 'deadline-exceeded', 'internal', 'resource-exhausted', 'unavailable', 'unknown',
]);

export const retryableFirestoreError = code => transient.has(code);

/** Firestore removes a listener after its error callback. Cached snapshots do not end an outage. */
export function listenWithRetry(attach, next, fail) {
  let closed = false;
  let watching;
  let timer;
  let delay = 1000;
  let failed = false;
  function start() {
    if (closed) return;
    const lease = {};
    watching = lease;
    const ended = error => {
      if (watching !== lease || closed) return;
      watching = undefined;
      lease.stop?.();
      if (!failed || !retryableFirestoreError(error.code)) fail(error);
      failed = true;
      if (closed || !retryableFirestoreError(error.code)) return;
      timer = setTimeout(start, delay);
      delay = Math.min(delay * 2, 30000);
    };
    try {
      const stop = attach(value => {
        if (watching !== lease || closed) return;
        const confirmed = !value.metadata.fromCache && !value.metadata.hasPendingWrites;
        const recovered = confirmed && failed;
        if (confirmed) { delay = 1000; failed = false; }
        next(value, recovered);
      }, ended);
      if (watching === lease && !closed) lease.stop = stop;
      else stop();
    } catch (error) {
      ended({ code: typeof error?.code === 'string' ? error.code : 'unknown' });
    }
  }
  start();
  return () => {
    closed = true;
    clearTimeout(timer);
    watching?.stop?.();
    watching = undefined;
  };
}
