import { useEffect, useState, type ComponentType } from 'react';
import { useTeamsText } from './i18n.js';

/** Retry failed chunk requests locally, without unmounting the transcript or composer. */
export function lazyDataset<Props extends { locale: string; onClose?: () => void }>(load: () => Promise<ComponentType<Props>>) {
  let loaded: ComponentType<Props> | undefined;
  let pending: Promise<ComponentType<Props>> | undefined;
  function resolve() {
    return pending ??= load().then(view => loaded = view, error => { pending = undefined; throw error; });
  }
  return function DatasetContent(props: Props) {
    const t = useTeamsText(props.locale);
    const [View, setView] = useState(() => loaded);
    const [failed, setFailed] = useState(false);
    useEffect(() => {
      if (View || failed) return;
      let active = true;
      void resolve().then(view => { if (active) setView(() => view); }, () => { if (active) setFailed(true); });
      return () => { active = false; };
    }, [View, failed]);
    if (View) return <View {...props} />;
    if (!failed) return <span role="status">{t('teams_loading')}</span>;
    return <span role="alert">{t('friends_error_network')}
      <button type="button" onClick={() => setFailed(false)}>{t('common_retry')}</button>
      {props.onClose && <button type="button" onClick={props.onClose}>{t('common_close')}</button>}
    </span>;
  };
}
