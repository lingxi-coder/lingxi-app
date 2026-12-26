// Schedule from completion. A snapshot can spend longer than a polling period
// waiting for the credential broker. A periodic tick must never supersede it.
export function providerAccountPoll<T>(
  read: () => Promise<T>,
  publish: (value: T, reloadIdentity: boolean) => void,
  failed: () => void,
  loading?: (active: boolean) => void,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let reading = false;
  let paused = false;
  let disposed = false;
  let queued = false;
  let identity = false;

  function schedule() {
    clearTimeout(timer);
    if (!disposed && !paused && !reading) timer = setTimeout(() => refresh(), 15_000);
  }

  function refresh(reloadIdentity = false) {
    if (disposed) return;
    clearTimeout(timer);
    identity ||= reloadIdentity;
    if (reading || paused) { queued = true; return; }
    const version = generation;
    const reload = identity;
    reading = true;
    queued = identity = false;
    loading?.(true);
    void (async () => {
      try {
        const snapshot = await read();
        if (version === generation) publish(snapshot, reload);
      } catch {
        if (version === generation) failed();
      } finally {
        reading = false;
        if (!disposed && !paused) {
          if (queued) refresh();
          else { loading?.(false); schedule(); }
        }
      }
    })();
  }

  return {
    refresh,
    pause() {
      ++generation;
      paused = true;
      clearTimeout(timer);
      loading?.(false);
    },
    resume(immediate = false) {
      paused = false;
      if (immediate || queued) refresh();
      else schedule();
    },
    dispose() {
      disposed = true;
      ++generation;
      clearTimeout(timer);
    },
  };
}
