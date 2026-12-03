import { createHash } from 'node:crypto';
import { LingxiDataError } from './data-error.mjs';
import { requireChannelGeneration } from './team-duties.mjs';

function fail(status, code) { throw new LingxiDataError(status, code); }

export function checkDatasetChannelIntent(thread, uid, { channelGeneration, channelMode }) {
  requireChannelGeneration(thread, uid, channelGeneration, fail);
  if (thread.kind === 'channel') {
    if (channelMode !== (thread.posting?.mode ?? 'chat')) fail(409, 'CHANNEL_MODE_CHANGED');
  } else if (channelMode !== undefined) fail(400, 'INVALID_INPUT');
}

// Confirm the audience of the message inside its write transaction. Core enables
// Dataset grants after delivery. Product-hosted Pages are activated atomically here.
export async function confirmShareDelivery(tx, team, thread, input, uid, share) {
  const ref = share.reference;
  if (ref.kind !== 'pageVersion') checkDatasetChannelIntent(thread, uid, input);
  const grantPath = ref.kind === 'pageVersion'
    ? `datasetPages/${ref.page}/versions/${ref.version}`
    : `datasetV2/${ref.dataset}/grants/${share.grant}`;
  const grantRef = team.firestore.doc(grantPath);
  const grant = (await tx.get(grantRef)).data();
  const matches = ref.kind === 'pageVersion'
    ? grant?.uid === uid && grant.grant === share.grant && grant.title === input.text
    : grant?.issuer === uid && grant.textDigest === createHash('sha256').update(input.text).digest('base64url');
  if (!matches || !['pending', 'active'].includes(grant.status) ||
      grant.destination.team !== input.teamId || grant.destination.conversation !== input.conversationId ||
      grant.message !== input.messageId) {
    fail(409, 'DATA_SHARE_CHANGED');
  }
  const recipients = Object.keys(grant.audience);
  if (recipients.length !== thread.memberUids.length || !recipients.every(id => thread.memberUids.includes(id))) fail(409, 'DATA_SHARE_CHANGED');
  const members = await tx.getAll(...recipients.map(id => team.collection('members').doc(id)));
  if (members.some(member => !member.exists || member.data().generation !== grant.audience[member.id])) fail(409, 'DATA_SHARE_CHANGED');
  if (ref.kind === 'pageVersion' && grant.status === 'pending') return () => tx.update(grantRef, { status: 'active' });
}
