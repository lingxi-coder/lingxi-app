import { tr } from '../i18n/locale';
import { useI18n } from '../i18n/useI18n';
import { useT } from '../theme/ThemeContext';
import type { SessionRuntimeStatus } from '../bridge/bridgeTypes';

export function sessionNeedsInput(status?: Pick<SessionRuntimeStatus, 'pendingInteractions' | 'pendingAskUserQuestions'>): boolean {
  return (status?.pendingInteractions ?? 0) > 0 || (status?.pendingAskUserQuestions ?? 0) > 0;
}

export function NeedsInputBadge() {
  const t = useT();
  useI18n();
  return <span className="session-needs-input" role="status" style={{
    flexShrink: 0, padding: '0.125em 0.72em', borderRadius: 999,
    background: t.dark ? '#19365c' : '#d9e5fb', color: t.dark ? '#8ab6ff' : '#005bbb',
    fontSize: 'var(--ui-caption-size)', lineHeight: 1.45, fontWeight: 500, whiteSpace: 'nowrap',
  }}>{tr("desktop_ui_needs_input")}</span>;
}
