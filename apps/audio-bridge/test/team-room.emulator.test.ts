import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { defaultAutoReply } from '../../electron/src/main/bots/store.js';
import { installFirebaseBridge } from '../src/firebaseBridge.js';
import { issueRoomTicket, redeemRoomTicket, watchRoomAuthority } from '../../firebase/src/voice-rooms.mjs';
import { hash } from '../../firebase/src/shared-bots.mjs';
import { voiceSeat } from '../../firebase/src/voice-seat.mjs';

const fromFirebase = createRequire(new URL('../../firebase/package.json', import.meta.url));
const { WebSocket } = createRequire(new URL('../../../packages/bridge-client/package.json', import.meta.url))('ws');
const { initializeApp, deleteApp } = fromFirebase('firebase-admin/app');
const { getFirestore } = fromFirebase('firebase-admin/firestore');
const local = /^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '') && !!process.env.LINGXI_TEST_MIXER;
const until = async (check: () => boolean) => {
  const limit = Date.now() + 6000;
  while (!check()) {
    if (Date.now() > limit) throw Error('Timed out: ' + check.toString());
    await sleep(10);
  }
};
test(
  'authenticated room, native mix-minus, consent, review, revocation and live membership',
  { skip: !local, timeout: 45000 },
  async (t) => {
    const app = initializeApp({ projectId: 'demo-lingxi-room' }, 'team-voice-' + randomUUID());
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
    let recognized = 0,
      originals = 0,
      permitted = 0,
      speech = 0,
      hold = false,
      allow = false,
      slow = false;
    let resume = () => {};
    const server = createServer();
    const bridge = installFirebaseBridge(server, {
      db,
      mixer: process.env.LINGXI_TEST_MIXER!,
      origins: ['https://test.invalid'],
      path: '/voice',
      provider: () => ({
        subscribe: () => () => {},
        destination: () => 'mock-host-v1',
        store: {
          get(instanceId: string) {
            assert.equal(instanceId, 'local_planner');
            return { autoReply: { ...defaultAutoReply(), approval: 'always', keywords: ['schedule'] } };
          },
        },
        binding: () => ({ instanceId: 'local_planner', eligible: true }),
        async transcribe() {
          recognized++;
          if (slow)
            await new Promise<void>((r) => {
              resume = r;
            });
          return 'schedule a review';
        },
        original(_id, pcm) {
          assert.equal(pcm[0], 2200);
          originals++;
        },
        async permit(_id, _who, _turn, review) {
          hold = review;
          permitted++;
          return allow;
        },
        async speak() {
          speech++;
          return new Int16Array(48000).fill(1357);
        },
      }),
    });
    const sockets: any[] = [];
    t.after(async () => {
      for (const s of sockets) s.terminate();
      await bridge();
      server.close();
      await db.terminate();
      await deleteApp(app);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    const join = { action: 'joinRoom', teamId, conversationId, generation: 1, channelGeneration: 2 };
    const ticket = async (uid: string, body = join) =>
      (await issueRoomTicket(db, uid, body, 'wss://test.invalid/voice')).ticket;
    await assert.rejects(ticket('stranger'));
    await assert.rejects(ticket('carol')); // The reviewer is a reader, not a participant.
    await assert.rejects(ticket('alice', { ...join, channelGeneration: 1 }));
    async function enter(uid: string, cancel = false) {
      const token = await ticket(uid);
      const ws = new WebSocket('ws://127.0.0.1:' + port + '/voice', { origin: 'https://test.invalid' });
      sockets.push(ws);
      let offer: any;
      let state: any = {},
        denied = 0,
        ready = false,
        stopping = false,
        ended = false,
        cut = 0,
        proof = '';
      const heard = new Set<number>();
      const send = (v: object) => ws.send(JSON.stringify(v));
      ws.on('message', (data: Buffer, binary: boolean) => {
        if (binary) {
          heard.add(data.readInt16LE(0));
          return;
        }
        const m = JSON.parse(data.toString());
        if (m.type === 'state') state = m;
        if (m.type === 'offer') offer = m;
        if (m.type === 'withdrawn') offer = undefined;
        if (m.type === 'denied') denied++;
        if (m.type === 'ready') {
          ready = true;
          proof = m.proof;
        }
        if (m.type === 'cut') cut++;
        if (m.type === 'stopping') stopping = true;
        if (m.type === 'ended') ended = true;
      });
      await once(ws, 'open');
      send({ action: 'join', ticket: token });
      await until(() => ready);
      if (cancel) {
        ws.close();
        await once(ws, 'close');
        const until = Date.now() + 3000;
        while (!(await voiceSeat(db, uid, { action: 'inspect' })).available) {
          if (Date.now() > until) throw Error('Seat leaked after cancelled admission');
          await sleep(20);
        }
      } else send({ action: 'activate' });
      await assert.rejects(redeemRoomTicket(db, token));
      return {
        send,
        heard,
        async unplug() {
          ws.terminate();
          await once(ws, 'close');
          return proof;
        },
        get denied() {
          return denied;
        },
        get grant() {
          return state.bots?.[0]?.consent;
        },
        get offer() {
          return offer;
        },
        get stopped() {
          return stopping;
        },
        get cut() {
          return cut;
        },
        burst() {
          for (let i = 0; i < 18; i++) ws.send(Buffer.alloc(640));
        },
        async say() {
          const audio = Buffer.alloc(640);
          for (let i = 0; i < 320; i++) audio.writeInt16LE(2200, i * 2);
          for (let i = 0; i < 5; i++) ws.send(audio);
          await sleep(540);
        },
        consent(scope = 'text', approve = true) {
          send({ action: 'consent', scope, version: state.bots[0].consent.version, allow: approve, bot });
        },
        async finish() {
          if (!stopping) send({ action: 'stop' });
          await until(() => stopping);
          send({ action: 'released', captureClosed: true, playbackClosed: true });
          await until(() => ended);
        },
      };
    }
    await enter('alice', true);
    const old = await enter('alice');
    old.send({ action: 'mute', muted: true });
    const candidate = async () => {
      const ws = new WebSocket('ws://127.0.0.1:' + port + '/voice', { origin: 'https://test.invalid' });
      sockets.push(ws);
      const messages: any[] = [];
      ws.on('message', (data: Buffer, binary: boolean) =>
        messages.push(binary ? 'audio' : JSON.parse(data.toString())),
      );
      const send = (body: object) => ws.send(JSON.stringify(body));
      await once(ws, 'open');
      send({ action: 'join', ticket: await ticket('alice'), platform: 'Android' });
      await until(() => messages.some((m) => m.type === 'occupied'));
      send({ action: 'take' });
      await until(() => !!old.offer);
      return { ws, send, messages };
    };
    const cancelled = await candidate();
    const stale = old.offer.request;
    cancelled.ws.close();
    await until(() => !old.offer);
    const next = await candidate();
    old.send({ action: 'transfer', request: stale });
    await until(() => old.denied === 1);
    assert.equal(old.stopped, false);
    old.send({ action: 'transfer', request: old.offer.request });
    await until(() => old.stopped);
    old.send({ action: 'released', captureClosed: true, playbackClosed: false });
    await sleep(100);
    assert.ok(!next.messages.some((m) => m === 'audio' || m.type === 'ready' || m.type === 'state'));
    await old.finish();
    await until(() => next.messages.some((m) => m.type === 'ready' && m.muted));
    assert.ok((await voiceSeat(db, 'alice', { action: 'inspect' })).busy);
    next.send({ action: 'activate' });
    await until(() => next.messages.includes('audio'));
    next.send({ action: 'stop' });
    await until(() => next.messages.some((m) => m.type === 'stopping'));
    next.send({ action: 'released', captureClosed: true, playbackClosed: true });
    await until(() => next.messages.some((m) => m.type === 'ended'));
    const alice = await enter('alice'),
      bob = await enter('bob');
    assert.ok((await voiceSeat(db, 'alice', { action: 'inspect' })).busy);
    alice.burst();
    alice.send({ action: 'invite', bot });
    await until(() => !!bob.grant);
    bob.send({ action: 'remove', bot });
    await until(() => bob.denied === 1);
    alice.consent();
    await until(() => alice.grant.agreed === 1);
    await alice.say();
    await until(() => bob.heard.has(2200));
    assert.deepEqual(
      { alice: [...alice.heard].filter(Boolean), bob: [...bob.heard].filter(Boolean), closed: bob.stopped },
      { alice: [], bob: [2200], closed: false },
    );
    assert.equal(recognized, 0);
    bob.consent();
    await until(() => alice.grant.listening);
    await alice.say();
    await until(() => permitted === 1);
    assert.ok(hold);
    assert.equal(speech, 0);
    assert.equal(originals, 0);
    allow = true;
    alice.consent('raw');
    await until(() => alice.grant.rawMine);
    await alice.say();
    await until(() => speech === 1);
    assert.equal(originals, 0);
    await until(() => bob.heard.has(1357));
    const cuts = bob.cut;
    bob.send({ action: 'interrupt' });
    await until(() => bob.cut > cuts);
    bob.consent('raw');
    await until(() => bob.grant.raw);
    await alice.say();
    // Raw delivery precedes the asynchronous decision transaction. Wait
    // for this approved turn before revoking, which cancels in-flight work.
    await until(() => originals === 1 && speech === 2);
    bob.consent('raw', false);
    await until(() => !alice.grant.raw);
    // All three model invocations count, including the held draft.
    const quota = (await team.collection('requestQuotas').get()).docs[0]!;
    assert.equal((await quota.ref.get()).data()?.used, 3);
    await alice.say();
    await until(() => recognized === 4);
    await sleep(100);
    assert.equal(speech, 2);
    assert.equal(permitted, 3);
    slow = true;
    await alice.say();
    await until(() => recognized === 5);
    const before = speech;
    bob.consent('text', false);
    await until(() => !alice.grant.listening);
    resume();
    await sleep(80);
    assert.equal(speech, before);
    assert.equal(originals, 1);
    alice.consent();
    bob.consent();
    await until(() => alice.grant.listening);
    const manager = await enter('manager');
    await until(() => alice.grant.total === 3);
    assert.equal(alice.grant.agreed, 0);
    manager.send({ action: 'remove', bot });
    await until(() => !alice.grant);
    alice.send({ action: 'invite', bot });
    await until(() => !!bob.grant && !!alice.grant && !!manager.grant);
    alice.consent();
    bob.consent();
    manager.consent();
    await until(() => alice.grant.listening);
    const beforeRetire = recognized;
    await db.doc('botHostPresence/' + hash(['carol', 'test_host'])).update({ generation: 2, session: 'v2_2_test' });
    await until(() => !alice.grant);
    await alice.say();
    assert.equal(recognized, beforeRetire);
    await members.doc('bob').update({ generation: 2 });
    await until(() => bob.stopped);
    bob.send({ action: 'released', captureClosed: true, playbackClosed: false });
    await sleep(75);
    assert.ok((await voiceSeat(db, 'bob', { action: 'inspect' })).busy);
    await bob.finish();
    await manager.finish();
    await alice.finish();
    assert.ok((await voiceSeat(db, 'alice', { action: 'inspect' })).available);
    await chat.update({ participants: [...active.map((uid) => 'user:' + uid), 'shared_bot:' + bot] });
    const lost = await enter('carol');
    const proof = await lost.unplug();
    async function returnReceipt(token: string, playbackClosed: boolean) {
      const ws = new WebSocket('ws://127.0.0.1:' + port + '/voice', { origin: 'https://test.invalid' });
      sockets.push(ws);
      let seen = '';
      ws.on('message', (bytes: Buffer) => {
        seen = JSON.parse(bytes.toString()).type;
      });
      await once(ws, 'open');
      ws.send(JSON.stringify({ action: 'finish', proof: token, captureClosed: true, playbackClosed }));
      await once(ws, 'close');
      return seen;
    }
    assert.equal(await returnReceipt(randomUUID(), true), '');
    assert.equal(await returnReceipt(proof, false), '');
    assert.ok((await voiceSeat(db, 'carol', { action: 'inspect' })).busy);
    assert.equal(await returnReceipt(proof, true), 'ended');
    assert.ok((await voiceSeat(db, 'carol', { action: 'inspect' })).available);
    assert.equal(await returnReceipt(proof, true), 'ended');
    const closing = await enter('alice');
    const unconfirmed = await enter('manager');
    const drained = bridge();
    await until(() => closing.stopped && unconfirmed.stopped);
    closing.send({ action: 'released', captureClosed: false, playbackClosed: true });
    await sleep(60);
    assert.ok((await voiceSeat(db, 'alice', { action: 'inspect' })).busy);
    await closing.finish();
    await unconfirmed.unplug();
    await drained;
    assert.ok((await voiceSeat(db, 'alice', { action: 'inspect' })).available);
    assert.ok((await voiceSeat(db, 'manager', { action: 'inspect' })).busy);
    assert.equal((await chat.collection('messages').get()).size, 0);
  },
);
