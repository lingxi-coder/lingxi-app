import {
  HostPresence, hostsPath, ONLINE_WINDOW_MS, parseHostRecord, RtdbMirror, systemClock,
  type Clock, type Rtdb
} from '@lingxi/bridge-client/remote';
import { displayText } from '../../../../web/src/remote/text.js';
import type { Target } from '../../shared/botDesktop.js';

export interface Directory {
  close(): void;
  available(id: string): boolean;
}

// One SSE stream per account, shared by all currently mounted settings panes.
// HostPresence uses local receipt time after the initial heartbeat. Expiry is
// one-shot, including when a sleeping host never writes an offline event.
export function watchDirectory(db: Pick<Rtdb, 'listen'>, uid: string, hostId: () => string | undefined,
  update: (rows: Target[] | undefined) => void, clock: Clock = systemClock): Directory {
  const mirror = new RtdbMirror();
  const presence = new HostPresence(clock);
  const rows = new Map<string, Target>();
  const deadlines = new Map<string, { seen: number; at: number }>();
  let timer: unknown;
  let nextExpiry = Infinity;
  let closed = false;
  let initial = true;

  function publish(changed: boolean) {
    if (closed) return;
    clock.clearTimeout(timer);
    let next = Infinity;
    for (const [id, row] of rows) {
      if (row.status === 'unsupported') continue;
      const status = presence.isOnline(id) ? 'ready' : 'offline';
      if (row.status !== status) { rows.set(id, { ...row, status }); changed = true; }
      if (status === 'ready') next = Math.min(next, deadlines.get(id)!.at);
    }
    nextExpiry = next;
    if (Number.isFinite(next)) timer = clock.setTimeout(() => publish(false), Math.max(1, next - clock.now()));
    if (changed || initial) update([...rows.values()]);
    initial = false;
  }

  // Allow an explicit retry after a slow initial snapshot, without competing
  // with ordinary SSE reconnects or blocking local task updates.
  let startup: unknown;
  const stream = db.listen(hostsPath(uid), event => {
    if (closed) return;
    clock.clearTimeout(startup);
    const changes = mirror.apply(event);
    const own = hostId();
    let changed = false;
    let earlierExpiry = false;
    // A reconnect's root put includes removals. Apply only touched children.
    for (const change of changes.at(1)) {
      const id = change.path[0]!;
      const parsed = parseHostRecord(change.value);
      if (change.kind === 'removed' || id === own || !/^[A-Za-z0-9_-]{22}$/.test(id) || !parsed.ok) {
        changed = rows.delete(id) || changed;
        deadlines.delete(id);
        presence.forget(id);
        continue;
      }
      const host = parsed.value;
      const prev = deadlines.get(id);
      if (prev?.seen !== host.last_seen) deadlines.set(id, {
        seen: host.last_seen, at: (prev ? clock.now() : host.last_seen) + ONLINE_WINDOW_MS,
      });
      presence.observe(id, host);
      const before = rows.get(id);
      const name = displayText(host.name, 64) || id;
      const status = host.platform !== 'darwin' ? 'unsupported' : presence.isOnline(id) ? 'ready' : 'offline';
      if (status === 'ready' && deadlines.get(id)!.at < nextExpiry) earlierExpiry = true;
      if (!before || before.name !== name || before.status !== status) {
        rows.set(id, { id, name, status, allowed: false });
        changed = true;
      }
    }
    // A pure heartbeat usually postpones expiry. Let the already armed
    // deadline check the new timestamp instead of rescanning every host.
    if (initial || changed || earlierExpiry) publish(changed);
  }, () => {
    if (closed) return;
    clock.clearTimeout(timer);
    clock.clearTimeout(startup);
    rows.clear();
    initial = false;
    update(undefined);
  });
  if (initial) startup = clock.setTimeout(() => { if (!closed && initial) update(undefined); }, 12000);
  return {
    available: id => !closed && rows.get(id)?.status === 'ready' && presence.isOnline(id),
    close() { closed = true; clock.clearTimeout(startup); clock.clearTimeout(timer); stream.close(); },
  };
}
