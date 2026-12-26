import { useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type RefObject } from 'react';

type Row = { id: string };
type Anchor = { id: string; top: number; scrollTop: number };
const overscan = 16;
const initialCount = 56;

/** Only mounted rows have DOM (and thus inbox UUID observers). Estimates are
 * used for spacers only. Preserve a real row's offset across measurement and
 * history prepends, including when the transcript first crosses the threshold. */
export function useRemoteWindow(rows: readonly Row[], viewport?: RefObject<HTMLDivElement>, following?: MutableRefObject<boolean>) {
  const feed = useRef<HTMLDivElement>(null);
  const heights = useRef(new Map<string, number>());
  const anchor = useRef<Anchor>();
  const [range, setRange] = useState<{ first: string; count: number }>();
  const enabled = viewport && rows.length > 120;
  const indices = useMemo(() => new Map(rows.map((row, i) => [row.id, i])), [rows]);
  const held = anchor.current && indices.get(anchor.current.id);
  const detached = !following?.current;
  const first = detached && range ? indices.get(range.first) : undefined;
  const start = !enabled ? 0 : first ?? Math.max(0, detached && held !== undefined ? held - overscan : rows.length - initialCount);
  const end = !enabled ? rows.length : Math.min(rows.length, start + (first === undefined ? initialCount : range!.count));
  const [before, after] = useMemo(() => {
    let before = 0, after = 0;
    for (let i = 0; i < start; i++) before += heights.current.get(rows[i]!.id) ?? 76;
    for (let i = end; i < rows.length; i++) after += heights.current.get(rows[i]!.id) ?? 76;
    return [before, after];
  }, [rows, start, end]);

  useLayoutEffect(() => {
    const content = feed.current;
    // A child's layout effect may run before React attaches the parent ref.
    const node = viewport?.current ?? (viewport && content?.closest<HTMLDivElement>('.rc-scroll'));
    if (!node || !content) return;
    const mounted = Array.from(content.children) as HTMLElement[];
    const measure = (entries?: ResizeObserverEntry[]) => {
      // ResizeObserver usually reports just the streaming tail. Do not force
      // synchronous layout on all mounted rows again for every additional line.
      if (entries) {
        for (const { target } of entries) {
          const row = target as HTMLElement;
          heights.current.set(row.dataset.remoteRow!, row.getBoundingClientRect().height);
        }
      } else {
        for (const row of mounted) heights.current.set(row.dataset.remoteRow!, row.getBoundingClientRect().height);
      }
      const saved = anchor.current;
      if (!saved || following?.current) return;
      const target = mounted.find(row => row.dataset.remoteRow === saved.id);
      if (!target) return;
      const drift = target.getBoundingClientRect().top - saved.top + node.scrollTop - saved.scrollTop;
      if (Math.abs(drift) > 0.5) node.scrollTop += drift;
      saved.top = target.getBoundingClientRect().top;
      saved.scrollTop = node.scrollTop;
    };
    function refresh() {
      if (!node || !content || !mounted.length) return;
      if (following?.current && node.scrollHeight - node.scrollTop - node.clientHeight < 48) {
        // A previous detached slice must never be restored after jumping
        // to latest and then detaching again near the end of the feed.
        anchor.current = undefined;
        setRange(undefined);
        return;
      }
      const bounds = node.getBoundingClientRect();
      const index = mounted.findIndex(row => row.getBoundingClientRect().bottom > bounds.top);
      const visible = index >= 0 && mounted[index]!.getBoundingClientRect().top < bounds.bottom ? mounted[index] : undefined;
      anchor.current = visible ? { id: visible.dataset.remoteRow!, top: visible.getBoundingClientRect().top, scrollTop: node.scrollTop } : undefined;
      if (!enabled) return;
      let firstVisible = start + index;
      if (!visible) {
        // A scrollbar jump landed wholly in a spacer.
        let offset = bounds.top - content.getBoundingClientRect().top;
        firstVisible = 0;
        while (firstVisible < rows.length - 1) {
          const height = heights.current.get(rows[firstVisible]!.id) ?? 76;
          if (offset < height) break;
          offset -= height;
          firstVisible++;
        }
      }
      // Keep the existing slice while the viewport is still well inside
      // its overscan. Small scrolls then need no React commit or spacer pass.
      if (visible && (start === 0 || index >= overscan / 2)
        && (end === rows.length || mounted[mounted.length - overscan / 2]!.getBoundingClientRect().top > bounds.bottom)) {
        // Freeze the mounted tail on the first detached scroll. Otherwise
        // the next token would pick a new start from the reading anchor.
        const first = rows[start]!.id;
        setRange(old => old?.first === first ? old : { first, count: end - start });
        return;
      }
      const next = Math.max(0, firstVisible - overscan);
      const count = Math.max(initialCount, Math.ceil(node.clientHeight / 20) + 2 * overscan);
      if (next === start && Math.min(rows.length, next + count) === end) return;
      setRange({ first: rows[next]!.id, count });
    }
    measure();
    if (!following?.current) refresh();
    node.addEventListener('scroll', refresh, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    for (const row of mounted) observer?.observe(row);
    return () => {
      node.removeEventListener('scroll', refresh);
      observer?.disconnect();
    };
  }, [viewport, following, rows, start, end, enabled]);

  return { feed, start, end, before, after };
}
