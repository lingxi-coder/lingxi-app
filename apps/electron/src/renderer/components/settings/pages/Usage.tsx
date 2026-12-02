import { useCallback, type CSSProperties } from 'react';
import '../../../../../../../packages/usage/usage.css';
import { UsageDashboard } from '../../../../../../../packages/usage/UsageDashboard';
import { useAccountState } from '../../../bridge/useAccountState';
import { useI18n } from '../../../i18n/useI18n';
import { useT } from '../../../theme/ThemeContext';
import type { PageContentProps } from '../SettingsScreen';

export function Usage({ bridge }: PageContentProps) {
  const { locale } = useI18n(),
    theme = useT();
  const uid = useAccountState().state?.user?.uid;
  const read = bridge.providerAccounts?.usage,
    sync = bridge.providerAccounts?.syncUsage;
  const load = useCallback(async () => {
    if (!read) throw new Error('Usage unavailable');
    return read();
  }, [read]);
  const style = {
    '--ink': theme.text,
    '--ink-2': theme.text3,
    '--surface': theme.windowBg,
    '--surface-2': theme.surfaceHover,
    '--line': theme.border,
    '--danger': theme.danger,
    containerType: 'inline-size',
    containerName: 'usage-pane',
  } as CSSProperties;
  return (
    <div style={style}>
      <UsageDashboard
        key={uid ?? ''}
        source="desktop"
        locale={locale}
        load={load}
        query={bridge.providerAccounts?.queryUsage}
        sync={uid && sync ? () => sync(uid) : undefined}
      />
    </div>
  );
}
