import { tr } from '../i18n/locale';
import { useI18n } from '../i18n/useI18n';
import { desktopHost } from '../bridge/bridgeConnection';
import { turnFileState } from '../model/turnFileState';
import type { TurnFileState } from '@lingxi/bridge-client/protocol';
import type { GitScope } from '../../shared/git';
import { transcriptWindowRange } from './useTranscriptWindow';
import { memo, useLayoutEffect, useState, useEffect, useMemo, useRef, type CSSProperties } from 'react';
import type { TurnFileChange } from '../model/runItem';
import { useT } from '../theme/ThemeContext';
import { DiffView } from './DiffView';
import { Icon } from './Icon';
import { FileTypeIcon } from './FileTypeIcon';

export const TurnFileSummary = memo(function TurnFileSummary({ files, scope, running, revision, onReview }: {
  scope?: GitScope;
  running?: boolean;
  revision?: string;
  files: readonly TurnFileChange[];
  onReview?(path?: string): void;
}) {
  const t = useT();
  const { locale } = useI18n();
  const ids = useMemo(() => files.flatMap(file => file.toolIds ?? []), [files]);
  const snapshot = files.every(file => file.snapshot === files[0]?.snapshot && file.toolIds?.length)
    ? files[0]?.snapshot : undefined;
  const [result, setResult] = useState<TurnFileState>();
  const [busy, setBusy] = useState(false);
  const [slow, setSlow] = useState(false);
  const [failed, setFailed] = useState(false);
  const generation = useRef(0);
  const projectPath = scope?.projectPath;
  const sessionId = scope?.sessionId;
  const git = desktopHost()?.git;
  const action = result?.turnAction;
  const canRestore = git && projectPath && sessionId && snapshot && !running && !busy
    && (action === 'undo' || action === 'redo');
  useEffect(() => {
    const epoch = ++generation.current;
    setResult(undefined);
    setFailed(false);
    setBusy(false);
    if (git && projectPath && sessionId && snapshot && !running) {
      void turnFileState(git, { projectPath, sessionId }, { snapshot, ids }, revision)
        .then(state => { if (epoch === generation.current) setResult(state); });
    }
    return () => { generation.current++; };
  }, [git, projectPath, sessionId, snapshot, ids, running, revision]);
  useEffect(() => {
    if (!busy) { setSlow(false); return; }
    const timer = setTimeout(() => setSlow(true), 5000);
    return () => clearTimeout(timer);
  }, [busy]);
  async function restore() {
    if (!canRestore) return;
    const epoch = generation.current;
    setBusy(true);
    setFailed(false);
    const next = await turnFileState(git, { projectPath, sessionId }, { snapshot, ids }, revision, action);
    if (epoch !== generation.current) return;
    setResult(next);
    setFailed(next.turnAction === action || next.turnAction === 'conflict' || next.turnAction === 'unavailable');
    setBusy(false);
  }
  if (!files.length) return null;
  const additions = files.reduce((sum, file) => sum + file.additions, 0);
  const removals = files.reduce((sum, file) => sum + file.removals, 0);
  return <section className="turn-file-summary" aria-label={tr("desktop_ui_files_edited")} style={{
    '--files-border': t.border, '--files-surface': t.surface,
    '--files-text': t.text, '--files-muted': t.text3, '--files-add': t.ok,
    '--files-remove': t.danger,
  } as CSSProperties}>
    <header>
      <span className="turn-file-summary-icon" aria-hidden="true"><Icon name="compose" size={22} /></span>
      <div className="turn-file-summary-heading"><strong>{tr(files.length === 1 ? 'desktop_ui_edited_one' : 'desktop_ui_edited_count', files.length)}</strong><span className="turn-file-counts" aria-label={tr('desktop_ui_edit_counts', additions, removals)}>
        <span>+{additions.toLocaleString(locale)}</span><span>−{removals.toLocaleString(locale)}</span>
      </span></div>
      <button type="button" className="turn-file-undo" disabled={!canRestore}
        aria-busy={busy} title={action === 'unavailable' || !scope || !snapshot ? tr('desktop_ui_turn_unavailable') : undefined}
        onClick={restore}>
        <span aria-live="polite">{tr(busy && slow ? 'desktop_ui_turn_waiting' : action === 'redo' ? 'desktop_ui_turn_redo' : 'desktop_ui_turn_undo')}</span>
        <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path transform={action === 'redo' ? 'translate(20 0) scale(-1 1)' : undefined} d="M7 3 3 7l4 4M3 7h9a5 5 0 0 1 0 10H9" />
        </svg>
      </button>
      <button type="button" className="turn-file-review" aria-controls="runtime-inspector-panel" disabled={!onReview} onClick={() => onReview?.()}>{tr("desktop_ui_review")}</button>
    </header>
    {action === 'partial' && <div role="alert">
      {tr('desktop_ui_turn_partial')}
      {result?.paths?.map(path => <div key={path}><bdi>{path}</bdi></div>)}
    </div>}
    {failed && <div role="alert">{tr('desktop_ui_turn_failed')}</div>}
    <ul>
      {files.map(file => {
        const split = Math.max(file.path.lastIndexOf('/'), file.path.lastIndexOf('\\')) + 1;
        return <li key={file.path}>
          <FileTypeIcon path={file.path} />
          <button type="button" className="turn-file-path" title={file.path} onClick={() => onReview?.(file.path)} disabled={!onReview} aria-controls="runtime-inspector-panel">
            <bdi><span>{file.path.slice(0, split)}</span>{file.path.slice(split)}</bdi>
          </button>
          <span className="turn-file-counts" aria-label={tr('desktop_ui_edit_counts', file.additions, file.removals)}><span>+{file.additions}</span><span>−{file.removals}</span></span>
        </li>;
      })}
    </ul>
  </section>;
});

