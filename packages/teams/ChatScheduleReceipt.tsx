import type { ReactElement } from 'react';
import { useTeamsText } from './i18n.js';
import { Icon } from './ui';

export function ChatScheduleReceipt({ locale, onOpen }: { locale: string; onOpen(): void }): ReactElement {
  const t = useTeamsText(locale);
  return <button type="button" className="tw-link" aria-haspopup="dialog" onClick={onOpen}>
    <Icon name="clock" size={14} />{t('teams_chat_schedule_open')}
  </button>;
}
