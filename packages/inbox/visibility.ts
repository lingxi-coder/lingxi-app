import { browserInboxStorage, type InboxStorage } from './storage.js';
/** Source-order cursor. A higher visible row cannot acknowledge an unseen intervening row. */
export class VisibleReadFrontier {
  private confirmed: Array<[number, number]> = [];
  private skippable = new Set<number>();
  private sent: number;
  private lastWrite = -Infinity;
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  constructor(
    private through: number,
    readonly manualUnreadRevision: number,
    private commit: (through: number, manualUnreadRevision: number) => void,
    private now = Date.now,
    private remember?: (ranges: Array<[number, number]>) => void,
  ) {
    this.through = Number.isSafeInteger(through) && through >= 0 ? through : 0;
    this.sent = this.through;
  }
  needs(seq: number) {
    if (this.closed || !Number.isSafeInteger(seq) || seq <= this.through) return false;
    // mergeRanges keeps both endpoints ordered and the intervals disjoint.
    let left = 0, right = this.confirmed.length;
    while (left < right) {
      const middle = Math.floor((left + right) / 2);
      const [lo, hi] = this.confirmed[middle]!;
      if (seq < lo) right = middle;
      else if (seq > hi) left = middle + 1;
      else return false;
    }
    return true;
  }
  confirm(sequences: number[]) {
    const ranges = sequences.filter(seq => this.needs(seq)).map((seq): [number, number] => [seq, seq]);
    if (!ranges.length) return;
    this.remember?.(ranges);
    this.restore(ranges);
  }
  advance(through: number) {
    if (this.closed || !Number.isSafeInteger(through) || through < 0) return;
    this.through = Math.max(this.through, through);
    this.sent = Math.max(this.sent, through);
    this.confirmed = this.confirmed.filter(([, hi]) => hi > this.through);
    this.advanceConfirmed();
  }
  restore(ranges: Array<[number, number]>) {
    if (this.closed) return;
    this.confirmed = mergeRanges([...this.confirmed, ...ranges], this.through);
    this.advanceConfirmed();
  }
  /** Non-counting rows may bridge a gap only up to a real exposure. Never skip unloaded rows. */
  setSkippable(sequences: number[]) {
    if (this.closed) return;
    this.skippable = new Set(sequences);
    this.advanceConfirmed();
  }
  private advanceConfirmed() {
    while (this.confirmed[0]) {
      let next = this.through + 1;
      while (next < this.confirmed[0][0] && this.skippable.has(next)) next++;
      if (next < this.confirmed[0][0]) break;
      this.through = Math.max(this.through, this.confirmed.shift()![1]);
    }
    clearTimeout(this.timer);
    if (this.sent >= this.through) return;
    const delay = this.lastWrite + 1000 - this.now();
    if (delay <= 0) this.flush();
    else this.timer = setTimeout(() => this.flush(), delay);
  }
  private flush() {
    if (this.sent >= this.through) return;
    this.sent = this.through;
    this.lastWrite = this.now();
    this.commit(this.through, this.manualUnreadRevision);
  }
  leave() {
    this.flush();
    clearTimeout(this.timer);
  }
  close() {
    this.leave();
    this.closed = true;
  }
}

export function mergeRanges(ranges: Array<[number, number]>, through: number): Array<[number, number]> {
  const merged: Array<[number, number]> = [];
  for (const [lo, hi] of ranges.sort((a, b) => a[0] - b[0])) {
    if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || hi < lo || hi <= through) continue;
    const prev = merged[merged.length - 1];
    if (prev && lo <= prev[1] + 1) prev[1] = Math.max(prev[1], hi);
    else merged.push([Math.max(through + 1, lo), hi]);
  }
  return merged;
}

/** Compressed source intervals live outside the evictable page cache. Transactions union exposures from multiple tabs. */
export function durableReadFrontier(
  account: string,
  key: string,
  generation: number,
  through: number,
  manualRevision: number,
  commit: (through: number, revision: number) => void,
  onError: (error: unknown) => void,
  storage: InboxStorage = browserInboxStorage,
) {
  const partition = JSON.stringify(['inbox-exposure', account, key, generation]);
  const save = (ranges: Array<[number, number]>) =>
    storage.update(partition, (record) => {
      if (record.exposure && record.exposure.revision > manualRevision) return [];
      const previous = record.exposure?.revision === manualRevision ? record.exposure.ranges : [];
      const merged = mergeRanges([...previous, ...ranges], through);
      record.exposure = { revision: manualRevision, ranges: merged };
      return merged;
    });
  const frontier = new VisibleReadFrontier(through, manualRevision, commit, Date.now, (ranges) => {
    void save(ranges).catch(onError);
  });
  void save([])
    .then((ranges) => frontier.restore(ranges))
    .catch(onError);
  return frontier;
}

