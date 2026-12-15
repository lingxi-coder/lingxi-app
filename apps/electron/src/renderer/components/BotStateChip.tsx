import type { BotActivity } from '../bridge/botSession';
import { tr } from '../i18n/locale';

export function activityLabel(activity: BotActivity): string {
  return activity === 'working' ? tr('bots_state_working') : activity === 'waiting' ? tr('bots_state_waiting') : tr('bots_state_idle');
}

export function BotStateChip({ activity }: { activity: BotActivity }) {
  return <span className="bots-state bot-card-status" data-state={activity}>{activityLabel(activity)}</span>;
}
