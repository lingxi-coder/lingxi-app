import type { LocalAppLog, LocalAppsApi } from '../../shared/localApps';

/** Incremental log batches retain the unchanged line objects. A new run or
 * snapshot can reuse sequence numbers, so cache by object identity only. */
export function localAppLogFormatter(locale: string, timeZone: string) {
  const time = new Intl.DateTimeFormat(locale, { timeZone, hour: 'numeric', minute: 'numeric', second: 'numeric' });
  const formatted = new WeakMap<LocalAppLog, string>();
  return (line: LocalAppLog) => {
    const previous = formatted.get(line);
    if (previous !== undefined) return previous;
    const text = `[${time.format(line.time)}] ${line.process}: ${line.text}`;
    formatted.set(line, text);
    return text;
  };
}

/** Coalesce overlapping requests into one trailing read of the latest state. */
export function coalescedRefresh(read: (revision: number) => Promise<void>, revision: () => number = () => 0) {
  let requested = 0;
  let active: Promise<void> | undefined;
  let pending = false;
  return () => {
    // Capture ownership at notification time. A trailing read queued by a
    // previous selection must never acquire the next selection's revision.
    requested = revision();
    pending = true;
    return active ??= Promise.resolve().then(async () => {
      try {
        do { pending = false; await read(requested); } while (pending);
      } finally { active = undefined; }
    });
  };
}

export function watchLocalAppLogs(api: Pick<LocalAppsApi, 'logs' | 'onLogChanged'>, id: string,
  display: (lines: LocalAppLog[]) => void, report: (error: unknown) => void) {
  let lines: LocalAppLog[] = [];
  let closed = false;
  let latestRun: string | undefined;
  const refresh = coalescedRefresh(async () => {
    if (closed) return;
    const last = lines.at(-1);
    const after = last && last.runId === latestRun ? last.sequence : undefined;
    try {
      const next = await api.logs(id, after);
      if (closed) return;
      // If the cursor has fallen out of the ring the host returns the whole
      // bounded snapshot. Never append it to stale output from before the gap.
      if (after === undefined || (next.length && next[0]!.sequence !== after + 1)) lines = next;
      else if (next.length) lines = [...lines, ...next].slice(-500);
      else return;
      display(lines);
    } catch (error) { if (!closed) report(error); }
  });
  const off = api.onLogChanged?.(event => {
    if (event.appId !== id || closed) return;
    const last = lines.at(-1);
    if (last && last.runId === event.runId && last.sequence >= event.sequence) return;
    latestRun = event.runId;
    void refresh();
  });
  void refresh();
  return () => { closed = true; off?.(); };
}
