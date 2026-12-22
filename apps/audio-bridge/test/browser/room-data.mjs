import { hash } from '../../../firebase/src/shared-bots.mjs';

export async function createRoomData(db, separateOwner = false) {
  const teamId = 'test_team10',
    bot = 'voice_bot10',
    conversationId = 'test_call10',
    owner = { uid: separateOwner ? 'Reviewer' : 'Alice', generation: 1 };
  const members = ['Alice', 'Bob', 'Android', 'iOS'];
  const team = db.doc('teams/' + teamId),
    chat = team.collection('conversations').doc(conversationId);
  const auth = {
    action: 'hostRoom',
    teamId,
    sharedBotId: bot,
    deploymentId: 'test_deployment10',
    hostSession: 'v2_1_roomtest',
    hostId: 'test_host10',
    accountEpoch: 1,
  };
  const end = Date.now() + 300000;
  await team.set({ state: 'active' });
  const readers = [...new Set([...members, owner.uid])];
  for (const uid of readers) await team.collection('members').doc(uid).set({ uid, generation: 1, displayName: uid });
  await chat.set({
    kind: 'group',
    memberUids: readers,
    participants: [...members.map((u) => 'user:' + u), 'shared_bot:' + bot],
    autoReply: { targets: [bot], revision: 1, maxReplies: 1 },
  });
  await team
    .collection('sharedBots')
    .doc(bot)
    .set({
      name: 'Planner',
      grants: [],
      autoReply: { daily: 12 },
      identity: {
        schemaVersion: 1,
        teamId,
        sharedBotId: bot,
        state: 'published',
        revision: 1,
        maintainer: owner,
        activeDeploymentId: auth.deploymentId,
        usePolicy: { mode: 'all' },
      },
    });
  await team
    .collection('deployments')
    .doc(auth.deploymentId)
    .set({ ...auth, owner, revision: 1, hostGeneration: 1, enabled: true, ready: true, onlineUntil: end });
  await db
    .doc('botHostPresence/' + hash([owner.uid, auth.hostId]))
    .set({ session: auth.hostSession, generation: 1, until: end });
  return { teamId, bot, conversationId, owner, members, chat, auth };
}
