import type { ChatTurnMessage } from '../../../../../packages/llm-vault/contracts';
import type { DatasetAttachment } from './client';

/** One message of an Agent chat as this browser keeps it. */
export interface AgentMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  reasoning?: string;
  datasetAttachment?: DatasetAttachment;
  datasetTurn?: { providerId: string; pending: boolean; attachment?: DatasetAttachment };
  /** An error code that ended this answer; the text before it is kept. */
  error?: string;
  /** The answer was stopped by the user. */
  stopped?: boolean;
  /** The model that wrote this answer. */
  model?: string;
  at: number;
}
export interface AgentChat {
  uid: string;
  id: string;
  title: string;
  providerId?: string;
  model?: string;
  createdAt: number;
  updatedAt: number;
  messages: AgentMessage[];
  /** Unique write token for recovery after a failed transaction. */
  historyVersion?: string;
}
export interface AgentChatSummary { id: string; title: string; updatedAt: number }

/** Agent chats in this browser, per signed-in user. */
export interface AgentHistory {
  /** False when chats live only in memory and are gone on reload. */
  readonly persistent: boolean;
  list(uid: string): Promise<AgentChatSummary[]>;
  get(uid: string, id: string): Promise<AgentChat | undefined>;
  put(chat: AgentChat, expected?: string | null): Promise<void>;
  remove(uid: string, id: string): Promise<void>;
}

export const CHAT_LIMIT = 300;
export const CONTEXT_CHARS = 100_000;
/** The proxy takes at most this many messages in one turn (`apps/firebase/src/llm-chat.mjs`). */
export const CONTEXT_MESSAGES = 200;

export const newId = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);

/** A chat's title from its first prompt: one line, at most 40 characters. */
export function titleOf(prompt: string): string {
  const line = prompt.replace(/\s+/gu, ' ').trim();
  return line.length > 40 ? `${line.slice(0, 39)}…` : line;
}

/**
 * The messages sent with a new turn: the latest ones that fit `budget` characters and the proxy's message limit, starting
 * at a user message, without answers that failed before saying anything. The newest message is always sent, cut to the
 * budget if it must be.
 */
export function contextOf(messages: readonly AgentMessage[], budget = CONTEXT_CHARS): ChatTurnMessage[] {
  // An answer that is only whitespace (stopped or failed early) is dropped too: Anthropic-style upstreams refuse one.
  const usable = messages.filter(message => message.role === 'user' || message.content.trim());
  const out: ChatTurnMessage[] = [];
  let used = 0;
  for (let i = usable.length - 1; i >= 0 && out.length < CONTEXT_MESSAGES; i--) {
    const { role, content } = usable[i]!;
    if (out.length && used + content.length > budget) break;
    out.unshift({ role, content: out.length ? content : content.slice(-budget) });
    used += content.length;
  }
  while (out.length && out[0]!.role !== 'user') out.shift();
  // Two user messages in a row (an answer that failed empty) are joined so roles alternate for every protocol.
  return out.reduce<ChatTurnMessage[]>((list, message) => {
    const last = list.at(-1);
    if (last && last.role === message.role) last.content = `${last.content}\n\n${message.content}`;
    else list.push({ ...message });
    return list;
  }, []);
}

const summary = ({ id, title, updatedAt }: AgentChat): AgentChatSummary => ({ id, title, updatedAt });
const newestFirst = (a: { updatedAt: number }, b: { updatedAt: number }) => b.updatedAt - a.updatedAt;

/** Chats kept in memory only: the fallback where IndexedDB is unavailable (private windows, blocked storage). */
export function memoryHistory(limit = CHAT_LIMIT): AgentHistory {
  const chats = new Map<string, AgentChat>();
  const key = (uid: string, id: string) => `${uid}\n${id}`;
  return {
    persistent: false,
    async list(uid) { return [...chats.values()].filter(chat => chat.uid === uid).sort(newestFirst).map(summary); },
    async get(uid, id) { const chat = chats.get(key(uid, id)); return chat && structuredClone(chat); },
    async put(chat) {
      chats.set(key(chat.uid, chat.id), structuredClone(chat));
      const mine = [...chats.values()].filter(entry => entry.uid === chat.uid).sort(newestFirst);
      for (const old of mine.slice(limit)) chats.delete(key(old.uid, old.id));
    },
    async remove(uid, id) { chats.delete(key(uid, id)); },
  };
}