const dwellTime = 300;

export function isTranscriptOccluded(element?: Element | null): boolean {
  if (element?.closest('[inert]')) return true;
  const doc = element?.ownerDocument ?? globalThis.document;
  return Array.from(doc?.querySelectorAll?.('dialog:modal') ?? []).some(dialog => !element || !dialog.contains(element));
}

export function watchTranscriptOcclusion(listener: () => void, doc = globalThis.document): () => void {
  if (!doc || typeof MutationObserver === 'undefined') return () => {};
  const hasOpenDialog = (node: Node) => node.nodeType === 1 && (
    (node as Element).matches('dialog[open]') || !!(node as Element).querySelector('dialog[open]')
  );
  const observer = new MutationObserver(records => {
    if (records.some(record => record.type === 'attributes'
      ? record.attributeName === 'inert' || (record.target as Element).localName === 'dialog'
      : Array.from(record.addedNodes).some(hasOpenDialog) || Array.from(record.removedNodes).some(hasOpenDialog))) listener();
  });
  observer.observe(doc, { subtree: true, childList: true, attributes: true, attributeFilter: ['open', 'inert'] });
  return () => observer.disconnect();
}

function advanceDwell<T>(shown: Map<T, number>, visible: Set<T>, now: number) {
  for (const value of shown.keys()) if (!visible.has(value)) shown.delete(value);
  for (const value of visible) if (!shown.has(value)) shown.set(value, now);

  const qualified: T[] = [];
  let next = Infinity;
  for (const [value, since] of shown) {
    const due = since + dwellTime;
    if (due <= now) {
      qualified.push(value);
      shown.delete(value);
    } else next = Math.min(next, due);
  }
  return { qualified, next };
}

