import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { InboxCursor, InboxNotice } from '../../../../../packages/inbox/contracts.js';

const lifetime = 30 * 24 * 60 * 60 * 1000;
export const localNotificationID = (scope: string, key: string, event: string) =>
  createHash('sha256').update(JSON.stringify(['local-notification', scope, key, event])).digest('hex');

export class LocalNotifications {
  private readonly db: DatabaseSync;
  readonly startAt: number;

  constructor(userData: string, now = Date.now()) {
    const dir = join(userData, 'inbox');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dir, 'notification-center.sqlite'));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cutover (id INTEGER PRIMARY KEY CHECK (id=1), start INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS notices (
        scope TEXT NOT NULL, id TEXT NOT NULL, source TEXT NOT NULL, time INTEGER NOT NULL,
        seen INTEGER, result TEXT, payload TEXT NOT NULL, PRIMARY KEY (scope,id)
      );
      CREATE INDEX IF NOT EXISTS notice_page ON notices(scope,time DESC,id);
      CREATE INDEX IF NOT EXISTS notice_source ON notices(scope,source);
      CREATE INDEX IF NOT EXISTS notice_expiry ON notices(time);
      CREATE INDEX IF NOT EXISTS notice_pending ON notices(scope,source,id) WHERE result='pending';
      CREATE INDEX IF NOT EXISTS notice_unseen ON notices(scope,time) WHERE seen IS NULL;
      CREATE TABLE IF NOT EXISTS retention (scope TEXT PRIMARY KEY, time INTEGER NOT NULL, id TEXT NOT NULL);
    `);
    this.db.prepare('INSERT OR IGNORE INTO cutover VALUES(1,?)').run(now);
    this.startAt = Number(this.db.prepare('SELECT start FROM cutover WHERE id=1').get()?.start);
  }

  record(scope: string, row: InboxNotice, now: number): boolean {
    if (row.lastActivityAt < Math.max(this.startAt, now - lifetime) || row.lastActivityAt > now + 60_000)
      return false;
    return Number(this.db.prepare(`INSERT OR IGNORE INTO notices
      SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM retention
        WHERE scope=? AND (time>? OR (time=? AND id<=?)))`)
      .run(scope, row.id, row.key, row.lastActivityAt, row.seenAt, row.result ?? null, JSON.stringify(row),
        scope, row.lastActivityAt, row.lastActivityAt, row.id).changes) > 0;
  }

  sources(scope: string): string[] {
    return this.db.prepare('SELECT DISTINCT source FROM notices WHERE scope=?').all(scope).map(row => String(row.source));
  }

  pendingSources(scope: string): string[] {
    return this.db.prepare("SELECT DISTINCT source FROM notices WHERE scope=? AND result='pending'")
      .all(scope).map(row => String(row.source));
  }

  removeSource(scope: string, source: string): string[] {
    return this.db.prepare('DELETE FROM notices WHERE scope=? AND source=? RETURNING id')
      .all(scope, source).map(row => String(row.id));
  }

  resolvePending(scope: string, source: string, current: string[], now: number): string[] {
    return this.db.prepare(`UPDATE notices SET seen=COALESCE(seen,?), result='processed'
      WHERE scope=? AND source=? AND result='pending'
      AND id NOT IN (SELECT value FROM json_each(?)) RETURNING id`)
      .all(now, scope, source, JSON.stringify(current)).map(row => String(row.id));
  }

  trim(scope: string): string[] {
    // Persist the newest excluded row in the same transaction as eviction. An unchanged
    // catalog revision may be replayed after a process restart.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const excluded = this.db.prepare('SELECT time,id FROM notices WHERE scope=? ORDER BY time DESC,id LIMIT 1 OFFSET 1000')
        .get(scope);
      let ids: string[] = [];
      if (excluded) {
        const at = Number(excluded.time), id = String(excluded.id);
        this.db.prepare('INSERT OR REPLACE INTO retention VALUES(?,?,?)').run(scope, at, id);
        ids = this.db.prepare('DELETE FROM notices WHERE scope=? AND (time<? OR (time=? AND id>=?)) RETURNING id')
          .all(scope, at, at, id).map(row => String(row.id));
      }
      this.db.exec('COMMIT');
      return ids;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  expire(scope: string, now: number): string[] {
    return this.db.prepare(`DELETE FROM notices WHERE rowid IN (
      SELECT rowid FROM notices WHERE time<=? ORDER BY time LIMIT 200
    ) RETURNING scope,id`).all(now - lifetime).filter(row => row.scope === scope).map(row => String(row.id));
  }

  nextExpiry(): number {
    const oldest = this.db.prepare('SELECT time FROM notices ORDER BY time LIMIT 1').get();
    return oldest ? Number(oldest.time) + lifetime : Infinity;
  }

  private row(value: { payload?: unknown; seen?: unknown; result?: unknown }): InboxNotice {
    return { ...JSON.parse(String(value.payload)), seenAt: value.seen === null ? null : Number(value.seen),
      ...(value.result ? { result: value.result } : {}) };
  }

  item(scope: string, id: string): InboxNotice | undefined {
    const row = this.db.prepare('SELECT payload,seen,result FROM notices WHERE scope=? AND id=? AND time>?')
      .get(scope, id, Date.now() - lifetime);
    return row ? this.row(row) : undefined;
  }

  items(scope: string, ids: readonly string[]): Map<string, InboxNotice> {
    const rows = this.db.prepare(`SELECT id,payload,seen,result FROM notices WHERE scope=?
      AND id IN (SELECT value FROM json_each(?)) AND time>?`).all(scope, JSON.stringify(ids), Date.now() - lifetime);
    return new Map(rows.map(row => [String(row.id), this.row(row)]));
  }

  page(scope: string, after: InboxCursor | undefined, size: number, now: number): InboxNotice[] {
    return this.db.prepare(`SELECT payload,seen,result FROM notices WHERE scope=? AND time>?
      AND (time<? OR (time=? AND id>?)) ORDER BY time DESC,id LIMIT ?`)
      .all(scope, now - lifetime, after?.lastActivityAt ?? Number.MAX_SAFE_INTEGER,
        after?.lastActivityAt ?? Number.MAX_SAFE_INTEGER, after?.key ?? '', size).map(row => this.row(row));
  }

  sessions(scope: string, now: number): Map<string, (InboxCursor & { generation: number }) | undefined> {
    const sessions = new Map<string, (InboxCursor & { generation: number }) | undefined>();
    const rows = this.db.prepare(`SELECT source,id,time,seen,json_extract(payload,'$.generation') AS generation FROM notices WHERE scope=? AND time>?
      ORDER BY time DESC,id`).all(scope, now - lifetime);
    for (const row of rows) {
      const key = String(row.source);
      if (sessions.get(key)) continue;
      sessions.set(key, row.seen === null ? { key: String(row.id), lastActivityAt: Number(row.time), generation: Number(row.generation) } : undefined);
    }
    return sessions;
  }

  seen(scope: string, items: readonly InboxNotice[], now: number): string[] {
    // The selected notice bounds the receipt, even if newer activity arrived while opening it.
    const write = this.db.prepare(`UPDATE notices SET seen=? WHERE scope=? AND source=? AND seen IS NULL
      AND json_extract(payload,'$.generation')=? AND time>? AND (time<? OR (time=? AND id>=?)) RETURNING id`);
    return items.flatMap(item => write.all(now, scope, item.key, item.generation, now - lifetime,
      item.lastActivityAt, item.lastActivityAt, item.id).map(row => String(row.id)));
  }

  close(): void { this.db.close(); }
}
