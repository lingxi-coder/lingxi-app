import type { DatasetToolProposal, DatasetTurn, DatasetTurnRequest } from './client';
import { errorText } from './errors';

interface DatasetTurnControlsProps {
  zh: boolean;
  id: string;
  busy: boolean;
  progress?: { turn?: DatasetTurn; error?: string };
  onRequest(request: DatasetTurnRequest): void;
}

function proposalTitle({ name, arguments: args }: DatasetToolProposal, zh: boolean): string {
  if (name === 'dataset_create') return zh ? '创建数据集' : 'Create Dataset';
  return args.action === 'patch' ? (zh ? '修改记录' : 'Change record') : (zh ? '写入记录' : 'Write record');
}

/** What the write changes: the dataset, the record and the fields, not the whole call. */
function proposalBody({ name, arguments: args }: DatasetToolProposal): unknown {
  if (name === 'dataset_create') return args;
  return { dataset: args.dataset, record: args.record, ...(args.action === 'patch' ? { changes: args.changes } : { value: args.value }) };
}

export function DatasetTurnControls({ zh, id, busy, progress, onRequest }: DatasetTurnControlsProps) {
  const t = (en: string, cn: string): string => zh ? cn : en;
  const turn = progress?.turn;
  const approval = turn?.state === 'approval' ? turn : undefined;
  return <div className="agent-dataset-controls">
    <p role="status">{approval ? t('Review the proposed data changes.', '请检查待批准的数据修改。')
      : busy ? '' : t('Dataset turn can be resumed.', '可以继续上次的数据操作。')}</p>
    {progress?.error ? <p role="alert">{errorText(progress.error, zh)}</p> : null}
    {approval ? <>
      <ul className="agent-dataset-actions">
        {approval.calls.map(call => <li key={call.id}>
          <strong>{proposalTitle(call, zh)}</strong>
          <pre>{JSON.stringify(proposalBody(call), null, 2)}</pre>
        </li>)}
      </ul>
      <div className="agent-dataset-buttons">
        <button type="button" className="chat-button" disabled={busy}
          onClick={() => onRequest({ action: 'approve', id, approval: approval.approval })}>{t('Approve', '批准')}</button>
        <button type="button" className="chat-button chat-button-quiet" disabled={busy}
          onClick={() => onRequest({ action: 'deny', id, approval: approval.approval })}>{t('Deny', '拒绝')}</button>
      </div>
    </> : <div className="agent-dataset-buttons">
      <button type="button" className="chat-button" disabled={busy}
        onClick={() => onRequest({ action: 'get', id })}>{t('Resume', '继续')}</button>
      <button type="button" className="chat-button chat-button-quiet" disabled={busy || turn?.state === 'executing'}
        onClick={() => onRequest({ action: 'cancel', id })}>{t('Cancel', '取消')}</button>
    </div>}
  </div>;
}
