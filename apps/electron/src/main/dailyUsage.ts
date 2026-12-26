import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import type { AccountUsageRowDto } from '@lingxi/bridge-client';
import { DAY_MS, utcDay, type ProviderDay, type UsageAccountKey } from '../../../../packages/usage/model.js';

type Counts = { input: number; output: number; cacheRead: number; cacheWrite: number };
type Ledger = {
  days: Record<string, Record<string, Counts>>;
  sessions: Record<string, { day: string; totals: Record<string, Counts> }>;
};
const fields = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;
const zero = (): Counts => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const hash = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const keyId = (key: UsageAccountKey) => hash(key.scope, key.id, key.generation);

// Cost events are cumulative per session. Commit the watermark and its UTC delta
// together, so repeated turn completions and restored sessions cannot double count.
export class DailyUsage {
  private queue = Promise.resolve();
  // One writer per profile. Readers share the initial read and see only committed snapshots.
  private ledger?: Promise<Ledger>;
  // An open runtime can emit another cumulative snapshot even after 30 idle days.
  private readonly liveSessions = new Map<string, number>();
  constructor(
    private readonly path: string,
    private readonly onChange?: () => void,
  ) {}

  flush(): Promise<void> {
    return this.queue;
  }

  /** A replacement runtime may open the same session before the old one drains. */
  retain(scope: string, session: string): () => void {
    const slot = hash(scope, session);
    this.liveSessions.set(slot, (this.liveSessions.get(slot) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      // Keep the watermark until every previously submitted snapshot settles.
      this.queue = this.queue.then(() => {
        const count = this.liveSessions.get(slot)!;
        if (count === 1) this.liveSessions.delete(slot);
        else this.liveSessions.set(slot, count - 1);
      });
    };
  }

  private load(): Promise<Ledger> {
    return this.ledger ??= this.readLedger().catch(error => {
      this.ledger = undefined;
      throw error;
    });
  }

  private async readLedger(): Promise<Ledger> {
    try {
      return JSON.parse(await readFile(this.path, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return { days: {}, sessions: {} };
    }
  }

  record(
    scope: string,
    session: string,
    rows: readonly AccountUsageRowDto[],
    baseline: boolean | 'seed',
    now = Date.now(),
  ) {
    const totals = new Map<string, Counts>();
    for (const row of rows) {
      const a = row.attribution;
      if (a?.auth_kind !== 'api_key') continue;
      const id = keyId({ scope, id: a.account_id, generation: a.identity_generation });
      const counts = totals.get(id) ?? zero();
      // The runtime cost ledger separates cached input and reasoning output.
      counts.input += row.input_tokens + row.cache_read_input_tokens + row.cache_creation_input_tokens;
      counts.output += row.output_tokens + row.reasoning_tokens;
      counts.cacheRead += row.cache_read_input_tokens;
      counts.cacheWrite += row.cache_creation_input_tokens;
      totals.set(id, counts);
    }
    if (!totals.size) return Promise.resolve();
    const slot = hash(scope, session);
    const task = this.queue.then(async () => {
      const ledger = await this.load();
      const day = utcDay(now);
      const previous = ledger.sessions[slot];
      let updated: Record<string, Counts> | undefined;
      let bucket: Record<string, Counts> | undefined;
      for (const [id, counts] of totals) {
        const last = previous?.totals[id] ?? zero();
        if (fields.some((f) => !Number.isSafeInteger(counts[f]) || counts[f] < last[f])) continue;
        if (fields.every((f) => counts[f] === last[f])) continue;
        (updated ??= { ...previous?.totals })[id] = counts;
        // A resumed session may predate recording. Without a saved watermark
        // its first cumulative snapshot cannot be assigned to a single day.
        // A new key in a known session, however, starts at zero.
        if (baseline === 'seed' || (baseline && !previous)) continue;
        bucket ??= { ...ledger.days[day] };
        const sum = { ...(bucket[id] ?? zero()) };
        for (const field of fields) sum[field] += counts[field] - last[field];
        bucket[id] = sum;
      }
      if (!updated) return;
      const next: Ledger = {
        days: { ...ledger.days },
        sessions: { ...ledger.sessions, [slot]: { day, totals: updated } },
      };
      if (bucket) next.days[day] = bucket;
      const first = utcDay(now - 29 * DAY_MS);
      for (const date of Object.keys(next.days)) if (date < first) delete next.days[date];
      for (const [id, state] of Object.entries(next.sessions))
        if (state.day < first && !this.liveSessions.has(id)) delete next.sessions[id];
      const temp = this.path + '.' + randomUUID();
      try {
        await writeFile(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
        await rename(temp, this.path);
        this.ledger = Promise.resolve(next);
        if (bucket) this.onChange?.();
      } finally {
        await rm(temp, { force: true });
      }
    });
    this.queue = task.catch(() => undefined);
    return task;
  }

  async read(key: UsageAccountKey): Promise<ProviderDay[]> {
    await this.queue;
    const ledger = await this.load();
    const id = keyId(key);
    return Object.entries(ledger.days).flatMap(([day, entries]) =>
      entries[id] ? [{ day, provider: id, ...entries[id] }] : [],
    );
  }
}
