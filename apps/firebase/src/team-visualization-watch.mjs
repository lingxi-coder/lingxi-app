import { setTimeout as sleep } from 'node:timers/promises';
import { LingxiDataError } from './data-error.mjs';

const defaultCheckTimeoutMs = 4000;
const firstMarkerGraceMs = 40;
// A first check may scan every shard after a long idle period. With the wait and one later check it
// stays inside the clients' 45 s timeout for waiting requests: 10 + 20 + 4 s.
export const initialWatchCheckMs = 10_000;

const deadlineExpired = error => error instanceof LingxiDataError && error.watchDeadline === true;

export async function runDatasetWatchCheck(signal, check, timeoutMs = defaultCheckTimeoutMs) {
  const deadline = new AbortController();
  const budget = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  budget.throwIfAborted();
  const timeout = setTimeout(() => deadline.abort(
    Object.assign(new LingxiDataError(503, 'DATA_UNAVAILABLE'), { watchDeadline: true })), timeoutMs);
  let abort;
  try {
    const cancelled = new Promise((_, reject) => {
      abort = () => reject(budget.reason);
      budget.addEventListener('abort', abort, { once: true });
    });
    const result = await Promise.race([cancelled, Promise.resolve().then(() => {
      budget.throwIfAborted();
      return check(budget);
    })]);
    budget.throwIfAborted();
    return result;
  } finally {
    clearTimeout(timeout);
    budget.removeEventListener('abort', abort);
  }
}

// Keep one private marker listener per Dataset while widgets reissue their
// long polls. Every viewer still uses its own Core cursors and authorization.
// A marker wakes the wait at once, so its length sets only how often an idle watch costs a check.
export function createDatasetChangeWaiter({ keepSubscribedMs = 8000, waitMs = 20_000, minWakeIntervalMs = 500,
  initialCheckTimeoutMs = initialWatchCheckMs, checkTimeoutMs = defaultCheckTimeoutMs } = {}) {
  const feeds = new Map();

  return async function waitForDatasetChanges(source, cursors, check, signal, schemaVersion) {
    signal?.throwIfAborted();
    let feed = feeds.get(source.path);
    // All callers reconnecting to a failed feed share one retry deadline.
    if (feed?.failed.signal.aborted) {
      const remaining = feed.retryAt - performance.now();
      if (remaining > 0) await sleep(Math.ceil(remaining), undefined, { signal });
      signal?.throwIfAborted();
      if (feeds.get(source.path) === feed) feeds.delete(source.path);
      feed = feeds.get(source.path);
    }
    if (!feed) {
      feed = { revision: 0, active: 0, listeners: new Set(), failed: new AbortController() };
      const current = feed;
      const publish = () => {
        // The first snapshot counts too: a marker written during the first read may be only in it.
        current.revision += 1;
        for (const listener of current.listeners) listener();
      };
      current.stop = source.onSnapshot(publish, () => {
        current.retryAt = performance.now() + 250 + Math.random() * 250;
        current.failed.abort();
      });
      feeds.set(source.path, current);
    }
    clearTimeout(feed.close);
    feed.active += 1;

    const deadline = new AbortController();
    const timeout = setTimeout(() => deadline.abort(), waitMs);
    const budget = AbortSignal.any([deadline.signal, feed.failed.signal, ...(signal ? [signal] : [])]);
    const pause = maxMs => new Promise(resolve => {
      if (budget.aborted) { resolve(); return; }
      const timer = maxMs && setTimeout(() => finish(), maxMs);
      const finish = () => {
        clearTimeout(timer);
        budget.removeEventListener('abort', finish);
        feed.listeners.delete(finish);
        resolve();
      };
      budget.addEventListener('abort', finish, { once: true });
      feed.listeners.add(finish);
    });
    const read = (current, version, initial) => runDatasetWatchCheck(signal,
      checkSignal => check(current, version, { signal: checkSignal, initial }),
      initial ? initialCheckTimeoutMs : checkTimeoutMs);

    try {
      // Only a marker received before the authorized read is covered by it.
      // If the listener starts slowly, keep the normal revision recheck.
      if (!feed.revision) await pause(firstMarkerGraceMs);
      signal?.throwIfAborted();
      let observed = feed.revision;
      let response = await read(cursors, schemaVersion, true);
      const version = schemaVersion ?? response.schemaVersion;
      let nextWakeAt = 0;
      while (!response.changed && !response.hasMore && !budget.aborted) {
        if (observed === feed.revision) await pause();
        signal?.throwIfAborted();
        // The wait ran out with no marker: return the cursors as they are. The next request checks again.
        if (feed.failed.signal.aborted || observed === feed.revision) break;
        const delay = nextWakeAt - performance.now();
        if (delay > 0 && !budget.aborted) {
          // Coalesce bursts while ensuring the last marker gets a check.
          await sleep(Math.ceil(delay), undefined, { signal: budget }).catch(error => {
            if (!budget.aborted) throw error;
          });
        }
        signal?.throwIfAborted();
        if (feed.failed.signal.aborted) break;
        observed = feed.revision;
        nextWakeAt = performance.now() + minWakeIntervalMs;
        try {
          response = await read(response.cursors, version, false);
        } catch (error) {
          // The last response's cursors are still valid: hand them back, and the next request's
          // initial check redoes this one with the longer budget.
          if (deadlineExpired(error) && !signal?.aborted) return response;
          throw error;
        }
      }
      return response;
    } finally {
      clearTimeout(timeout);
      feed.active -= 1;
      if (feed.active === 0) {
        const close = () => {
          if (feeds.get(source.path) === feed) feeds.delete(source.path);
          feed.stop();
        };
        if (keepSubscribedMs === 0) close();
        else {
          feed.close = setTimeout(close, keepSubscribedMs);
          feed.close.unref?.();
        }
      }
    }
  };
}
