import { createHash, randomUUID } from 'node:crypto';
import { constants, mkdirSync } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  INBOX_PAGE_SIZE,
  inboxKey,
  type InboxItem,
  type InboxPreferences,
  type InboxMutation,
  type InboxRef,
} from '../../../../../packages/inbox/contracts.js';
import type { SessionRef } from '../../shared/settings.js';
import type { SessionCatalogRow } from '../../shared/sessionWorkspace.js';

export interface DesktopInboxSession {
  row: SessionCatalogRow & { activity_json?: string | null };
  ref: SessionRef;
  state?: 'idle' | 'running' | 'waiting_for_input' | 'waiting_for_approval';
  remoteHostId?: string;
  archived?: boolean;
  cloudTitle?: string;
  sourceLabel?: string;
}

export type AssistantPendingAction = { id: string; kind: 'approval' | 'input' };

async function readActivityFile(path: string, maxBytes: number): Promise<string | undefined> {
  if (!(await lstat(path)).isFile()) return;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buffer = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead <= maxBytes) return buffer.toString('utf8', 0, bytesRead);
  } finally { await file.close(); }
}

const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

async function readPendingAssistantActions(session: string, revision: number, count: number) {
  try {
    if (!(await lstat(session)).isDirectory()) return;
    const text = await readActivityFile(join(session, 'actions.json'), 16_384);
    if (!text) return;
    const snapshot = JSON.parse(text);
    if (snapshot?.revision !== revision || !Array.isArray(snapshot.leases) || snapshot.leases.length !== count) return;
    const actions = new Map<string, AssistantPendingAction>();
    for (const lease of snapshot.leases) {
      const key = typeof lease?.key === 'string' ? lease.key.toLowerCase() : '';
      if (!uuidPattern.test(key) || (lease.kind !== 'approval' && lease.kind !== 'input')) return;
      const id = createHash('sha256').update(key).digest('hex');
      actions.set(id, { id, kind: lease.kind });
    }
    if (actions.size === count) return [...actions.values()];
  } catch { /* A missing or mismatched sidecar cannot settle an action. */ }
}

export const ordinal = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
export const safeId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(id);
function label(s: string | undefined, max: number): string | undefined {
  if (!s || /[\u0000-\u001f\u007f/\\]/u.test(s)) return undefined;
  return s.trim().slice(0, max) || undefined;
}
export function localEntry(input: DesktopInboxSession) {
  if (!input.row.activity_json || !safeId(input.ref.sessionId) || input.row.uuid !== input.ref.sessionId) return;
  let activity;
  try {
    activity = JSON.parse(input.row.activity_json);
  } catch {
    return;
  }
  if (
    !activity ||
    !safeId(activity.sourceId) ||
    ![
      activity.cursor,
      activity.baselineCursor,
      activity.lastMeaningfulAt ?? 0,
      activity.sourceRevision,
      activity.pendingActionCount,
    ].every(ordinal) ||
    activity.cursor < activity.baselineCursor ||
    ![null, 'reply', 'taskResult', 'failure'].includes(activity.previewKind ?? null)
  )
    return;
  const pendingActionCount = activity.pendingActionCount as number;
  const ref = {
    kind: 'assistant' as const,
    sourceId: activity.sourceId as string,
    conversationId: input.ref.sessionId,
    generation: 1,
  };
  const state =
    input.state && input.state !== 'idle'
      ? input.state
      : pendingActionCount
        ? activity.pendingActionKind === 'approval'
          ? 'waiting_for_approval'
          : 'waiting_for_input'
        : activity.failed
          ? 'failed'
          : activity.cursor > activity.baselineCursor
            ? 'completed'
            : 'idle';
  const eventMetadata = {
    ...(ordinal(activity.failureAt) ? { failureAt: activity.failureAt } : {}),
    ...(ordinal(activity.failureRevision) ? { failureRevision: activity.failureRevision } : {}),
    ...(ordinal(activity.pendingActionAt) ? { pendingActionAt: activity.pendingActionAt } : {}),
    ...(ordinal(activity.pendingActionRevision) ? { pendingActionRevision: activity.pendingActionRevision } : {}),
  };
  const item: InboxItem = {
    schemaVersion: 1,
    key: inboxKey(ref),
    ref,
    category: 'assistant',
    title: input.row.resume_title || input.row.title || 'Assistant',
    preview:
      activity.previewKind === 'reply'
        ? 'Reply'
        : activity.previewKind === 'taskResult'
          ? 'Task completed'
          : activity.previewKind === 'failure'
            ? 'Task failed'
            : '',
    sourceCursor: activity.cursor,
    sourceRevision: activity.sourceRevision,
    lastActivityAt: Math.max(
      activity.lastMeaningfulAt ?? 0,
      activity.failed && ordinal(activity.failureAt) ? activity.failureAt : 0,
      pendingActionCount && ordinal(activity.pendingActionAt) ? activity.pendingActionAt : 0,
    ),
    readThrough: activity.baselineCursor,
    unreadCount: Math.min(100, activity.cursor - activity.baselineCursor),
    mentionCount: 0,
    ...eventMetadata,
    pendingActionCount,
    state,
    ...(activity.failed ? { attentionKind: 'failure' } : {}),
    archived: false,
    manualUnread: false,
    manualUnreadRevision: 0,
    stateRevision: 0,
    preferencesRevision: 0,
    notificationMode: 'mentions',
    pinOrder: null,
    offline: false,
  };
  const summary = {
    sourceId: ref.sourceId,
    conversationId: ref.conversationId,
    baseline: item.readThrough,
    sourceCursor: item.sourceCursor,
    sourceRevision: item.sourceRevision,
    lastActivityAt: activity.lastMeaningfulAt ?? 0,
    state,
    pendingActionCount,
    pendingActions: pendingActionCount === 0 ? [] as AssistantPendingAction[] : undefined,
    ...eventMetadata,
    previewKind: activity.previewKind ?? null,
    title: label(input.cloudTitle, 120),
    sourceLabel: label(input.sourceLabel, 80),
    remoteHostId: /^[A-Za-z0-9_-]{22}$/u.test(input.remoteHostId ?? '') ? input.remoteHostId : undefined,
  };
  return { item, summary, ref: input.ref, legacyArchived: input.archived };
}
export type LocalEntry = NonNullable<ReturnType<typeof localEntry>>;

