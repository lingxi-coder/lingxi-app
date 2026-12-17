import { useEffect, useId, useRef, type ReactElement, type ReactNode } from 'react';
import { datasetErrorText } from './dataset-errors.js';
import { useTeamsText } from './i18n.js';

export function Modal({ title, locked, onClose, children }: { title: string; locked?: boolean; onClose(): void; children: ReactNode }): ReactElement {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => { if (dialog?.open) dialog.close(); };
  }, []);
  return <dialog ref={ref} className="tw-dialog tw-dsw-dialog no-drag" aria-labelledby={heading}
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.defaultPrevented) return;
      if ((event.target as Element).closest('dialog') !== event.currentTarget) return;
      event.preventDefault();
      event.stopPropagation();
      if (!locked) event.currentTarget.close();
    }}
    onCancel={event => { if (locked) event.preventDefault(); }}
    onClose={event => { if (event.currentTarget === event.target) onClose(); }}>
    <div className="tw-dialog-panel">
      <h2 id={heading} className="tw-dialog-title">{title}</h2>
      {children}
    </div>
  </dialog>;
}

export function Confirm({ title, body, action, busy, error, message, danger, onConfirm, onClose, locale }: {
  title: string; body: string; action: string; busy: boolean; error?: string; /** Text for a failure that is not a Dataset code. */ message?: string; danger?: boolean; onConfirm(): void; onClose(): void; locale: string;
}): ReactElement {
  const t = useTeamsText(locale);
  return <Modal title={title} locked={busy} onClose={onClose}>
    <p>{body}</p>
    {(error || message) && <p role="alert" className="tw-error">{message ?? datasetErrorText(error!, locale)}</p>}
    <div className="tw-dialog-actions">
      <button type="button" disabled={busy} onClick={onClose}>{t('common_cancel')}</button>
      <button type="button" className={danger ? 'tw-danger-btn' : 'tw-primary'} disabled={busy} onClick={onConfirm}>{action}</button>
    </div>
  </Modal>;
}
