import { createHash } from 'node:crypto';

// Pure rules shared between durable Teams messages and the in-memory bridge.
// Callers must check consent, identity, quota, grants and deployment separately.
export function optionalReplyTargets(conversation, { asked, mentionsPeople, mediaOnly }) {
  const settings = conversation.autoReply;
  if (mediaOnly || asked || (mentionsPeople && (settings?.humanMentions ?? 'quiet') === 'quiet')
      || !['group', 'channel'].includes(conversation.kind)) return [];
  return (settings?.targets ?? []).filter(id => conversation.participants.includes(`shared_bot:${id}`)
    && (!conversation.executionPolicy || conversation.executionPolicy.targets.includes(id)));
}

export const bidTiers = ['addressed', 'rule', 'run', 'may_decline', 'decline'];
const rank = tier => bidTiers.length - bidTiers.indexOf(tier);
const order = taskId => createHash('sha256').update(taskId).digest('hex');
export function rankReplyBids(present) {
  return present.filter(bid => bidTiers.includes(bid.tier) && bid.tier !== 'decline')
    .sort((a, b) => rank(b.tier) - rank(a.tier) || b.score - a.score || order(a.taskId).localeCompare(order(b.taskId)));
}
