import { createHash } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { FriendsStore, pairTeamId } from './friends.mjs';
import { writeHandleGrams } from './friend-handle-index.mjs';
import { HostedBotServices } from './hosted-bot-service.mjs';
import { SharedBotsStore } from './shared-bots.mjs';
import { TeamsStore } from './teams.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const pageSize = 50;

// A full page asks the scheduler for another pass. All processed records
// cease matching the query, so an interrupted page needs no cursor.
async function page(query, process) {
  const result = await query.limit(pageSize).get();
  for (const doc of result.docs) await process(doc);
  return result.size === pageSize;
}

async function removePush(db, uid) {
  await db.doc('pushSelfLimits/' + hash(uid)).delete();
  return page(db.collection('pushInstallations').where('uid', '==', uid), doc => db.runTransaction(async tx => {
    // The device may already belong to another signed-in user.
    const device = (await tx.get(doc.ref)).data();
    if (device?.uid !== uid) return;
    if (device.registrationHash) {
      const ref = db.collection('pushRegistrationClaims').doc(device.registrationHash);
      if ((await tx.get(ref)).get('installationId') === doc.id) tx.delete(ref);
    }
    tx.delete(doc.ref);
  }));
}

async function removeProfile(db, uid) {
  const profile = db.doc('profiles/' + uid);
  await db.runTransaction(async tx => {
    const before = (await tx.get(profile)).data();
    if (!before) return;
    if (before.handleLower) {
      const handle = db.collection('handles').doc(before.handleLower);
      if ((await tx.get(handle)).get('uid') === uid) {
        writeHandleGrams(db, tx, uid, before.handleLower);
        tx.delete(handle);
      }
    }
    tx.delete(profile);
  });
  // Includes revoked codes from prior rotations.
  return page(db.collection('friendCodes').where('uid', '==', uid), doc =>
    doc.ref.delete({ lastUpdateTime: doc.updateTime }));
}

async function removeFriendships(db, uid) {
  const store = new FriendsStore(db);
  return page(db.collection('friendships').where('uids', 'array-contains', uid), doc => db.runTransaction(async tx => {
    const relation = (await tx.get(doc.ref)).data();
    if (!relation?.uids.includes(uid)) return;
    const peer = relation.uids.find(id => id !== uid);
    if (!peer || relation.uids.length !== 2 || store.pairRef(uid, peer).id !== doc.id)
      throw Error('Inconsistent friendship');
    const tie = await store.tie(tx, uid, peer, relation);
    if (tie.team?.exists && tie.team.get('kind') !== 'pair') throw Error('Inconsistent pair team');
    // The usual sever() queues destruction of the pair's shared pages.
    // Close access here but leave those pages intact for the content review.
    if (tie.team?.get('state') === 'active') {
      if (tie.team.id !== pairTeamId(uid, peer, relation.epoch)) throw Error('Unexpected pair');
      const now = new Date();
      tx.update(tie.team.ref, { state: 'deleted', memberCount: 0, deletedAt: now, updatedAt: now });
      for (const member of [uid, peer]) tx.delete(tie.team.ref.collection('members').doc(member));
    }
    for (const offer of tie.offers) tx.delete(offer.ref);
    tx.delete(store.friendRef(uid, peer));
    tx.delete(store.friendRef(peer, uid));
    tx.delete(doc.ref);
  }));
}

async function removeServices(db, uid) {
  const store = new HostedBotServices(db);
  const published = await store.activePublications(uid).get();
  for (const doc of published.docs) {
    await store.execute({ uid }, { action: 'withdrawService', serviceId: doc.id });
  }
  return page(db.collection('serviceUsers/' + uid + '/entered'), doc => db.runTransaction(async tx => {
    const root = db.collection('services').doc(doc.id);
    const [service, member] = await tx.getAll(root, root.collection('members').doc(uid));
    if (service.get('publisher') === uid) throw Error('Inconsistent service membership');
    if (member.exists) await store.revoke(tx, root, [member]);
    else tx.delete(doc.ref);
  }));
}

async function expireDraftUploads(team, uid) {
  return page(team.collection('uploads').where('openBy', '==', uid), doc => {
    if (doc.get('uploader.uid') !== uid || !['uploading', 'verified'].includes(doc.get('state')))
      throw Error('Inconsistent draft upload');
    // The existing byte-bounded upload sweeper reclaims the parts.
    return doc.ref.update({ state: 'cancelled', expiresAt: Date.now(), openBy: FieldValue.delete() },
      { lastUpdateTime: doc.updateTime });
  });
}

async function removeMemberships(db, uid) {
  const teams = new TeamsStore(db), bots = new SharedBotsStore(db);
  const memberships = await db.collection('users/' + uid + '/teams').get();
  const owners = [];
  for (const entry of memberships.docs) {
    const team = teams.team(entry.id), member = team.collection('members').doc(uid);
    if (await expireDraftUploads(team, uid)) return { more: true };
    const botsByUser = team.collection('sharedBots').where('identity.maintainer.uid', '==', uid)
      .where('identity.state', '==', 'published');
    const more = await page(botsByUser, doc => db.runTransaction(async tx => {
      const bot = (await tx.get(doc.ref)).data();
      if (bot?.identity.maintainer.uid === uid && bot.identity.state === 'published')
        await bots.pausePublication(tx, team, doc.ref, bot, Date.now());
    }));
    if (more) return { more: true };
    const invites = team.collection('invites').where('createdBy', '==', uid).where('revoked', '==', false);
    if (await page(invites, doc => doc.ref.update({ revoked: true }, { lastUpdateTime: doc.updateTime })))
      return { more: true };
    const current = await member.get();
    if (!current.exists) {
      await entry.ref.delete({ lastUpdateTime: entry.updateTime });
    } else if (current.get('role') === 'owner') {
      // No implicit elevation, transfer of someone else's data, or deletion
      // of an apparently empty team. Retain its index for an authorized handover.
      owners.push(entry.id);
      if (current.get('displayName') !== 'Deleted account')
        await member.update({ displayName: 'Deleted account' }, { lastUpdateTime: current.updateTime });
    } else {
      await teams.execute({ uid }, { action: 'leave', teamId: entry.id, generation: current.get('generation') });
    }
  }
  return { more: false, owners };
}

async function unlinkReports(db, uid, name, field) {
  return page(db.collection(name).where(field, '==', uid), doc =>
    doc.ref.update({ [field]: FieldValue.delete() }, { lastUpdateTime: doc.updateTime }));
}

export async function cleanupAccount(db, pushDb, uid) {
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(uid)) throw Error('Invalid account key');
  if (await removePush(pushDb, uid) || await removeProfile(db, uid)) return { more: true };
  for (const bucket of ['lookup', 'request', 'handleSearch']) await db.doc('friendLimits/' + hash(bucket + ':' + uid)).delete();
  for (const root of ['voiceAuthorities', 'teamPresence', 'llmVault', 'datasetAgentUsers'])
    await db.recursiveDelete(db.collection(root).doc(uid));
  if (await removeFriendships(db, uid) || await removeServices(db, uid)
      || await unlinkReports(db, uid, 'safetyReports', 'reporterUid')
      || await unlinkReports(db, uid, 'serviceReports', 'reporter')) return { more: true };

  const result = await removeMemberships(db, uid);
  if (result.more) return result;
  await db.recursiveDelete(db.collection('serviceUsers').doc(uid));
  const account = db.collection('users').doc(uid);
  if (result.owners.length) {
    for (const child of await account.listCollections())
      if (child.id !== 'teams') await db.recursiveDelete(child);
    await account.delete();
  } else await db.recursiveDelete(account);
  return result;
}
