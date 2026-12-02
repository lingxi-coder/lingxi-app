import { lazy, type ComponentType } from 'react';
import { useTeamsText } from '../../../../packages/teams/i18n';

/** Handle a failed chunk request without replacing navigation or an open conversation. */
export function lazyWorkspace<Props>(
  load: () => Promise<{ default: ComponentType<Props> }>,
  onFailure: ComponentType<NoInfer<Props>>,
) {
  return lazy<ComponentType<Props>>(() => load().catch(() => ({ default: onFailure })));
}

export function WorkspaceLoadFailure({ locale }: { locale: string }) {
  const t = useTeamsText(locale);
  return <div className="teams-web-note" role="alert">
    <p>{t('friends_error_network')}</p>
    <button type="button" className="button secondary" onClick={() => location.reload()}>{t('common_retry')}</button>
  </div>;
}