export async function loadPendingAssistantActions(configHome: string, entries: Iterable<LocalEntry>) {
  const pending = [];
  for (const entry of entries) {
    const { pendingActionCount: count, pendingActionRevision: revision, conversationId } = entry.summary;
    const uuid = conversationId.toLowerCase();
    if (count > 0 && count <= 100 && revision !== undefined && uuidPattern.test(uuid))
      pending.push({ entry, uuid, count, revision });
  }
  if (!pending.length) return;
  const root = join(configHome, 'inbox-activity');
  const owner = async () => {
    try {
      const directory = await lstat(root);
      if (!directory.isDirectory()) return;
      const source = (await readActivityFile(join(root, 'source-id'), 64))?.trim();
      if (source) return { source, dev: directory.dev, ino: directory.ino };
    } catch { /* Unavailable sidecars leave the pending state unknown. */ }
  };
  const before = await owner();
  if (!before) return;
  const work = pending.values();
  const loaded = new Map<LocalEntry, AssistantPendingAction[]>();
  await Promise.all(Array.from({ length: Math.min(pending.length, 4) }, async () => {
    for (const { entry, uuid, count, revision } of work) {
      if (entry.item.ref.sourceId !== before.source) continue;
      const actions = await readPendingAssistantActions(join(root, uuid), revision, count);
      if (actions) loaded.set(entry, actions);
    }
  }));
  // A catalog refresh must never attach actions from a replaced activity root.
  const after = await owner();
  if (after?.source !== before.source || after.dev !== before.dev || after.ino !== before.ino) return;
  for (const [entry, actions] of loaded) entry.summary.pendingActions = actions;
}

type Personal = Pick<
  InboxItem,
  | 'readThrough'
  | 'manualUnread'
  | 'manualUnreadRevision'
  | 'stateRevision'
  | 'preferencesRevision'
  | 'notificationModeBeforeMute'
  | keyof InboxPreferences
>;
type SavedPersonal = Personal & { mirrorGeneration?: number };
const SAVE_PERSONAL =
  'INSERT INTO personal VALUES(?,?,?) ON CONFLICT(uid,key) DO UPDATE SET state=excluded.state WHERE personal.state<>excluded.state';