type RecoverableHistory = AgentHistory & {
  unsaved(uid: string, id: string): boolean;
  subscribe(listener: () => void): () => void;
  retry(uid: string, id: string): Promise<void>;
};
const recovery = new WeakMap<AgentHistory, RecoverableHistory>();
const version = (chat?: AgentChat) => chat ? chat.historyVersion ?? String(chat.updatedAt) : null;

/** A failed transaction must not make the just-finished turn disappear on navigation.
 * Serialize mutations of one chat, including a delete behind its final stopped turn.
 * Retry the latest failed snapshot only, against the last durable version we saw. */
export function recoverableHistory(store: AgentHistory, limit = CHAT_LIMIT): RecoverableHistory {
  const previous = recovery.get(store);
  if (previous) return previous;
  const key = (uid: string, id: string) => JSON.stringify([uid, id]);
  const failed = new Map<string, { chat: AgentChat; expected: string | null }>();
  const versions = new Map<string, string | null>();
  const pending = new Map<string, Promise<void>>();
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach(listener => listener());
  function remember(k: string, v: string | null) {
    versions.delete(k);
    versions.set(k, v);
    if (versions.size > limit) versions.delete(versions.keys().next().value!);
  }
  function enqueue(k: string, action: () => Promise<void>) {
    const next = (pending.get(k) ?? Promise.resolve()).catch(() => undefined).then(action);
    pending.set(k, next);
    const clear = () => { if (pending.get(k) === next) pending.delete(k); };
    void next.then(clear, clear);
    return next;
  }
  async function write(k: string, chat: AgentChat) {
    const old = failed.get(k);
    const next = { ...chat, historyVersion: newId() };
    try {
      await store.put(next, old?.expected);
      remember(k, version(next));
      if (failed.delete(k)) notify();
    } catch (error) {
      failed.delete(k);
      failed.set(k, { chat, expected: old ? old.expected : versions.get(k) ?? chat.historyVersion ?? null });
      if (failed.size > limit) failed.delete(failed.keys().next().value!);
      notify();
      throw error;
    }
  }
  const history: RecoverableHistory = {
    persistent: store.persistent,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    unsaved(uid, id) { return failed.has(key(uid, id)); },
    async get(uid, id) {
      const k = key(uid, id);
      await pending.get(k)?.catch(() => undefined);
      const local = failed.get(k);
      if (local) return structuredClone(local.chat);
      const chat = await store.get(uid, id);
      if (!pending.has(k)) remember(k, version(chat));
      return chat;
    },
    async list(uid) {
      const rows = await store.list(uid).catch(error => {
        if (![...failed.values()].some(entry => entry.chat.uid === uid)) throw error;
        return [];
      });
      if (!failed.size) return rows;
      const merged = new Map(rows.map(row => [row.id, row]));
      for (const { chat } of failed.values()) if (chat.uid === uid) merged.set(chat.id, summary(chat));
      return [...merged.values()].sort(newestFirst).slice(0, limit);
    },
    put(chat) {
      const k = key(chat.uid, chat.id);
      return enqueue(k, () => write(k, chat));
    },
    retry(uid, id) {
      const k = key(uid, id);
      return enqueue(k, async () => {
        const local = failed.get(k);
        if (local) await write(k, local.chat);
      });
    },
    remove(uid, id) {
      const k = key(uid, id);
      return enqueue(k, async () => {
        await store.remove(uid, id);
        versions.delete(k);
        if (failed.delete(k)) notify();
      });
    },
  };
  recovery.set(store, history);
  recovery.set(history, history);
  return history;
}

const DB = 'lingxi.agentChat', STORE = 'chats';
const done = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
const finished = (tx: IDBTransaction) => new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error); });