/** Historical tool diffs stay tied to this turn, including untracked files. */
export function TurnFileReview({ files, path }: { files: readonly TurnFileChange[]; path?: string }) {
  const t = useT();
  useI18n();
  const root = useRef<HTMLElement>(null);
  const edits = useMemo(() => files.filter(file => !path || file.path === path).flatMap(file =>
    Array.from({ length: Math.max(1, file.diffs.length) }, (_, index) => {
      const diff = file.diffs[index];
      // Count the file heading once. Actual heights include wrapped paths and hunk breaks.
      const estimate = (index ? 0 : 64) + (diff ? 30 + Math.min(420, 10 + 18 * diff.rows.length) : 0);
      return { file, key: JSON.stringify([file.path, index]), index, diff, estimate, position: { top: 0, left: 0, width: 0 } };
    })), [files, path]);
  const [viewport, setViewport] = useState({ top: 0, height: 720 });
  const [heights, setHeights] = useState(() => new Map<string, number>());
  const offsets = useMemo(() => {
    const result = [0];
    for (const edit of edits) result.push(result[result.length - 1]! + (heights.get(edit.key) ?? edit.estimate));
    return result;
  }, [edits, heights]);
  const { start, end } = transcriptWindowRange(offsets, viewport.top, viewport.height, 2);
  useLayoutEffect(() => {
    const node = root.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const height = node.clientHeight;
      const top = node.scrollTop;
      setViewport(previous => previous.top === top && previous.height === height ? previous : { top, height });
      let next: Map<string, number> | undefined;
      for (const child of node.querySelectorAll<HTMLElement>('[data-turn-edit]')) {
        const key = child.dataset.turnEdit!;
        const actual = child.getBoundingClientRect().height;
        if (actual && heights.get(key) !== actual) (next ??= new Map(heights)).set(key, actual);
      }
      if (next) setHeights(next);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    for (const child of node.querySelectorAll<HTMLElement>('[data-turn-edit]')) observer.observe(child);
    measure();
    return () => observer.disconnect();
  }, [start, end, heights, edits]);
  return <section ref={root} className="turn-file-diffs" aria-label={tr("desktop_ui_file_changes")}
    onScroll={event => setViewport({ top: event.currentTarget.scrollTop, height: event.currentTarget.clientHeight })}
    style={{ color: t.text, '--files-muted': t.text3 } as CSSProperties}>
    {start > 0 && <div aria-hidden style={{ height: offsets[start] }} />}
    {edits.slice(start, end).map(({ file, key, index, diff, position }) => <div key={key} data-turn-edit={key} style={{ display: 'flow-root' }}>
      {index === 0 && <>
      <h3><bdi>{file.path}</bdi></h3>
      <p>+{file.additions} / −{file.removals}</p>
      {file.diffs.length > 1 && <p>{tr('desktop_ui_edits', file.diffs.length)}</p>}
      </>}
      {diff && <DiffView diff={diff} position={position} />}
    </div>)}
    {end < edits.length && <div aria-hidden style={{ height: offsets[edits.length]! - offsets[end]! }} />}
  </section>;
}
