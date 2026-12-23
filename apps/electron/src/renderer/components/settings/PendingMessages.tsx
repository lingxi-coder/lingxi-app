import { useId, type CSSProperties } from 'react';
import type { PendingMessagePriority } from '../../../shared/settings.js';
import { useI18n } from '../../i18n/useI18n';
import { useT } from '../../theme/ThemeContext';
import type { UseBridge } from '../../bridge/bridgeTypes';
import { ProvenanceBadge } from './rows';
import './ToolsAgent.css';

const PRIORITIES = [
  { value: 'now', label: 'Now', description: 'desktop_pending_now' },
  { value: 'next', label: 'Next', description: 'desktop_pending_next' },
  { value: 'later', label: 'Later', description: 'desktop_pending_later' },
] as const satisfies readonly { value: PendingMessagePriority; label: string; description: string }[];

// Device preferences stay available independently of the session and its settings snapshot.
export function PendingMessages({ bridge }: { bridge: UseBridge }) {
  const { tr } = useI18n();
  const t = useT();
  const groupId = useId();
  const priority = bridge.bootstrap?.settings?.pendingMessagePriority ?? 'later';

  return (
    <section className="pending-settings" style={{
      '--pending-muted': t.text3, '--pending-selected-text': t.text2,
      '--pending-active': t.accent2, '--pending-selection': t.accentBg,
      '--pending-control': t.surfaceHover, '--pending-divider': t.border,
    } as CSSProperties}>
      <h2 className="tools-heading">{tr('desktop_pending_messages')} <ProvenanceBadge destination="device" /></h2>
      <div className="settings-card pending-card" style={{ background: t.surface }}>
        <div className="pending-priorities" role="radiogroup" aria-describedby={groupId}
          aria-label={`${tr('desktop_pending_messages')} · ${tr('desktop_pending_priority')}`}>
          {PRIORITIES.map(({ value, label, description }) => (
            <label key={value} className="pending-priority">
              <input type="radio" name={groupId} value={value} checked={priority === value}
                onChange={() => void bridge.setPendingMessagePriority(value)} />
              <span className="pending-priority-name" lang="en">{label}</span>
              <span className="pending-detail">{tr(description)}</span>
            </label>
          ))}
        </div>
        <p id={groupId} className="pending-note">{tr('desktop_pending_description')}</p>
      </div>
    </section>
  );
}
