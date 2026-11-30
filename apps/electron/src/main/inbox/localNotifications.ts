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
    `);
    this.db.prepare('INSERT OR IGNORE INTO cutover VALUES(1,?)').run(now);
    this.startAt = Number(this.db.prepare('SELECT start FROM cutover WHERE id=1').get()?.start);
  }

  record(scope: string, row: InboxNotice, now: number): boolean {
    if (row.lastActivityAt < Math.max(this.startAt, now - lifetime) || row.lastActivityAt > now + 60_000)
      return false;
    return Number(this.db.prepare('INSERT OR IGNORE INTO notices VALUES(?,?,?,?,?,?,?)')
      .run(scope, row.id, row.key, row.lastActivityAt, row.seenAt, row.result ?? null, JSON.stringify(row)).changes) > 0;
  }

  reconcile(scope: string, sources: ReadonlySet<string>, pending: ReadonlySet<string>, now: number): boolean {
    let changed = Number(this.db.prepare('DELETE FROM notices WHERE time<=?').run(now - lifetime).changes) > 0;
    const retire = this.db.prepare('DELETE FROM notices WHERE scope=? AND source=?');
    const resolve = this.db.prepare("UPDATE notices SET seen=COALESCE(seen,?), result='processed' WHERE scope=? AND id=?");
    for (const { source } of this.db.prepare('SELECT DISTINCT source FROM notices WHERE scope=?').all(scope)) {
      if (!sources.has(String(source))) changed = Number(retire.run(scope, source).changes) > 0 || changed;
    }
    for (const { id } of this.db.prepare("SELECT id FROM notices WHERE scope=? AND result='pending'").all(scope)) {
      if (!pending.has(String(id))) changed = Number(resolve.run(now, scope, id).changes) > 0 || changed;
    }
    const capped = this.db.prepare(`DELETE FROM notices WHERE scope=? AND id IN (
      SELECT id FROM notices WHERE scope=? ORDER BY time DESC,id LIMIT -1 OFFSET 1000
    )`).run(scope, scope);
    changed = Number(capped.changes) > 0 || changed;
    return changed;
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

  page(scope: string, after: InboxCursor | undefined, size: number, now: number): InboxNotice[] {
    return this.db.prepare(`SELECT payload,seen,result FROM notices WHERE scope=? AND time>?
      AND (time<? OR (time=? AND id>?)) ORDER BY time DESC,id LIMIT ?`)
      .all(scope, now - lifetime, after?.lastActivityAt ?? Number.MAX_SAFE_INTEGER,
        after?.lastActivityAt ?? Number.MAX_SAFE_INTEGER, after?.key ?? '', size).map(row => this.row(row));
  }

  count(scope: string, now: number): number {
    return Number(this.db.prepare('SELECT count(*) AS count FROM notices WHERE scope=? AND seen IS NULL AND time>?')
      .get(scope, now - lifetime)?.count ?? 0);
  }

  seen(scope: string, ids: readonly string[], now: number): boolean {
    const write = this.db.prepare('UPDATE notices SET seen=? WHERE scope=? AND id=? AND seen IS NULL');
    let changed = false;
    for (const id of ids) changed = Number(write.run(now, scope, id).changes) > 0 || changed;
    return changed;
  }

  close(): void { this.db.close(); }
}
