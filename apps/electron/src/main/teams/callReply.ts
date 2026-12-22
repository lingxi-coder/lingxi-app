import { bidOf, needsReplyApproval, triageReply, type TriageInput } from './replyTriage.js';
import type { BotAutoReply } from '../bots/store.js';

/** The host owns the published binding. Both chat and a call resolve its
 * current preferences from the same Bot record at the time of the bid. */
export function readReplySettings(store:{get(id:string):{autoReply:BotAutoReply}}, instanceId:string) {
  try {
    const settings=store.get(instanceId).autoReply;
    if (settings) return settings;
  } catch { /* an unavailable record grants nothing */ }
  throw new Error('TEAM_BOT_POLICY_UNAVAILABLE');
}

/** Supplied by the trusted host, after team admission and a consent check.
 * This is a bid, never permission to start work, speak or consume quota. */
export interface CallCandidate {
  bot: TriageInput['bot'];
  settings: BotAutoReply;
  conversation: TriageInput['conversation'];
  addressed: boolean;
  eligible: boolean;
  lastReplyAt?: number;
  decision?: TriageInput['decision'];
}

/** Keep live utterances off the durable message/worker path. Only the same
 * in-memory policy evaluator used for text gets a view of this utterance.
 * The host may supply a Decision service only if covered by the grant. */
export async function callBid(candidate: CallCandidate, speaker: { uid: string; displayName: string },
  text: string, at: number, signal: AbortSignal) {
  if (!candidate.eligible || signal.aborted || !text.trim()) return;
  const { bot, conversation, addressed, settings, decision, lastReplyAt } = candidate;
  const messages: TriageInput['messages'][number][] = [];
  if (lastReplyAt !== undefined) messages.push({
    messageId: 'last', changeId: 'last', seq: 1, changeSeq: 1, createdAt: lastReplyAt,
    author: { kind: 'shared_bot', sharedBotId: bot.sharedBotId, displayName: bot.name }, text: '',
  });
  messages.push({ messageId: 'live', changeId: 'live', seq: 2, changeSeq: 2, createdAt: at,
    author: { kind: 'user', uid: speaker.uid, displayName: speaker.displayName }, text });
  const verdict = await triageReply({ bot, conversation, settings, addressed, decision, signal, messages, messageId: 'live' });
  if (signal.aborted) return;
  const bid = bidOf(verdict);
  return { bid, hold: needsReplyApproval(settings.approval, bid.tier === 'may_decline') };
}
