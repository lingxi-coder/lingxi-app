import { addressedBots } from '../../firebase/src/bot-address.mjs';
import { bidTiers, optionalReplyTargets, rankReplyBids } from '../../firebase/src/bot-reply-policy.mjs';

/** One live bid round. Authenticated adapters supply a current conversation
 * snapshot and recheck membership, per-Bot consent, deployment, grants and
 * daily allowance via eligible(). Results authorize neither work nor speech.
 * A winner must still acquire a run permit and satisfy the approval gate. */
export function callRound({ conversation, bots, utteranceId, text, mentionsPeople, eligible }) {
  const targets = optionalReplyTargets(conversation, { asked: false, mentionsPeople, mediaOnly: false });
  const addressed = addressedBots(bots, { text });
  const candidates = targets.filter(id => eligible(id) && (!addressed.length || addressed.includes(id)));
  const bids = new Map();
  let closed = false;
  return {
    candidates: candidates.map(id => ({ id, addressed: addressed.includes(id) })),
    submit(id, verdict) {
      if (closed || !candidates.includes(id) || !eligible(id) || bids.has(id) || typeof verdict?.hold !== 'boolean') return false;
      const { tier, score = 0 } = verdict.bid ?? {};
      if (!bidTiers.includes(tier) || !Number.isFinite(score) || score < 0 || score > 1 || (tier === 'addressed') !== addressed.includes(id)) return false;
      bids.set(id, { taskId: JSON.stringify([utteranceId, id]), tier, score, id, hold: verdict.hold });
      return true;
    },
    settle() {
      if (closed) return [];
      closed = true;
      const limit = addressed.length ? candidates.length : conversation.autoReply?.maxReplies ?? 1;
      if (!Number.isSafeInteger(limit) || limit <= 0) return [];
      return rankReplyBids([...bids.values()].filter(bid => eligible(bid.id)))
        .slice(0, limit).map(({ id, hold }) => ({ id, hold }));
    },
  };
}
