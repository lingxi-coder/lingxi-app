import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { issueRoomTicket, redeemRoomTicket, watchRoomAuthority } from '../../firebase/src/voice-rooms.mjs';
import { hash } from '../../firebase/src/shared-bots.mjs';

const fromFirebase = createRequire(new URL('../../firebase/package.json', import.meta.url));
const { initializeApp, deleteApp } = fromFirebase('firebase-admin/app');
const { getFirestore } = fromFirebase('firebase-admin/firestore');
const local = /^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '');
const until = async (check: () => boolean) => {
  const limit = Date.now() + 6000;
  while (!check()) {
    if (Date.now() > limit) throw Error('Timed out: ' + check.toString());
    await sleep(10);
  }
};
test(
  'live membership, publication authorization and single-use admission',
  { skip: !local, timeout: 45000 },
  async (t) => {
    const app = initializeApp({ projectId: 'demo-lingxi-room' }, 'team-voice-' + randomUUID());
    t.after(async()=>{await getFirestore(app).terminate();await deleteApp(app);});
    const db = getFirestore(app),
      teamId = 'team_' + randomUUID(),
      conversationId = 'channel_6',
      bot = 'bot_one_6';
    const team = db.doc('teams/' + teamId),
      chat = team.collection('conversations').doc(conversationId);
    const active = ['alice', 'bob', 'carol', 'manager'];
    const members = team.collection('members');
    await team.set({ state: 'active' });
    for (const uid of active) await members.doc(uid).set({ uid, generation: 1, displayName: uid, role: 'member' });
    await chat.set({
      kind: 'channel',
      memberUids: active,
      participants: [...active.filter((uid) => uid !== 'carol').map((uid) => 'user:' + uid), 'shared_bot:' + bot],
      channelMemberGenerations: Object.fromEntries(active.map((uid) => ['user:' + uid, 2])),
      channelGrants: { 'user:manager': { generation: 1, duties: ['manageBots'] } },
      autoReply: { targets: [bot], maxReplies: 1, revision: 1 },
    });
    await team
      .collection('sharedBots')
      .doc(bot)
      .set({
        grants: [],
        autoReply: { daily: 3 },
        name: 'Planner',
        description: '',
        identity: {
          schemaVersion: 1,
          teamId,
          sharedBotId: bot,
          state: 'published',
          revision: 1,
          maintainer: { uid: 'carol', generation: 1 },
          activeDeploymentId: 'deployment_1',
          usePolicy: { mode: 'all' },
        },
      });
    const session = 'v2_1_test',
      now = Date.now();
    await team
      .collection('deployments')
      .doc('deployment_1')
      .set({
        hostId: 'test_host',
        accountEpoch: 1,
        hostSession: session,
        hostGeneration: 1,
        owner: { uid: 'carol', generation: 1 },
        sharedBotId: bot,
        revision: 1,
        ready: true,
        enabled: true,
        onlineUntil: now + 90000,
      });
    await db.doc('botHostPresence/' + hash(['carol', 'test_host'])).set({ generation: 1, session, until: now + 90000 });
    // Advance committed state just as a round is redeeming its permission.
    // A no-op observer deliberately leaves the in-flight signal intact.
    const publication = team.collection('deployments').doc('deployment_1');
    const aliceScope = { uid: 'alice', teamId, conversationId, generation: 1, channelGeneration: 2 };
    const audience = [aliceScope, { ...aliceScope, uid: 'bob' }];
    for (const [ref, field, earlier] of [
      [chat, 'autoReply.revision', 1],
      [publication, 'accountEpoch', 1],
      [members.doc('bob'), 'generation', 1],
    ] as const)
      for (const stage of ['bid', 'permit']) {
        let raced = false;
        const racingDb = {
          collection: db.collection.bind(db),
          doc: db.doc.bind(db),
          async runTransaction(callback: unknown, options: unknown) {
            await ref.update({ [field]: earlier + 1 });
            raced = true;
            return db.runTransaction(callback, options);
          },
        };
        const observer = await watchRoomAuthority(
          racingDb,
          aliceScope,
          { subscribe: () => () => {}, destination: () => 'active', permit: () => true },
          () => {},
          () => assert.fail('authority unexpectedly lost'),
          () => undefined,
        );
        try {
          const signal = new AbortController().signal;
          const permit =
            stage === 'bid'
              ? await observer.host.mayBid(bot, aliceScope, signal, audience)
              : await observer.host.permit(bot, aliceScope, randomUUID(), false, signal, audience);
          assert.equal(raced, true, field);
          assert.equal(permit, false, field);
          assert.equal((await team.collection('requestQuotas').get()).size, 0);
        } finally {
          observer.close();
          await ref.update({ [field]: earlier });
        }
      }
    // A team-wide host notification or an unrelated member must not cancel
    // this channel's approval. Its own host epoch or roster still must.
    let notify = () => {};
    let epoch = 'host-a';
    let invalidations = 0;
    const observer = await watchRoomAuthority(
      db,
      aliceScope,
      {
        subscribe(changed: () => void) {
          notify = changed;
          return () => {};
        },
        destination: () => epoch,
      },
      () => {
        invalidations++;
      },
      () => assert.fail('authority unexpectedly lost'),
      () => undefined,
    );
    try {
      notify();
      await members.doc('outside').set({ uid: 'outside', generation: 1, displayName: 'outside', role: 'member' });
      await until(() => observer.host.mentionsPerson('@outside'));
      assert.equal(invalidations, 0);
      epoch = 'host-b';
      notify();
      assert.equal(invalidations, 1);
      await members.doc('bob').update({ generation: 2 });
      await until(() => invalidations === 2);
      assert.equal(observer.host.current(audience[1]!), false);
      const canBid = () => observer.host.mayBid(bot, aliceScope, new AbortController().signal, [aliceScope]);
      assert.equal(await canBid(), true);
      const day = new Date().toISOString().slice(0, 10);
      const quota = team.collection('requestQuotas').doc(hash([day, 'auto', bot]));
      await quota.set({ used: 3, day, limit: 3 });
      assert.equal(await canBid(), false);
      await quota.delete();
      // A human-only channel must not disclose transcripts to a Bot, even
      // if threaded replies are open and the Bot is an auto-reply target.
      const posting = {
        mode: 'chat',
        senders: 'selected',
        replies: 'all',
        selected: active.map((uid) => 'user:' + uid),
      };
      await chat.update({ posting });
      await until(() => observer.host.bots().length === 0);
      assert.equal(observer.host.current(aliceScope), true);
      assert.equal(observer.host.canInvite('alice', bot), false);
      assert.equal(await canBid(), false);
      assert.equal(
        await observer.host.permit(bot, aliceScope, randomUUID(), false, new AbortController().signal, [aliceScope]),
        false,
      );
      assert.equal((await team.collection('requestQuotas').get()).size, 0);
      await chat.update({ 'posting.selected': [...posting.selected, 'shared_bot:' + bot] });
      await until(() => observer.host.bots().length === 1);
      assert.equal(await canBid(), true);
      await chat.update({ memberUids: active.filter((uid) => uid !== 'carol') });
      await until(() => observer.host.bots().length === 0);
      assert.equal(observer.host.addressees()[0]?.name, 'Planner');
      assert.equal(await canBid(), false);
    } finally {
      observer.close();
      await members.doc('bob').update({ generation: 1 });
      await members.doc('outside').delete();
      await chat.update({
        memberUids: active,
        posting: { mode: 'chat', senders: 'all', selected: [], replies: 'all' },
      });
    }
    const join = { action: 'joinRoom', teamId, conversationId, generation: 1, channelGeneration: 2 };
    const ticket = async (uid: string, body = join) =>
      (await issueRoomTicket(db, uid, body, 'wss://test.invalid/voice')).ticket;
    await assert.rejects(ticket('stranger'));
    await assert.rejects(ticket('carol')); // The reviewer is a reader, not a participant.
    await assert.rejects(ticket('alice', { ...join, channelGeneration: 1 }));

    const onceToken=await ticket('alice');
    assert.equal((await redeemRoomTicket(db,onceToken)).uid,'alice');
    await assert.rejects(redeemRoomTicket(db,onceToken));
  },
);
