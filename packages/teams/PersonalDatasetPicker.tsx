import { useId, useRef, useState } from 'react';
import type { TeamsApi } from './index.js';
import type { ResourceRef } from './dataset-resource.js';
import { codeOf, datasetRequest } from './dataset-workspace-model.js';
import { messageErrorText } from './errors.js';
import { useTeamsText } from './i18n.js';

type DatasetRef = Extract<ResourceRef, { kind: 'dataset' }>;
type Discovery = { resources: { reference: ResourceRef; via?: string | null }[]; cursor: string | null };

export function PersonalDatasetPicker({ api, locale, disabled, onPick }: {
  api: Pick<TeamsApi, 'datasets'>; locale: string; disabled?: boolean; onPick(reference: DatasetRef): void;
}) {
  const t = useTeamsText(locale);
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const sequence = useRef(0);
  const [items, setItems] = useState<DatasetRef[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function list(after?: string): Promise<void> {
    if (!api.datasets) return;
    const current = ++sequence.current;
    if (!after) { setItems([]); setCursor(null); }
    setBusy(true);
    setError('');
    try {
      const result = await api.datasets<Discovery>(datasetRequest('', 'discover', { scope: { kind: 'mine' }, ...(after ? { after } : {}) }));
      if (sequence.current !== current) return;
      const personal = result.resources.flatMap(({ reference, via }) => reference.kind === 'dataset' && !via ? [reference] : []);
      setItems(previous => after ? [...previous, ...personal] : personal);
      setCursor(result.cursor);
    } catch (failure) {
      if (sequence.current === current) setError(codeOf(failure));
    } finally {
      if (sequence.current === current) setBusy(false);
    }
  }

  return <>
    <button type="button" className="tw-link" disabled={disabled} onClick={() => { dialog.current?.showModal(); void list(); }}>
      {t('tw_dataset_add')}
    </button>
    <dialog ref={dialog} className="tw-dialog tw-data-record" aria-labelledby={heading} onClose={() => { ++sequence.current; }}>
      <div className="tw-dialog-panel">
        <h2 id={heading} className="tw-dialog-title">{t('tw_dataset_mine')}</h2>
        {error && <p role="alert">{messageErrorText(error, locale)}</p>}
        {!busy && !items.length && !error && <p>{t('tw_dataset_empty')}</p>}
        <ul>{items.map(reference => <li key={reference.dataset}>
          <button type="button" className="tw-link" onClick={() => { onPick(reference); dialog.current?.close(); }}>{reference.dataset}</button>
        </li>)}</ul>
        {cursor && <button type="button" className="tw-link" disabled={busy} onClick={() => void list(cursor)}>{t('tw_dataset_more')}</button>}
        <form method="dialog"><button type="submit" className="tw-btn">{t('common_close')}</button></form>
      </div>
    </dialog>
  </>;
}
