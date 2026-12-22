import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import type { TeamConnector } from '../../electron/src/main/teams/connector.js';
import { maintainVoiceHost } from '../../electron/src/main/teams/roomForward.js';
import { issueHostTicket, redeemHostTicket } from '../../firebase/src/voice-host.mjs';
import { installForwardedTeamBridge } from '../src/firebaseBridge.js';
import { issueRoomTicket } from '../../firebase/src/voice-rooms.mjs';
import { hash } from '../../firebase/src/shared-bots.mjs';

export async function exerciseHostedRoom(
  connector: TeamConnector,
  teamId: string,
  conversationId: string,
  bot: string,
  deployment: string,
  decide: (allow: boolean) => void,
  reviews: string[],
  said: string[],
) {
  assert.match(process.env.FIRESTORE_EMULATOR_HOST ?? '', /^127\.0\.0\.1:\d+$/);
  const firebase = createRequire(new URL('../../firebase/package.json', import.meta.url));
  const { initializeApp, deleteApp } = firebase('firebase-admin/app');
  const { getFirestore } = firebase('firebase-admin/firestore');
  const { WebSocket } = createRequire(new URL('../../../packages/bridge-client/package.json', import.meta.url))('ws');
  const app = initializeApp({ projectId: 'demo-lingxi-live-host' }, randomUUID());
  const db = getFirestore(app);
  const ingress = createServer();
  let retire = () => {};
  const server = createServer(),
    uid = 'human1',
    owner = { uid: 'owner', generation: 1 };
  let close = () => {},
    socket: any;
  const team = db.doc('teams/' + teamId),
    chat = team.collection('conversations').doc(conversationId);
  const until = async (fn: () => boolean) => {
    const deadline = Date.now() + 5000;
    while (!fn()) {
      if (Date.now() > deadline) throw Error('Waiting for ' + fn);
      await sleep(15);
    }
  };
  try {
    await team.set({ state: 'active' });
    for (const name of [uid, owner.uid])
      await team.collection('members').doc(name).set({ uid: name, generation: 1, displayName: name });
    await chat.set({
      kind: 'group',
      memberUids: [uid, owner.uid],
      participants: ['user:' + uid, 'shared_bot:' + bot],
      autoReply: { targets: [bot], revision: 1, maxReplies: 1 },
    });
    await team
      .collection('sharedBots')
      .doc(bot)
      .set({
        name: 'Planner',
        description: '',
        grants: [],
        autoReply: { daily: 2 },
        identity: {
          schemaVersion: 1,
          teamId,
          sharedBotId: bot,
          state: 'published',
          revision: 1,
          maintainer: owner,
          activeDeploymentId: deployment,
          usePolicy: { mode: 'all' },
        },
      });
    const untilTime = Date.now() + 60000;
    const session = 'v2_1_simulated';
    await team.collection('deployments').doc(deployment).set({
      owner,
      sharedBotId: bot,
      revision: 1,
      enabled: true,
      ready: true,
      hostId: 'fixture10',
      accountEpoch: 1,
      hostSession: session,
      hostGeneration: 1,
      onlineUntil: untilTime,
    });
    await db.doc('botHostPresence/' + hash([owner.uid, 'fixture10'])).set({ session, generation: 1, until: untilTime });
    ingress.listen(0, '127.0.0.1');
    await once(ingress, 'listening');
    const auth = {
      action: 'hostRoom',
      teamId,
      sharedBotId: bot,
      deploymentId: deployment,
      hostSession: session,
      hostId: 'fixture10',
      accountEpoch: 1,
    };
    const issue = (who: string, fields = auth) => issueHostTicket(db, who, fields, 'wss://host.invalid/relay');
    await assert.rejects(issue('human1'));
    await assert.rejects(issue(owner.uid, { ...auth, hostSession: 'v2_2_wrong' }));
    const probe = await issue(owner.uid);
    await assert.rejects(
      import('../../firebase/src/voice-rooms.mjs').then((m) => m.redeemRoomTicket(db, probe.ticket)),
    );
    await redeemHostTicket(db, probe.ticket);
    await assert.rejects(redeemHostTicket(db, probe.ticket));
    close = installForwardedTeamBridge(server, {
      hostServer: ingress,
      hostPath: '/relay',
      db,
      path: '/voice',
      origins: ['https://test.invalid'],
      mixer: process.env.LINGXI_TEST_MIXER!,

      recognizer: {
        async recognizeBotSegment(samples) {
          assert.equal(samples[0], 2100);
          return 'Synthetic question';
        },
      },
    });
    let registered = false;
    retire = maintainVoiceHost(
      { ...auth, revision: 1, generation: 1, ownerUid: owner.uid },
      {
        current: () => true,
        register: () => issue(owner.uid),
        connect: (url) => {
          assert.equal(url, 'wss://host.invalid/relay');
          const wire = new WebSocket('ws://127.0.0.1:' + (ingress.address() as { port: number }).port + '/relay', {
            origin: 'https://desktop.lingxi.invalid',
          });
          wire.on('message', (bytes: Buffer) => {
            if (JSON.parse(bytes.toString()).type === 'registered') registered = true;
          });
          return wire;
        },
        provider: (conversation) =>
          connector.roomProvider(teamId, conversation, async () => {
            throw Error('Raw input not allowed');
          }),
      },
    );
    await until(() => registered);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const token = await issueRoomTicket(
      db,
      uid,
      { action: 'joinRoom', teamId, conversationId, generation: 1 },
      'wss://room.invalid/voice',
    );
    socket = new WebSocket('ws://127.0.0.1:' + (server.address() as { port: number }).port + '/voice', {
      origin: 'https://test.invalid',
    });
    const send = (obj: object) => socket.send(JSON.stringify(obj));
    let ready = false,
      grant: any,
      heard = false,
      ended = false;
    socket.on('message', (bytes: Buffer, binary: boolean) => {
      if (binary) {
        if (bytes.some((n) => n !== 0)) heard = true;
        return;
      }
      const event = JSON.parse(bytes.toString());
      if (event.type === 'ready') send({ action: 'activate' });
      if (event.type === 'active') ready = true;
      if (event.type === 'state') grant = event.bots[0]?.consent;
      if (event.type === 'stopping') send({ action: 'released', captureClosed: true, playbackClosed: true });
      if (event.type === 'ended') ended = true;
    });
    await once(socket, 'open');
    send({ action: 'join', ticket: token.ticket });
    await until(() => ready);
    send({ action: 'invite', bot });
    await until(() => !!grant);
    send({ action: 'consent', bot, scope: 'text', version: grant.version, allow: true });
    await until(() => grant.listening);
    const say = () => {
      const pcm = Buffer.alloc(640);
      for (let i = 0; i < 320; i++) pcm.writeInt16LE(2100, i * 2);
      for (let i = 0; i < 6; i++) socket.send(pcm);
    };
    const before = reviews.length,
      spoken = said.length;
    decide(false);
    say();
    await until(() => reviews.length === before + 1);
    await sleep(150);
    assert.equal(heard, false);
    assert.equal(said.length, spoken);
    decide(true);
    say();
    await until(() => heard);
    assert.equal(said.length, spoken + 1);
    assert.equal(reviews.length, before + 2);
    send({ action: 'stop' });
    await until(() => ended);
    assert.equal((await chat.collection('messages').get()).size, 0);
  } finally {
    retire();
    ingress.close();
    socket?.terminate();
    await close();
    server.close();
    await db.terminate();
    await deleteApp(app);
  }
}
