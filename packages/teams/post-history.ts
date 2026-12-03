import { reconcileMessage, type TeamMessage, type TranscriptChanges } from './messages.js';

export type PostPage = { root: TeamMessage; replies: TeamMessage[]; next: number | null };

export type CachedPostPage = PostPage & { rootOnly?: true };

export function updatePost(page: CachedPostPage, changes: TranscriptChanges): CachedPostPage | undefined {
  const root = reconcileMessage(page.root, changes);
  if (!root) return;
  if (page.rootOnly) return root === page.root ? page : { ...page, root };
  if (root === page.root) {
    let relevant = false;
    for (const message of changes.values()) {
      if (!message || message.postId === root.id) { relevant = true; break; }
    }
    if (!relevant) return page;
  }
  let changed = root !== page.root;
  const replies = new Map(page.replies.map(reply => [reply.id, reply]));
  const first = page.replies[0]?.seq ?? 0;
  for (const [id, message] of changes) {
    const prior = replies.get(id);
    if (!message) {
      if (replies.delete(id)) changed = true;
    } else if (message.postId === root.id && message !== prior
        && (prior ? prior.changeSeq <= message.changeSeq : message.seq >= first)) {
      replies.set(id, message);
      changed = true;
    }
  }
  return changed ? { ...page, root, replies: [...replies.values()].sort((a, b) => a.seq - b.seq) } : page;
}

// Open discussions can be paged arbitrarily. Keep up to a transcript window of recently closed rows.
const CLOSED_POST_ROW_LIMIT = 200;

export function retainPostPages(pages: Map<string, CachedPostPage>, open: ReadonlySet<string>,
  transcript: readonly TeamMessage[], focused?: string): Map<string, CachedPostPage> {
  let closedRows = 0;
  for (const [id, page] of pages) {
    if (!page.rootOnly && !open.has(id) && id !== focused) closedRows += page.replies.length + 1;
  }
  let result = pages;
  let missingRoots: Set<string> | undefined;
  for (const [id, page] of pages) {
    if (open.has(id) || id === focused) continue;
    if (!page.rootOnly) {
      if (closedRows <= CLOSED_POST_ROW_LIMIT) continue;
      closedRows -= page.replies.length + 1;
    }
    if (!missingRoots) {
      missingRoots = new Set(transcript.flatMap(message => message.postId ? [message.postId] : []));
      for (const message of transcript) missingRoots.delete(message.id);
    }
    if (page.rootOnly && missingRoots.has(id)) continue;
    if (result === pages) result = new Map(pages);
    if (missingRoots.has(id)) result.set(id, { root: page.root, next: null, replies: [], rootOnly: true });
    else result.delete(id);
  }
  return result;
}
