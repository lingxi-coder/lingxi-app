import { tr } from '../i18n/locale';
import { useI18n } from '../i18n/useI18n';
import type { GitScope, GitResult } from '../../shared/git';
import { memo, useState, useEffect, useMemo, useRef, type CSSProperties } from 'react';
import type { TurnFileChange } from '../model/runItem';
import { useT } from '../theme/ThemeContext';
import { DiffView } from './DiffView';
import { Icon } from './Icon';
import { FileTypeIcon } from './FileTypeIcon';

export const TurnFileSummary = memo(function TurnFileSummary({ files, scope, running, onReview }: {
  scope?: GitScope;
  running?: boolean;
  files: readonly TurnFileChange[];
  onReview?(path?: string): void;
}) {
  const t = useT();
  const { locale } = useI18n();
  const ids = useMemo(() => files.flatMap(file => file.toolIds ?? []), [files]);
  const snapshot = files.every(file => file.snapshot === files[0]?.snapshot && file.toolIds?.length)
    ? files[0]?.snapshot : undefined;
  const [result, setResult] = useState<GitResult>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const generation = useRef(0);
  const projectPath = scope?.projectPath;
  const sessionId = scope?.sessionId;
  const action = result?.turnAction;
  useEffect(() => {
    const epoch = ++generation.current;
    setResult(undefined);
    setFailed(false);
    setBusy(false);
    if (projectPath && sessionId && snapshot && ids.length) {
      window.lingxi?.git?.request({ projectPath, sessionId }, { kind: 'turnFiles', snapshot, action: 'state', ids })
        .then(state => { if (epoch === generation.current) setResult(state); })
        .catch(() => { if (epoch === generation.current) setResult({ turnAction: 'unavailable' }); });
    }
    return () => { generation.current++; };
  }, [projectPath, sessionId, snapshot, ids]);
  async function restore() {
    if (!projectPath || !sessionId || !snapshot || !window.lingxi?.git || busy || running ||
      (action !== 'undo' && action !== 'redo')) return;
    const epoch = generation.current;
    setBusy(true);
    setFailed(false);
    try {
      const next = await window.lingxi.git.request({ projectPath, sessionId }, { kind: 'turnFiles', snapshot, action, ids });
      if (epoch !== generation.current) return;
      if (next.turnAction !== 'conflict') setResult(next);
      setFailed(next.turnAction === 'conflict' || next.turnAction === 'unavailable');
    } catch {
      if (epoch === generation.current) setFailed(true);
    } finally {
      if (epoch === generation.current) setBusy(false);
    }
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
      <button type="button" className="turn-file-undo" disabled={running || busy || (action !== 'undo' && action !== 'redo')}
        aria-busy={busy} title={action === 'unavailable' || !scope || !snapshot ? tr('desktop_ui_turn_unavailable') : undefined}
        onClick={restore}>
        <span aria-live="polite">{tr(action === 'redo' ? 'desktop_ui_turn_redo' : 'desktop_ui_turn_undo')}</span>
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
  const selected = path ? files.filter(file => file.path === path) : files;
  return <section className="turn-file-diffs" aria-label={tr("desktop_ui_file_changes")} style={{ color: t.text, '--files-muted': t.text3 } as CSSProperties}>
    {selected.map(file => <div key={file.path}>
      <h3><bdi>{file.path}</bdi></h3>
      <p>+{file.additions} / −{file.removals}</p>
      {file.diffs.length > 1 && <p>{tr('desktop_ui_edits', file.diffs.length)}</p>}
      {file.diffs.map((diff, index) => <DiffView key={index} diff={diff} />)}
    </div>)}
  </section>;
}
