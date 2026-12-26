import { useId } from 'react';
import type { PendingMessagePriority } from '../../../shared/settings.js';
import { useI18n } from '../../i18n/useI18n';
import type { UseBridge } from '../../bridge/bridgeTypes';
import { Icon } from '../Icon';
import { ProvenanceBadge } from './rows';
import './ToolsAgent.css';

const PRIORITIES = [
  { value: 'now', label: 'Now', icon: 'bolt', description: 'desktop_pending_now' },
  { value: 'next', label: 'Next', icon: 'tasks', description: 'desktop_pending_next' },
  { value: 'later', label: 'Later', icon: 'clock', description: 'desktop_pending_later' },
] as const satisfies readonly { value: PendingMessagePriority; label: string; icon: string; description: string }[];

// Device preferences stay available independently of the session and its settings snapshot.
export function PendingMessages({ bridge }: { bridge: UseBridge }) {
  const { tr } = useI18n();
  const groupId = useId();
  const priority = bridge.bootstrap?.settings?.pendingMessagePriority ?? 'later';

  return (
    <section className="pending-settings">
      <h2 className="tools-heading">{tr('desktop_pending_messages')} <ProvenanceBadge destination="device" /></h2>
      <div className="settings-card pending-priorities" role="radiogroup" aria-describedby={groupId}
        aria-label={`${tr('desktop_pending_messages')} · ${tr('desktop_pending_priority')}`}>
        {PRIORITIES.map(({ value, label, icon, description }) => (
          <label key={value} className="pending-priority">
            <input type="radio" name={groupId} value={value} checked={priority === value}
              onChange={() => void bridge.setPendingMessagePriority(value)} />
            <span className="pending-priority-name" lang="en"><Icon name={icon} size={17} stroke={1.8} />{label}</span>
            <span className="pending-detail">{tr(description)}</span>
            <span aria-hidden="true" className="pending-check"><Icon name="check" size={13} stroke={3} /></span>
          </label>
        ))}
      </div>
      <p id={groupId} className="pending-note">{tr('desktop_pending_description')}</p>
    </section>
  );
}