/** The observer follows rendered message elements only. Background tabs and blurred windows never accumulate dwell time. */
export function observeTranscript(
  root: HTMLElement,
  frontier: VisibleReadFrontier,
  options?: {
    selector?: string;
    cursors?: (node: HTMLElement) => readonly number[];
    onRecheck?: (recheck: () => void) => () => void;
    isForeground?: () => boolean;
    isNotificationCandidate?: (node: HTMLElement) => boolean;
    onViewedMessages?: (ids: string[]) => void;
  },
) {
  if (typeof IntersectionObserver === 'undefined') return () => frontier.close();
  const tracked = new Set<HTMLElement>();
  const intersecting = new Map<HTMLElement, boolean>();
  const awaitingSample = new Set<HTMLElement>();
  const shown = new Map<string, number>(), reported = new Set<string>();
  const shownCursors = new Map<number, number>();
  let dwellTimer: ReturnType<typeof setTimeout> | undefined;
  let frame: number | undefined;
  let closed = false;
  const selector = options?.selector ?? '[data-message-seq]';
  const foreground = () => document.visibilityState === 'visible' && document.hasFocus() &&
    !isTranscriptOccluded(root) && (options?.isForeground?.() ?? true);
  const cursorsFor = (node: HTMLElement) => options?.cursors?.(node) ?? [Number(node.dataset.messageSeq)];
  const unreadCursor = (seq: number) => frontier.needs(seq);
  function notificationId(node: HTMLElement) {
    const id = node.dataset.messageId;
    if (options?.onViewedMessages && id && node.dataset.messageSeq && node.dataset.recalled !== 'true' &&
      !reported.has(id) && (options.isNotificationCandidate?.(node) ?? true)) return id;
  }

  function suspendDwell() {
    clearTimeout(dwellTimer);
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    frame = undefined;
    shown.clear();
    shownCursors.clear();
    frontier.leave();
  }

  function updateDwell() {
    if (closed) return;
    if (!foreground()) {
      suspendDwell();
      return;
    }
    if (frame !== undefined || awaitingSample.size) return;
    clearTimeout(dwellTimer);
    const ids = new Set<string>(), sequences = new Set<number>();
    for (const [node, inView] of intersecting) {
      if (!inView) continue;
      for (const seq of cursorsFor(node))
        if (unreadCursor(seq)) sequences.add(seq);

      const id = notificationId(node);
      if (id) ids.add(id);
    }
    const now = performance.now();
    const messages = advanceDwell(shown, ids, now);
    const cursors = advanceDwell(shownCursors, sequences, now);
    if (messages.qualified.length) {
      for (const id of messages.qualified) reported.add(id);
      options?.onViewedMessages?.(messages.qualified);
    }
    frontier.confirm(cursors.qualified);
    const next = Math.min(messages.next, cursors.next);
    if (Number.isFinite(next)) dwellTimer = setTimeout(recheck, Math.max(1, next - now));
  }

  function recordGeometry(entries: IntersectionObserverEntry[]) {
    for (const entry of entries) {
      const node = entry.target as HTMLElement;
      awaitingSample.delete(node);
      if (!tracked.has(node)) continue;
      if (entry.isIntersecting) {
        const { height, width } = entry.intersectionRect;
        intersecting.set(node, width > 0 && height > 0 && height >= Math.min(16, entry.boundingClientRect.height));
      } else intersecting.delete(node);
    }
  }

  const observer = new IntersectionObserver(
    (entries) => {
      recordGeometry(entries);
      updateDwell();
    },
    { root, threshold: [0, 1] },
  );

  function recheck() {
    if (closed) return;
    if (!foreground()) {
      suspendDwell();
      return;
    }
    if (frame !== undefined || !intersecting.size) return;
    clearTimeout(dwellTimer);
    frame = window.requestAnimationFrame(() => {
      frame = undefined;
      if (!foreground()) {
        suspendDwell();
        return;
      }
      // Fresh observer samples include ancestor clipping. Batch only intersecting rows,
      // including those below the 16px minimum, without forcing synchronous layout.
      recordGeometry(observer.takeRecords());
      for (const node of intersecting.keys()) {
        if (awaitingSample.has(node) || (!notificationId(node) && !cursorsFor(node).some(unreadCursor))) continue;
        awaitingSample.add(node);
        observer.unobserve(node);
        observer.observe(node);
      }
      updateDwell();
    });
  }

  const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(recheck);
  const observedChildren = new Set<Element>();
  resize?.observe(root);

  function syncMessage(node: HTMLElement) {
    if (node !== root && root.contains(node) && node.matches(selector)) {
      if (!tracked.has(node)) {
        tracked.add(node);
        observer.observe(node);
      }
    } else if (tracked.delete(node)) {
      observer.unobserve(node);
      intersecting.delete(node);
      awaitingSample.delete(node);
    }
  }

  function syncChild(child: Element) {
    if (!resize) return;
    if (child.parentElement === root) {
      if (!observedChildren.has(child)) {
        observedChildren.add(child);
        resize.observe(child);
      }
    } else if (observedChildren.delete(child)) resize.unobserve(child);
  }

  function refreshGeometry() {
    if (intersecting.size) recheck();
    else updateDwell();
  }

  function scan() {
    for (const node of tracked) syncMessage(node);
    for (const node of root.querySelectorAll<HTMLElement>(selector)) syncMessage(node);
    for (const child of observedChildren) syncChild(child);
    for (const child of root.children) syncChild(child);
    refreshGeometry();
  }

  // These selectors depend on one element alone. A custom selector can depend on ancestors or siblings.
  const localSelector = selector === '[data-message-seq]' || selector === '[data-inbox-uuids]';
  scan();
  const mutation = new MutationObserver(records => {
    if (!localSelector) { scan(); return; }
    const affected = new Set<HTMLElement>();
    function collect(nodes: NodeList) {
      for (const node of nodes) {
        if (node.nodeType !== 1) continue;
        const element = node as HTMLElement;
        syncChild(element);
        affected.add(element);
        for (const match of element.querySelectorAll<HTMLElement>(selector)) affected.add(match);
      }
    }
    for (const record of records) {
      if (record.type === 'attributes') affected.add(record.target as HTMLElement);
      else {
        collect(record.removedNodes);
        collect(record.addedNodes);
      }
    }
    for (const node of affected) syncMessage(node);
    refreshGeometry();
  });
  mutation.observe(root, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-inbox-uuids', 'data-message-id', 'data-message-seq', 'data-recalled', 'data-notification-candidate'],
  });
  // A native modal and explicit inert have no effect on intersection geometry.
  const stopOcclusion = watchTranscriptOcclusion(recheck, root.ownerDocument);
  const stopRecheck = options?.onRecheck?.(recheck);
  root.addEventListener('scroll', recheck, { capture: true, passive: true });
  window.addEventListener('focus', recheck);
  window.addEventListener('blur', recheck);
  document.addEventListener('visibilitychange', recheck);
  return () => {
    closed = true;
    clearTimeout(dwellTimer);
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    observer.disconnect();
    resize?.disconnect();
    mutation.disconnect();
    stopOcclusion();
    stopRecheck?.();
    root.removeEventListener('scroll', recheck, true);
    window.removeEventListener('focus', recheck);
    window.removeEventListener('blur', recheck);
    document.removeEventListener('visibilitychange', recheck);
    frontier.close();
  };
}
