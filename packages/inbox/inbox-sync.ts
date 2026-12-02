import {
  isUnread, matchesInboxCategory, needsAttention, orderItems,
  type InboxCursor, type InboxFilter, type InboxItem, type InboxQueryCategory,
  type InboxSignalSnapshot, type InboxSignalVersions,
} from './contracts.js';

/** The shard keeps each key's latest change; its floor records the last discarded revision. */
export function inboxSignalChanges(versions: InboxSignalVersions, snapshot: InboxSignalSnapshot) {
  const keys = new Set<string>();
  const next = { ...versions };
  for (const [id, { revision, historyFloor, changes }] of Object.entries(snapshot)) {
    const previous = versions[id] ?? 0;
    // The API snapshot can be ahead of a listener that is still catching up.
    if (revision <= previous) continue;
    if (historyFloor === undefined || previous < historyFloor || !changes?.length ||
        changes.at(-1)?.revision !== revision) return undefined;
    next[id] = revision;
    for (const change of changes) if (change.revision > previous) keys.add(change.key);
  }
  return { keys, versions: next };
}

interface InboxWindow {
  filter: InboxFilter;
  archived: boolean;
  category?: InboxQueryCategory;
}

export const matchesInboxWindow = (item: InboxItem, view: InboxWindow) =>
  matchesInboxCategory(item.category, view.category) &&
  (view.archived ? item.archived : !item.archived || view.filter !== 'all') &&
  (view.filter !== 'unread' || isUnread(item)) &&
  (view.filter !== 'attention' || needsAttention(item));

export function mergeInboxWindow(
  current: InboxItem[], incoming: readonly InboxItem[], keys: ReadonlySet<string>,
  next: InboxCursor | null | undefined, limit: number, view: InboxWindow,
) {
  const withinWindow = (item: InboxItem) => !next || (
    (item.pinOrder ?? Number.MAX_SAFE_INTEGER) - (next.pinOrder ?? Number.MAX_SAFE_INTEGER) ||
    next.lastActivityAt - item.lastActivityAt ||
    (item.key < next.key ? -1 : Number(item.key > next.key))
  ) <= 0;
  const retained = current.filter(item => !keys.has(item.key));
  const changed = incoming.filter(item => keys.has(item.key) && matchesInboxWindow(item, view) && withinWindow(item)).sort(orderItems);
  if (retained.length === current.length && !changed.length) return { items: current, next };
  // Only the changed rows need sorting. Merge them into the already ordered window.
  const items: InboxItem[] = [];
  let left = 0, right = 0;
  const size = retained.length + changed.length;
  while (items.length < Math.min(size, limit)) {
    const a = retained[left], b = changed[right];
    if (a && (!b || orderItems(a, b) < 0)) {
      items.push(a);
      left++;
    } else if (b) {
      items.push(b);
      right++;
    }
  }
  if (size <= limit) return { items, next };
  const { key, pinOrder, lastActivityAt } = items[items.length - 1]!;
  return { items, next: { key, pinOrder, lastActivityAt } };
}
