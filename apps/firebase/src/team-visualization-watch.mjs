import { setTimeout as sleep } from 'node:timers/promises';
import { LingxiDataError } from './data-error.mjs';

const keepSubscribedMs = 8000;
const defaultCheckTimeoutMs = 4000;

export async function runDatasetWatchCheck(signal, check, timeoutMs = defaultCheckTimeoutMs) {
  const deadline = new AbortController();
  const budget = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  budget.throwIfAborted();
  const timeout = setTimeout(() => deadline.abort(new LingxiDataError(503, 'DATA_UNAVAILABLE')), timeoutMs);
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
export function createDatasetChangeWaiter({ waitMs = 2500, minWakeIntervalMs = 500,
  checkTimeoutMs = defaultCheckTimeoutMs } = {}) {
  const feeds = new Map();

  return async function waitForDatasetChanges(source, cursors, check, signal, schemaVersion) {
    signal?.throwIfAborted();
    let feed = feeds.get(source.path);
    if (!feed) {
      feed = { revision: 0, active: 0, listeners: new Set() };
      const current = feed;
      const publish = () => {
        current.revision += 1;
        for (const listener of current.listeners) listener();
      };
      current.stop = source.onSnapshot(publish, () => {
        if (feeds.get(source.path) === current) feeds.delete(source.path);
      });
      feeds.set(source.path, current);
    }
    clearTimeout(feed.close);
    feed.active += 1;

    const deadline = new AbortController();
    const timeout = setTimeout(() => deadline.abort(), waitMs);
    const budget = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
    const pause = () => new Promise(resolve => {
      if (budget.aborted) { resolve(); return; }
      const finish = () => {
        budget.removeEventListener('abort', finish);
        feed.listeners.delete(finish);
        resolve();
      };
      budget.addEventListener('abort', finish, { once: true });
      feed.listeners.add(finish);
    });
    const read = (current, version, initial) => runDatasetWatchCheck(signal,
      checkSignal => check(current, version, { signal: checkSignal, initial }), checkTimeoutMs);

    try {
      let observed = feed.revision;
      let response = await read(cursors, schemaVersion, true);
      const version = schemaVersion ?? response.schemaVersion;
      let nextWakeAt = 0;
      while (!response.changed && !response.hasMore && !budget.aborted) {
        if (observed === feed.revision) await pause();
        const delay = nextWakeAt - performance.now();
        if (delay > 0 && !budget.aborted) {
          // Coalesce bursts while ensuring the last marker gets a check.
          await sleep(Math.ceil(delay), undefined, { signal: budget }).catch(error => {
            if (!budget.aborted) throw error;
          });
        }
        signal?.throwIfAborted();
        observed = feed.revision;
        nextWakeAt = performance.now() + minWakeIntervalMs;
        response = await read(response.cursors, version, false);
      }
      return response;
    } finally {
      clearTimeout(timeout);
      feed.active -= 1;
      if (feed.active === 0) {
        feed.close = setTimeout(() => {
          if (feeds.get(source.path) === feed) feeds.delete(source.path);
          feed.stop();
        }, keepSubscribedMs);
        feed.close.unref?.();
      }
    }
  };
}
