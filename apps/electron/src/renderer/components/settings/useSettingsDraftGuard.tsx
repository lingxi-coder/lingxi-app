import { tr } from '../../i18n/locale';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useT } from '../../theme/ThemeContext';
import type { PageContentProps } from './SettingsScreen';

export function SettingsDiscardDialog({ onKeepEditing, onDiscard, switching = false }: {
  onKeepEditing(): void; onDiscard(): void; switching?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const keepEditing = useRef<HTMLButtonElement>(null);
  const id = useId();
  const t = useT();
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    keepEditing.current?.focus({ preventScroll: true });
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} className="settings-discard-dialog" role="alertdialog" aria-modal="true"
    aria-labelledby={`${id}-title`} aria-describedby={`${id}-message`}
    style={{ background: t.surface, color: t.text, borderColor: t.border }}
    onCancel={event => { event.preventDefault(); onKeepEditing(); }}>
    <h2 id={`${id}-title`}>{tr('desktop_shell_unsaved_title')}</h2>
    <p id={`${id}-message`} style={{ color: t.text2 }}>{tr('desktop_shell_unsaved_question')}</p>
    <footer>
      <button type="button" style={{ color: t.danger, borderColor: t.border }} onClick={onDiscard}>
        {tr(switching ? 'desktop_shell_discard_switch' : 'desktop_shell_discard_leave')}
      </button>
      <button type="button" ref={keepEditing} onClick={onKeepEditing}>{tr('desktop_shell_continue_editing')}</button>
    </footer>
  </dialog>;
}

/** The settings shell delegates close/navigation to the current draft owner. */
export function useSettingsDraftGuard(props: Pick<PageContentProps, 'onClose' | 'onNavigate' | 'onRegisterCloseRequest' | 'onRegisterNavigationRequest'>, dirty: boolean, guardNavigation = false) {
  const [pending, setPending] = useState<(() => void) | null>(null);
  const current = useRef({ props, dirty }); current.current = { props, dirty };
  useEffect(() => {
    const request = (action: () => void) => { if (current.current.dirty) setPending(() => action); else action(); };
    props.onRegisterCloseRequest?.(() => request(() => current.current.props.onClose()));
    if (guardNavigation) props.onRegisterNavigationRequest?.((pageId, pluginId) => request(() => current.current.props.onNavigate(pageId, pluginId)));
    return () => { props.onRegisterCloseRequest?.(null); if (guardNavigation) props.onRegisterNavigationRequest?.(null); };
  }, [props.onRegisterCloseRequest, props.onRegisterNavigationRequest, guardNavigation]);
  return pending ? <SettingsDiscardDialog onKeepEditing={() => setPending(null)}
    onDiscard={() => { setPending(null); pending(); }} /> : null;
}
