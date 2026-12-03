import { createHash } from 'node:crypto';
import { digest, millis } from './inbox-model.mjs';
import { invitationId, markNotificationSeen, notifications, runNotificationTransaction } from './notifications.mjs';
import { batchDocumentReads } from './firestore-document-reads.mjs';

import { hasTeamDuty } from './team-duties.mjs';
export const pairKey = (a, b) => createHash('sha256').update((a < b ? [a, b] : [b, a]).join('|')).digest('hex');

export async function offerHasAuthority(tx, db, uid, offerId, offer) {
  if (!offer || offer.teamId !== offerId || typeof offer.fromUid !== 'string' ||
      !offer.fromUid || offer.fromUid.includes('/') || offer.fromUid === uid) return false;
  const team = db.doc(`teams/${offerId}`), from = offer.fromUid;
  const [teamDoc, sender, recipient, friendship, fromBlock, toBlock] = await tx.getAll(
    team, team.collection('members').doc(from), team.collection('members').doc(uid),
    db.doc(`friendships/${pairKey(uid, from)}`), db.doc(`users/${from}/blocks/${uid}`), db.doc(`users/${uid}/blocks/${from}`));
  return teamDoc.data()?.state === 'active' && !['pair', 'service'].includes(teamDoc.data().kind) &&
    hasTeamDuty(sender.data(), 'manageInvites') && (offer.fromGeneration === undefined || sender.data().generation === offer.fromGeneration) &&
    !recipient.exists && friendship.data()?.state === 'friends' &&
    (offer.friendshipTeamId === undefined || friendship.data().teamId === offer.friendshipTeamId) &&
    !fromBlock.exists && !toBlock.exists;
}

export async function pendingInvitationOffer(tx, db, uid, event, now) {
  if (event.result !== 'pending' || typeof event.offerId !== 'string' || !event.offerId || event.offerId.includes('/') ||
      typeof event.offerVersion !== 'string' || !event.offerVersion) return null;
  const offer = (await tx.get(db.doc(`users/${uid}/teamOffers/${event.offerId}`))).data();
  if (offer?.version !== event.offerVersion || !(millis(offer.expiresAt) > now)) return null;
  return await offerHasAuthority(tx, db, uid, event.offerId, offer) ? offer : null;
}

export async function prepareOfferResolution(tx, offer, now, result, reader = tx) {
  const account = offer.ref.parent.parent, version = offer.data()?.version;
  const notice = version ? await reader.get(notifications(account).doc(invitationId(account, offer.id, version))) : null;
  return () => {
    if (notice?.data()?.result === 'pending') markNotificationSeen(tx, account, notice, now, result);
    if (offer.exists) tx.delete(offer.ref);
  };
}

export async function retireRemovedInvitation(db, uid, offerId, version, now) {
  const account = db.doc(`users/${uid}`);
  return runNotificationTransaction(db, async tx => {
    const [offer, notice] = await tx.getAll(account.collection('teamOffers').doc(offerId),
      notifications(account).doc(invitationId(account, offerId, version)));
    if (offer.data()?.version !== version && notice.data()?.result === 'pending')
      markNotificationSeen(tx, account, notice, now, 'unavailable');
  });
}

export const invitationSweepIndexes = [
  { collectionGroup: 'teamOffers', queryScope: 'COLLECTION_GROUP', fields: [
    { fieldPath: 'teamId', order: 'ASCENDING' }, { fieldPath: 'fromUid', order: 'ASCENDING' }
  ] }
];

const offerSweepPageSize = 16;

export async function enqueueInvitationSweep(enqueue, { teamId, senderUid, eventId, after }) {
  const payload = { type: 'invitationAuthoritySweep', teamId, eventId, ...(senderUid ? { senderUid } : {}), ...(after ? { after } : {}) };
  await enqueue(payload, digest('invitationAuthoritySweep', eventId, after ?? ''));
}

export async function reconcileInvitationOfferPage(db, enqueue, sweep, now) {
  let query = db.collectionGroup('teamOffers').where('teamId', '==', sweep.teamId);
  if (sweep.senderUid) query = query.where('fromUid', '==', sweep.senderUid);
  query = query.orderBy('__name__');
  if (sweep.after) query = query.startAfter(db.doc(sweep.after));
  const page = await runNotificationTransaction(db, async tx => {
    const page = await tx.get(query.limit(offerSweepPageSize));
    const reader = batchDocumentReads(tx);
    const resolutions = await Promise.all(page.docs.map(async current => {
      const offer = current.data();
      if (await offerHasAuthority(reader, db, current.ref.parent.parent.id, current.id, offer)) return null;
      return prepareOfferResolution(tx, current, now, 'unavailable', reader);
    }));
    for (const resolve of resolutions) resolve?.();
    return page;
  });
  if (page.size === offerSweepPageSize) await enqueueInvitationSweep(enqueue, { ...sweep, after: page.docs.at(-1).ref.path });
}