/** Chats in IndexedDB, keyed by [uid, id]. Resolves with the memory fallback when the database cannot be opened. */
export async function openHistory(factory: IDBFactory | undefined = globalThis.indexedDB, limit = CHAT_LIMIT): Promise<AgentHistory> {
  if (!factory) return memoryHistory(limit);
  async function connect(factory: IDBFactory) {
    const request = factory.open(DB, 2);
    request.onupgradeneeded = event => {
      const store = event.oldVersion === 0
        ? request.result.createObjectStore(STORE, { keyPath: ['uid', 'id'] })
        : request.transaction!.objectStore(STORE);
      if (event.oldVersion === 0) store.createIndex('byUser', ['uid', 'updatedAt']);
      // Include the primary key before the title to keep byUser's tie order.
      store.createIndex('summaries', ['uid', 'updatedAt', 'id', 'title']);
    };
    // A pre-upgrade tab can keep its v1 connection open indefinitely. Let the UI
    // show the existing non-persistent warning rather than hang at startup.
    let blocked = false;
    const connection = await new Promise<IDBDatabase>((resolve, reject) => {
      request.onblocked = () => { blocked = true; reject(new Error('History upgrade blocked')); };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => { if (blocked) request.result.close(); else resolve(request.result); };
    });
    connection.onversionchange = () => { connection.close(); disconnect(connection); };
    connection.onclose = () => disconnect(connection);
    return connection;
  }
  let db: IDBDatabase | undefined, opening: Promise<IDBDatabase> | undefined;
  function disconnect(stale: IDBDatabase) {
    if (stale !== db) return;
    db = undefined;
    summaries.clear();
    generation++;
  }
  async function transaction(mode: IDBTransactionMode = 'readonly') {
    if (db) {
      try { return db.transaction(STORE, mode); }
      catch (error) {
        if ((error as DOMException)?.name !== 'InvalidStateError') throw error;
        disconnect(db);
      }
    }
    opening ??= connect(factory!).then(current => db = current).finally(() => { opening = undefined; });
    return (await opening).transaction(STORE, mode);
  }
  try { db = await connect(factory); } catch { return memoryHistory(limit); }
  const range = (uid: string) => IDBKeyRange.bound([uid, -Infinity], [uid, Infinity]);
  // The sidebar lists summaries after every save, so they are read from the database once per user and then kept up to
  // date here; another tab's change (announced on the channel) makes the next list read the database again.
  const summaries = new Map<string, Map<string, AgentChatSummary>>();
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(DB) : undefined;
  let generation = 0;
  channel?.addEventListener('message', event => {
    if (typeof event.data === 'string') { summaries.delete(event.data); generation++; }
  });
  const changed = (uid: string) => channel?.postMessage(uid);
  return recoverableHistory({
    persistent: true,
    async list(uid) {
      let mine = summaries.get(uid);
      if (!mine) {
        const started = generation;
        const rows = new Map<string, AgentChatSummary>();
        const cursor = (await transaction()).objectStore(STORE).index('summaries').openKeyCursor(range(uid));
        await new Promise<void>((resolve, reject) => {
          cursor.onerror = () => reject(cursor.error);
          cursor.onsuccess = () => {
            const row = cursor.result;
            if (!row) { resolve(); return; }
            const [, updatedAt, id, title] = row.key as [string, number, string, string];
            rows.set(id, { id, title, updatedAt });
            row.continue();
          };
        });
        mine = rows;
        if (started === generation) summaries.set(uid, rows);
      }
      return [...mine.values()].sort(newestFirst);
    },
    async get(uid, id) { return await done((await transaction()).objectStore(STORE).get([uid, id])) as AgentChat | undefined; },
    async put(chat, expected) {
      const tx = await transaction('readwrite'), store = tx.objectStore(STORE);
      if (expected !== undefined && version(await done(store.get([chat.uid, chat.id]))) !== expected) {
        throw new Error('HISTORY_CHANGED');
      }
      store.put(chat);
      const keys = await done(store.index('byUser').getAllKeys(range(chat.uid))) as IDBValidKey[];
      // The index is in updatedAt order, oldest first; anything beyond the limit goes.
      const dropped = keys.slice(0, Math.max(0, keys.length - limit));
      for (const old of dropped) store.delete(old);
      await finished(tx);
      const mine = summaries.get(chat.uid);
      if (mine) {
        mine.set(chat.id, summary(chat));
        for (const old of dropped) mine.delete((old as [string, string])[1]);
      }
      changed(chat.uid);
    },
    async remove(uid, id) {
      const tx = await transaction('readwrite'); tx.objectStore(STORE).delete([uid, id]); await finished(tx);
      summaries.get(uid)?.delete(id);
      changed(uid);
    },
  }, limit);
}
