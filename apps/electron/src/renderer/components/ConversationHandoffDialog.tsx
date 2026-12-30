import { useLayoutEffect, useRef, useState } from 'react';
import { tr } from '../i18n/locale';
import { DesktopDialog, DesktopDialogActions, DesktopDialogButton } from './DesktopDialog';

export function ConversationHandoffDialog({ title, projects, onClose, onConfirm }: {
  title: string;
  projects: string[];
  onClose(): void;
  onConfirm(project: string | null): void;
}) {
  const [project, setProject] = useState('');
  const dialog = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLSelectElement>(null);
  const unavailable = project !== '' && !projects.includes(project);
  useLayoutEffect(() => {
    const opener = document.activeElement;
    const panel = dialog.current;
    panel?.setAttribute('aria-modal', 'true');
    picker.current?.focus();
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected &&
        (panel?.contains(document.activeElement) || document.activeElement === document.body)) opener.focus();
    };
  }, []);
  return <DesktopDialog ref={dialog} title={title} ariaLabel={title} icon="branch"
    summary={tr('desktop_handoff_hint')} onEscape={onClose}
    onKeyDown={event => {
      if (event.key !== 'Tab') return;
      const last = dialog.current?.querySelectorAll<HTMLButtonElement>('button:enabled');
      const end = last?.[last.length - 1];
      if (!end) return;
      if (event.shiftKey && document.activeElement === picker.current) { event.preventDefault(); end.focus(); }
      else if (!event.shiftKey && document.activeElement === end) { event.preventDefault(); picker.current?.focus(); }
    }}>
    <form data-handoff-dialog style={{ display: 'grid', gap: 16 }} onSubmit={event => {
      event.preventDefault();
      if (!unavailable) onConfirm(project || null);
    }}>
      <label style={{ display: 'grid', gap: 7, color: 'var(--dialog-text-2)', fontSize: 13 }}>
        {tr('desktop_handoff_project')}
        <select ref={picker} className="desktop-dialog-name" data-handoff-project value={project}
          onChange={event => setProject(event.currentTarget.value)}>
          <option value="">{tr('desktop_chat_no_project')}</option>
          {unavailable && <option value={project} disabled>{project}</option>}
          {projects.map(path => <option key={path} value={path}>{path}</option>)}
        </select>
      </label>
      {unavailable && <div role="alert">{tr('desktop_handoff_invalid_project')}</div>}
      <DesktopDialogActions>
        <DesktopDialogButton variant="cancel" onClick={onClose}>{tr('common_cancel')}</DesktopDialogButton>
        <DesktopDialogButton variant="primary" type="submit" data-handoff-confirm disabled={unavailable}>{tr('desktop_handoff_prepare')}</DesktopDialogButton>
      </DesktopDialogActions>
    </form>
  </DesktopDialog>;
}