type ScopedMutation = Exclude<InboxMutation, { action: 'markAllRead' }>;
export function validateTarget(p: ScopedMutation): void {
  if (
    !p ||
    typeof p.key !== 'string' ||
    !/^(assistant|team|service):[A-Za-z0-9_-]{1,128}:[A-Za-z0-9_-]{1,128}$/u.test(p.key) ||
    !ordinal(p.generation) ||
    p.generation < 1
  )
    throw new Error('INVALID_INPUT');
  if (p.action === 'markUnread' && !safeId(p.operationId)) throw new Error('INVALID_INPUT');
  if (p.action === 'markRead' && (!ordinal(p.through) || !ordinal(p.manualUnreadRevision)))
    throw new Error('INVALID_INPUT');
  if (
    p.action === 'preferences' &&
    (!p.patch ||
      typeof p.patch !== 'object' ||
      Object.keys(p.patch).some((key) => !['pinOrder', 'archived', 'notificationMode'].includes(key)) ||
      ('pinOrder' in p.patch && p.patch.pinOrder !== null && !ordinal(p.patch.pinOrder)) ||
      ('archived' in p.patch && typeof p.patch.archived !== 'boolean') ||
      ('notificationMode' in p.patch && !['all', 'none', 'mentions'].includes(String(p.patch.notificationMode))))
  )
    throw new Error('INVALID_INPUT');
}
export class LocalInboxStore {
  private readonly db: DatabaseSync;
  constructor(userData: string) {
    const dir = join(userData, 'inbox');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dir, 'state.sqlite'));
    this.db.exec(`CREATE TABLE IF NOT EXISTS device (singleton INTEGER PRIMARY KEY,id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS consent (uid TEXT PRIMARY KEY, revision INTEGER);
      CREATE TABLE IF NOT EXISTS confirmation (uid TEXT,source TEXT,revision INTEGER,PRIMARY KEY(uid,source));
      CREATE TABLE IF NOT EXISTS account (uid TEXT PRIMARY KEY, enabled INTEGER);
      CREATE TABLE IF NOT EXISTS binding (uid TEXT,source TEXT,generation INTEGER,enabled INTEGER,PRIMARY KEY(uid,source));
      CREATE TABLE IF NOT EXISTS chat_consent (uid TEXT,key TEXT,enabled INTEGER,revision INTEGER,PRIMARY KEY(uid,key));
      CREATE TABLE IF NOT EXISTS chat_attempt (uid TEXT,key TEXT,generation INTEGER,PRIMARY KEY(uid,key));
      CREATE TABLE IF NOT EXISTS chat_confirm (uid TEXT,key TEXT,generation INTEGER,revision INTEGER,PRIMARY KEY(uid,key));
      CREATE TABLE IF NOT EXISTS read_batch (uid TEXT,id TEXT,signature TEXT,created INTEGER,total INTEGER,processed INTEGER,changed INTEGER,PRIMARY KEY(uid,id));
      CREATE TABLE IF NOT EXISTS promoted_read(uid TEXT,key TEXT,cursor INTEGER,PRIMARY KEY(uid,key));
      CREATE TABLE IF NOT EXISTS failure_read(uid TEXT,key TEXT,revision INTEGER,PRIMARY KEY(uid,key));
      CREATE TABLE IF NOT EXISTS batch_failure(uid TEXT,id TEXT,key TEXT,revision INTEGER,PRIMARY KEY(uid,id,key));
      CREATE TABLE IF NOT EXISTS read_entry (uid TEXT,id TEXT,key TEXT,cursor INTEGER,manual INTEGER,PRIMARY KEY(uid,id,key));
      CREATE TABLE IF NOT EXISTS publication (uid TEXT,key TEXT,generation INTEGER,revision INTEGER,signature TEXT,PRIMARY KEY(uid,key));
      CREATE TABLE IF NOT EXISTS personal (uid TEXT,key TEXT,state TEXT,PRIMARY KEY(uid,key));
      CREATE INDEX IF NOT EXISTS personal_assistant_session
        ON personal(uid, substr(key, 11 + instr(substr(key, 11), ':'))) WHERE key GLOB 'assistant:*';
      CREATE TABLE IF NOT EXISTS archive_request (uid TEXT,key TEXT,expected INTEGER,PRIMARY KEY(uid,key));
      CREATE TABLE IF NOT EXISTS legacy_archive (uid TEXT,key TEXT,value INTEGER,pending INTEGER,PRIMARY KEY(uid,key));
      CREATE TABLE IF NOT EXISTS manual (uid TEXT,key TEXT,id TEXT,time INTEGER,PRIMARY KEY(uid,key,id))`);
  }
  deviceId() {
    this.db.prepare('INSERT OR IGNORE INTO device VALUES(1,?)').run(randomUUID());
    return String(this.db.prepare('SELECT id FROM device WHERE singleton=1').get()!.id);
  }
  enabled(uid: string) {
    return this.db.prepare('SELECT enabled FROM account WHERE uid=?').get(uid)?.enabled === 1;
  }
  setEnabled(uid: string, enabled: boolean) {
    this.db.exec('BEGIN');
    try {
      this.db.prepare('INSERT OR REPLACE INTO account VALUES(?,?)').run(uid, Number(enabled));
      this.db.prepare('INSERT INTO consent VALUES(?,1) ON CONFLICT(uid) DO UPDATE SET revision=revision+1').run(uid);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  consentRevision(uid: string) {
    return Number(this.db.prepare('SELECT revision FROM consent WHERE uid=?').get(uid)?.revision ?? 1);
  }
  confirmedRevision(uid: string, source: string) {
    return Number(
      this.db.prepare('SELECT revision FROM confirmation WHERE uid=? AND source=?').get(uid, source)?.revision ?? 0,
    );
  }
  confirm(uid: string, source: string, revision: number) {
    this.db.prepare('INSERT OR REPLACE INTO confirmation VALUES(?,?,?)').run(uid, source, revision);
  }
  sources(uid: string) {
    return this.db.prepare('SELECT source,generation,enabled FROM binding WHERE uid=?').all(uid) as unknown as {
      source: string;
      generation: number;
      enabled: number;
    }[];
  }
  bind(uid: string, source: string, generation: number, enabled: boolean) {
    this.db.prepare('INSERT OR REPLACE INTO binding VALUES(?,?,?,?)').run(uid, source, generation, Number(enabled));
  }
  observeArchives(uid: string, entries: Iterable<LocalEntry>) {
    const seen = new Map(
      this.db
        .prepare('SELECT key,value FROM legacy_archive WHERE uid=?')
        .all(uid)
        .map((r) => [String(r.key), Boolean(r.value)]),
    );
    const write = this.db.prepare('INSERT OR REPLACE INTO legacy_archive VALUES(?,?,?,1)');
    this.db.exec('BEGIN');
    try {
      for (const entry of entries) {
        const value = entry.legacyArchived;
        if (typeof value !== 'boolean' || value === (seen.get(entry.item.key) ?? false)) continue;
        write.run(uid, entry.item.key, Number(value));
        const row = this.row(uid, entry),
          expected = row.preferencesRevision ?? 0;
        this.db.prepare('INSERT OR REPLACE INTO archive_request VALUES(?,?,?)').run(uid, entry.item.key, expected);
        if (row.archived !== value)
          this.remember(uid, {
            ...row,
            archived: value,
            stateRevision: row.stateRevision + 1,
            preferencesRevision: expected + 1,
          }, this.personal(uid, entry.item.key)?.mirrorGeneration);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  archiveExpected(uid: string, key: string) {
    return Number(
      this.db.prepare('SELECT expected FROM archive_request WHERE uid=? AND key=?').get(uid, key)?.expected ?? 0,
    );
  }
  pendingArchives(uid: string) {
    return new Map(
      this.db
        .prepare('SELECT key,value FROM legacy_archive WHERE uid=? AND pending=1')
        .all(uid)
        .map((row) => [String(row.key), Boolean(row.value)]),
    );
  }
  archiveSynced(uid: string, key: string, value: boolean) {
    this.db
      .prepare('UPDATE legacy_archive SET pending=0 WHERE uid=? AND key=? AND value=?')
      .run(uid, key, Number(value));
  }
  personalRows(uid: string) {
    return new Map(
      this.db
        .prepare('SELECT key,state FROM personal WHERE uid=?')
        .all(uid)
        .map((row) => [String(row.key), JSON.parse(String(row.state)) as SavedPersonal]),
    );
  }
  chatConsent(uid: string, key: string): { enabled: boolean; revision: number } {
    const row = this.db.prepare('SELECT enabled,revision FROM chat_consent WHERE uid=? AND key=?').get(uid, key);
    return { enabled: row ? Boolean(row.enabled) : true, revision: Number(row?.revision ?? 1) };
  }
  setChatConsent(uid: string, key: string, enabled: boolean) {
    this.db
      .prepare(
        'INSERT INTO chat_consent VALUES(?,?,?,2) ON CONFLICT(uid,key) DO UPDATE SET enabled=excluded.enabled,revision=chat_consent.revision+1 WHERE enabled<>excluded.enabled',
      )
      .run(uid, key, Number(enabled));
  }
  privateChatKeys(uid: string) {
    return new Set(
      this.db
        .prepare(
          `SELECT c.key FROM chat_consent c
      LEFT JOIN chat_confirm a ON a.uid=c.uid AND a.key=c.key
      WHERE c.uid=? AND (c.enabled=0 OR a.revision IS NULL OR a.revision<>c.revision)`,
        )
        .all(uid)
        .map((row) => String(row.key)),
    );
  }
  disabledChats(uid: string) {
    return new Map(
      this.db
        .prepare('SELECT key,revision FROM chat_consent WHERE uid=? AND enabled=0')
        .all(uid)
        .map((r) => [String(r.key), Number(r.revision)]),
    );
  }
  attempt(uid: string, key: string, generation: number) {
    this.db.prepare('INSERT OR REPLACE INTO chat_attempt VALUES(?,?,?)').run(uid, key, generation);
  }
  mayHavePublished(uid: string, key: string, generation: number) {
    return (
      this.db.prepare('SELECT 1 FROM chat_attempt WHERE uid=? AND key=? AND generation=?').get(uid, key, generation) ||
      this.publication(uid, key)?.generation === generation
    );
  }
  confirmedChat(uid: string, key: string, generation: number, revision: number) {
    return !!this.db
      .prepare('SELECT 1 FROM chat_confirm WHERE uid=? AND key=? AND generation=? AND revision=?')
      .get(uid, key, generation, revision);
  }
  confirmChat(uid: string, key: string, generation: number, revision: number, removed: boolean) {
    this.db.exec('BEGIN');
    try {
      this.db.prepare('INSERT OR REPLACE INTO chat_confirm VALUES(?,?,?,?)').run(uid, key, generation, revision);
      if (removed) this.db.prepare('DELETE FROM publication WHERE uid=? AND key=?').run(uid, key);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  failureObserved(uid: string, key: string, revision: number) {
    return (
      Number(this.db.prepare('SELECT revision FROM failure_read WHERE uid=? AND key=?').get(uid, key)?.revision ?? 0) >=
      revision
    );
  }
  observeFailure(uid: string, entry: LocalEntry, revision: number | undefined) {
    if (!revision || entry.item.attentionKind !== 'failure' || revision !== entry.summary.failureRevision) return;
    this.db
      .prepare(
        'INSERT INTO failure_read VALUES(?,?,?) ON CONFLICT(uid,key) DO UPDATE SET revision=MAX(revision,excluded.revision)',
      )
      .run(uid, entry.item.key, revision);
  }
  batch(uid: string, id: string) {
    return this.db
      .prepare('SELECT signature,total,processed,changed FROM read_batch WHERE uid=? AND id=? AND created>?')
      .get(uid, id, Date.now() - 30 * 86400000) as
      | { signature: string; total: number; processed: number; changed: number }
      | undefined;
  }
  freezeBatch(uid: string, id: string, signature: string, rows: Iterable<InboxItem>) {
    const current = this.batch(uid, id);
    if (current) {
      if (current.signature !== signature) throw new Error('OPERATION_CONFLICT');
      return;
    }
    this.db.exec('BEGIN');
    try {
      const cutoff = Date.now() - 30 * 86400000;
      this.db
        .prepare('DELETE FROM read_entry WHERE (uid,id) IN (SELECT uid,id FROM read_batch WHERE created<?)')
        .run(cutoff);
      this.db.prepare('DELETE FROM read_batch WHERE created<?').run(cutoff);
      this.db.exec('DELETE FROM batch_failure WHERE (uid,id) NOT IN (SELECT uid,id FROM read_batch)');
      const insert = this.db.prepare('INSERT INTO read_entry VALUES(?,?,?,?,?)');
      const insertFailure = this.db.prepare('INSERT INTO batch_failure VALUES(?,?,?,?)');
      let count = 0;
      for (const row of rows) {
        insert.run(uid, id, row.key, row.sourceCursor, row.manualUnreadRevision);
        if (row.attentionKind === 'failure' && row.failureRevision)
          insertFailure.run(uid, id, row.key, row.failureRevision);
        count++;
      }
      this.db.prepare('INSERT INTO read_batch VALUES(?,?,?,?,?,0,0)').run(uid, id, signature, Date.now(), count);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  promotedRead(uid: string, key: string) {
    return Number(this.db.prepare('SELECT cursor FROM promoted_read WHERE uid=? AND key=?').get(uid, key)?.cursor ?? 0);
  }
  promotedReadSent(uid: string, key: string, through: number) {
    this.db.prepare('DELETE FROM promoted_read WHERE uid=? AND key=? AND cursor<=?').run(uid, key, through);
  }
  applyBatchPage(uid: string, id: string, entries: Map<string, LocalEntry>, account: string | null) {
    this.db.exec('BEGIN');
    try {
      const page = this.db
        .prepare(
          `SELECT e.key,e.cursor,e.manual,f.revision AS failureRevision,p.state,
            (t.key IS NOT NULL AND COALESCE(c.enabled,1)=1) AS promote
          FROM read_entry e
          LEFT JOIN batch_failure f USING(uid,id,key)
          LEFT JOIN personal p ON p.uid=e.uid AND p.key=e.key
          LEFT JOIN account a ON a.uid=? AND a.enabled=1
          LEFT JOIN chat_consent c ON c.uid=a.uid AND c.key=e.key
          LEFT JOIN chat_attempt t ON t.uid=a.uid AND t.key=e.key
          WHERE e.uid=? AND e.id=? ORDER BY e.key LIMIT 50`,
        )
        .all(account, uid, id);
      const personal = new Map<string, SavedPersonal>();
      const del = this.db.prepare('DELETE FROM read_entry WHERE uid=? AND id=? AND key=?');
      let changed = 0;
      for (const frozen of page) {
        const key = String(frozen.key),
          entry = entries.get(key);
        if (entry && entry.item.sourceCursor >= Number(frozen.cursor)) {
          if (frozen.state != null) personal.set(key, JSON.parse(String(frozen.state)));
          const row = this.row(uid, entry, personal),
            through = Math.max(row.readThrough, Number(frozen.cursor));
          if (frozen.failureRevision && Number(frozen.cursor) >= Math.max(row.sourceCursor, row.readThrough))
            this.observeFailure(uid, entry, Number(frozen.failureRevision));
          const clears = row.manualUnread && row.manualUnreadRevision === frozen.manual;
          // A private row can be published while the account-wide server snapshot is being admitted.
          // The new cloud row must receive the frozen cursor without clearing any newer cloud-side manual flag.
          if (account && frozen.promote) {
            this.db
              .prepare(
                'INSERT INTO promoted_read VALUES(?,?,?) ON CONFLICT(uid,key) DO UPDATE SET cursor=MAX(cursor,excluded.cursor)',
              )
              .run(account, key, Number(frozen.cursor));
          }
          if (clears || through > row.readThrough) {
            this.remember(uid, {
              ...row,
              readThrough: through,
              manualUnread: row.manualUnread && !clears,
              stateRevision: row.stateRevision + 1,
            });
            changed++;
          }
        }
        del.run(uid, id, key);
        if (frozen.failureRevision)
          this.db.prepare('DELETE FROM batch_failure WHERE uid=? AND id=? AND key=?').run(uid, id, key);
      }
      this.db
        .prepare('UPDATE read_batch SET processed=processed+?,changed=changed+? WHERE uid=? AND id=?')
        .run(page.length, changed, uid, id);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.batch(uid, id)!;
  }
  publications(uid: string) {
    return new Map(
      this.db
        .prepare('SELECT key,generation FROM publication WHERE uid=?')
        .all(uid)
        .map((row) => [String(row.key), Number(row.generation)]),
    );
  }
  publication(uid: string, key: string) {
    return this.db
      .prepare('SELECT generation,revision,signature FROM publication WHERE uid=? AND key=?')
      .get(uid, key) as { generation: number; revision: number; signature: string } | undefined;
  }
  /** Only a synchronous skip hint. Any operation that sends data must check live consent. */
  settledPublications(uid: string, generation: number, keys: string[]): Map<string, string> {
    if (!keys.length) return new Map();
    const rows = this.db.prepare(`SELECT p.key,p.signature FROM publication p
      JOIN chat_confirm a ON a.uid=p.uid AND a.key=p.key AND a.generation=p.generation
      LEFT JOIN chat_consent c ON c.uid=p.uid AND c.key=p.key
      LEFT JOIN promoted_read r ON r.uid=p.uid AND r.key=p.key
      WHERE p.uid=? AND p.generation=? AND p.key IN (${keys.map(() => '?').join(',')})
        AND COALESCE(c.enabled,1)=1 AND a.revision=COALESCE(c.revision,1)
        AND r.key IS NULL`).all(uid, generation, ...keys);
    return new Map(rows.map(row => [String(row.key), String(row.signature)]));
  }
  published(uid: string, key: string, generation: number, revision: number, signature: string) {
    this.db
      .prepare('INSERT OR REPLACE INTO publication VALUES(?,?,?,?,?)')
      .run(uid, key, generation, revision, signature);
  }
  allowsNotifications(uid: string, sessionId: string, knownKey?: string) {
    if (!safeId(sessionId)) return false;
    const allowed = (state: Personal) => !state.archived && state.notificationMode !== 'none';
    if (knownKey?.startsWith('assistant:') && knownKey.endsWith(':' + sessionId)) {
      const saved = this.personal(uid, knownKey);
      if (saved) return allowed(saved);
    }
    // Before discovery, seek the session portion of assistant:<source>:<session>.
    // A missing or stale key must not bypass a stored mute.
    const rows = this.db.prepare(`SELECT state FROM personal INDEXED BY personal_assistant_session WHERE uid=? AND key GLOB 'assistant:*'
      AND substr(key, 11 + instr(substr(key, 11), ':'))=?`).all(uid, sessionId);
    return rows.every(row => allowed(JSON.parse(String(row.state))));
  }
  private personal(uid: string, key: string): SavedPersonal | undefined {
    const saved = this.db.prepare('SELECT state FROM personal WHERE uid=? AND key=?').get(uid, key);
    return saved && JSON.parse(String(saved.state));
  }
  private remember(uid: string, row: InboxItem, mirrorGeneration?: number) {
    this.db.prepare(SAVE_PERSONAL).run(uid, row.key, this.serializePersonal(row, mirrorGeneration));
  }
  private serializePersonal(row: InboxItem, mirrorGeneration?: number) {
    const {
      readThrough,
      manualUnread,
      manualUnreadRevision,
      stateRevision,
      preferencesRevision,
      archived,
      notificationMode,
      notificationModeBeforeMute,
      pinOrder,
    } = row;
    return JSON.stringify({
      readThrough,
      manualUnread,
      manualUnreadRevision,
      stateRevision,
      preferencesRevision: preferencesRevision ?? 0,
      archived,
      notificationMode,
      notificationModeBeforeMute,
      pinOrder,
      mirrorGeneration,
    });
  }
  rememberMirror(uid: string, row: InboxItem): InboxItem | undefined {
    const merged = this.mergeMirror(row, this.personal(uid, row.key));
    if (merged) this.remember(uid, merged, row.ref.generation);
    return merged;
  }
  /** One consistent read of this page only. Repeated snapshots need no writes. */
  rememberMirrors(uid: string, rows: readonly InboxItem[]): Map<string, InboxItem> {
    const result = new Map<string, InboxItem>();
    if (!rows.length) return result;
    if (rows.length > INBOX_PAGE_SIZE) throw new Error('INVALID_INPUT');
    this.db.exec('BEGIN');
    try {
      const keys = rows.map(row => row.key);
      const saved = new Map(this.db
        .prepare(`SELECT key,state FROM personal WHERE uid=? AND key IN (${keys.map(() => '?').join(',')})`)
        .all(uid, ...keys).map(row => [String(row.key), String(row.state)]));
      let write: ReturnType<DatabaseSync['prepare']> | undefined;
      for (const row of rows) {
        const previous = saved.get(row.key);
        const merged = this.mergeMirror(row, previous === undefined ? undefined : JSON.parse(previous));
        if (!merged) continue;
        result.set(row.key, merged);
        const next = this.serializePersonal(merged, row.ref.generation);
        if (next === previous) continue;
        (write ??= this.db.prepare(SAVE_PERSONAL)).run(uid, row.key, next);
        saved.set(row.key, next);
      }
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  private mergeMirror(row: InboxItem, saved: SavedPersonal | undefined): InboxItem | undefined {
    const generation = row.ref.generation;
    if (saved?.mirrorGeneration !== undefined && saved.mirrorGeneration > generation) return;
    let merged = row;
    if (saved?.mirrorGeneration === generation) {
      const readThrough = Math.max(row.readThrough, saved.readThrough);
      const manual = row.manualUnreadRevision >= saved.manualUnreadRevision ? row : saved;
      const preferences = (row.preferencesRevision ?? 0) >= (saved.preferencesRevision ?? 0) ? row : saved;
      merged = {
        ...row,
        readThrough,
        unreadCount: Math.min(100, Math.max(0, row.sourceCursor - readThrough)),
        manualUnread: manual.manualUnread,
        manualUnreadRevision: manual.manualUnreadRevision,
        stateRevision: Math.max(row.stateRevision, saved.stateRevision),
        preferencesRevision: preferences.preferencesRevision,
        archived: preferences.archived,
        notificationMode: preferences.notificationMode,
        notificationModeBeforeMute: preferences.notificationModeBeforeMute,
        pinOrder: preferences.pinOrder,
      };
    }
    return merged;
  }
  row(uid: string, entry: LocalEntry, rows?: Map<string, SavedPersonal>, generation?: number): InboxItem {
    const saved = rows ? rows.get(entry.item.key) : this.personal(uid, entry.item.key);
    const effective: SavedPersonal = saved &&
      (generation === undefined || saved.mirrorGeneration === undefined || saved.mirrorGeneration === generation)
      ? saved : entry.item;
    const { mirrorGeneration: _, ...personal } = effective;
    const readThrough = Math.max(entry.item.readThrough, personal.readThrough);
    return {
      ...entry.item,
      ...personal,
      ref: generation === undefined ? entry.item.ref : { ...entry.item.ref, generation },
      readThrough,
      unreadCount: Math.min(100, Math.max(0, entry.item.sourceCursor - readThrough)),
    };
  }
  mutate(uid: string, entry: LocalEntry, cmd: ScopedMutation): InboxItem {
    validateTarget(cmd);
    const row = this.row(uid, entry);
    if (cmd.generation !== row.ref.generation) throw new Error('STALE_MEMBERSHIP');
    if (cmd.action === 'markUnread' && cmd.expectedManualUnreadRevision !== undefined) {
      if (!ordinal(cmd.expectedManualUnreadRevision)) throw new Error('INVALID_INPUT');
      if (cmd.expectedManualUnreadRevision < row.manualUnreadRevision) return row;
      if (cmd.expectedManualUnreadRevision !== row.manualUnreadRevision) throw new Error('MANUAL_REVISION_CONFLICT');
    }
    this.db.exec('BEGIN');
    try {
      if (cmd.action === 'preferences') {
        if (cmd.expectedPreferencesRevision !== (row.preferencesRevision ?? 0))
          throw new Error('PREFERENCE_REVISION_CONFLICT');
        if (Object.entries(cmd.patch).every(([key, value]) => row[key as keyof InboxPreferences] === value)) {
          this.db.exec('COMMIT');
          return row;
        }
        row.preferencesRevision = (row.preferencesRevision ?? 0) + 1;
        if (cmd.patch.notificationMode === 'none' && row.notificationMode !== 'none')
          row.notificationModeBeforeMute = row.notificationMode;
        Object.assign(row, cmd.patch);
        if (cmd.patch.archived !== undefined)
          this.db.prepare('UPDATE legacy_archive SET pending=0 WHERE uid=? AND key=?').run(uid, row.key);
      }
      if (cmd.action === 'markUnread') {
        const now = Date.now();
        this.db.prepare('DELETE FROM manual WHERE time<?').run(now - 30 * 86400000);
        const inserted = this.db
          .prepare('INSERT OR IGNORE INTO manual VALUES(?,?,?,?)')
          .run(uid, row.key, cmd.operationId, now);
        if (inserted.changes) {
          row.manualUnread = true;
          row.manualUnreadRevision++;
        } else {
          this.db.exec('COMMIT');
          return row;
        }
      }
      if (cmd.action === 'markRead') {
        if (cmd.through > row.sourceCursor) throw new Error('INVALID_READ_CURSOR');
        if (cmd.through >= Math.max(row.sourceCursor, row.readThrough))
          this.observeFailure(uid, entry, cmd.observedFailureRevision);
        const next = Math.max(row.readThrough, cmd.through);
        const clear = !cmd.preserveManualUnread && row.manualUnread && row.manualUnreadRevision === cmd.manualUnreadRevision;
        if (next === row.readThrough && !clear) {
          this.db.exec('COMMIT');
          return row;
        }
        row.readThrough = next;
        if (clear) row.manualUnread = false;
        row.unreadCount = Math.min(100, row.sourceCursor - next);
      }
      row.stateRevision++;
      this.remember(uid, row);
      this.db.exec('COMMIT');
      return row;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  close() {
    this.db.close();
  }
}
