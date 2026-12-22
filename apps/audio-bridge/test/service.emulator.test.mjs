import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { installVoiceRelay } from '../src/hostRelay.ts';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createRoomData } from './browser/room-data.mjs';
import { connectTestHost } from './browser/host-fixture.mjs';
import { defaultNativeAudioSnapshot } from '../../electron/src/shared/nativeAudio.ts';
import { issueRoomTicket } from '../../firebase/src/voice-rooms.mjs';
import { issueHostTicket } from '../../firebase/src/voice-host.mjs';
import { voiceSeat } from '../../firebase/src/voice-seat.mjs';
import { serviceConfig } from '../src/service.ts';

const fromFirebase = createRequire(new URL('../../firebase/package.json', import.meta.url));
const { initializeApp, deleteApp } = fromFirebase('firebase-admin/app');
const { getFirestore } = fromFirebase('firebase-admin/firestore');
const { WebSocket } = createRequire(new URL('../../../packages/bridge-client/package.json', import.meta.url))('ws');
const local = /^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '') && !!process.env.LINGXI_TEST_MIXER;
const modelId = 'sherpa.zipformer-zh-14m-mobile';
const origin = 'https://meeting.invalid';
const projectId = 'demo-voice-start';
const until = async (check) => {
  const end = performance.now() + 8000;
  while (!check()) {
    if (performance.now() >= end) throw Error('Timeout: ' + check);
    await sleep(10);
  }
};

test('service requires a separate local ingress, explicit origins and an offline ASR model', () => {
  const env = {
    GCLOUD_PROJECT: projectId,
    FIRESTORE_EMULATOR_HOST: '127.0.0.1:9080',
    LINGXI_ROOM_PORT: '9010',
    LINGXI_HOST_PORT: '9011',
    LINGXI_ROOM_WEB_ORIGINS: origin,
    LINGXI_ROOM_ASR_MODEL: modelId,
    LINGXI_ROOM_DATA: tmpdir(),
    LINGXI_AUDIO_HELPER_BIN: process.execPath,
    LINGXI_ROOM_MIXER: process.execPath,
  };
  assert.ok(serviceConfig(env).origins.includes('https://ios.lingxi.invalid'));
  for (const invalid of [
    { LINGXI_HOST_PORT: '9010' },
    { LINGXI_ROOM_PORT: '-1' },
    { LINGXI_ROOM_MIXER: './mixer' },
    { LINGXI_ROOM_ASR_MODEL: 'cloud' },
    { GCLOUD_PROJECT: 'prod' },
    { FIRESTORE_EMULATOR_HOST: undefined },
    { FIRESTORE_EMULATOR_HOST: 'other.invalid:1234' },
    ...[
      'http://meeting.invalid',
      'https://*.invalid',
      'https://user@meeting.invalid',
      'https://meeting.invalid/a',
      '',
    ].map((LINGXI_ROOM_WEB_ORIGINS) => ({ LINGXI_ROOM_WEB_ORIGINS })),
  ])
    assert.throws(() => serviceConfig({ ...env, ...invalid }));
});

test('a blocked cancellation closes the authenticated host channel', { skip: !local, timeout: 12000 }, async (t) => {
  const app = initializeApp({ projectId: 'demo-voice-backpressure' });
  const db = getFirestore(app);
  const server = createServer();
  const relay = installVoiceRelay(server, { db, path: '/bots' });
  let wire;
  t.after(async () => {
    wire?.terminate();
    relay.close();
    server.close();
    await db.terminate();
    await deleteApp(app);
  });
  const { teamId, conversationId, bot, owner, auth } = await createRoomData(db);
  const { ticket } = await issueHostTicket(db, owner.uid, auth, 'wss://test.invalid/bots');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const accepted = once(server, 'connection');
  wire = new WebSocket('ws://127.0.0.1:' + server.address().port + '/bots', {
    origin: 'https://desktop.lingxi.invalid',
  });
  const [transport] = await accepted;
  await once(wire, 'open');
  wire.send(JSON.stringify({ type: 'register', ticket }));
  const [ready] = await once(wire, 'message');
  assert.equal(JSON.parse(ready).type, 'registered');
  const provider = relay.provider(teamId, conversationId, async () => '');
  const speaker = { uid: 'Alice', generation: 1, displayName: 'Alice' };
  const signal = new AbortController();
  const received = once(wire, 'message');
  const pending = provider.remoteCandidate(bot, speaker).decide(
    {
      id: 'test',
      bot: { sharedBotId: bot },
      text: 'test',
      kind: 'group',
      addressed: false,
    },
    signal.signal,
  );
  const [request] = await received;
  assert.equal(JSON.parse(request).type, 'bid');
  const closed = once(wire, 'close');
  // Hold the local write queue above the relay limit. No data reaches the peer.
  transport.cork();
  transport.write(Buffer.alloc(131073));
  const failure = assert.rejects(pending, /HOST_UNAVAILABLE/);
  signal.abort();
  await failure;
  await closed;
  await until(() => !provider.remoteCandidate(bot, speaker));
});

test(
  'standalone service exercises the native helper protocol, authenticated host, consent and SIGTERM',
  { skip: !local, timeout: 35000 },
  async (t) => {
    const data = mkdtempSync(join(tmpdir(), 'service-'));
    const helper = join(data, 'offline.mjs');
    const app = initializeApp({ projectId });
    const db = getFirestore(app);
    t.after(async () => {
      await db.terminate();
      await deleteApp(app);
      rmSync(data, { recursive: true, force: true });
    });
    const { teamId, conversationId, bot, owner, auth, chat } = await createRoomData(db);
    const models = [{ modelId, state: { type: 'ready' } }];
    const snapshot = { ...defaultNativeAudioSnapshot(), models };
    writeFileSync(
      helper,
      `#!/usr/bin/env node
import assert from 'node:assert/strict';
import {createInterface} from 'node:readline';
assert.equal(process.env.FIRESTORE_EMULATOR_HOST,undefined);
const snapshot=${JSON.stringify(snapshot)};
createInterface({input:process.stdin}).on('line',line=>{
  const {id,command}=JSON.parse(line);
  if(command.type==='list_models') return console.log(JSON.stringify({id,type:'response',result:{type:'models',snapshot,models:snapshot.models}}));
  assert.equal(command.type,'bot_transcribe');
  assert.equal(command.modelId,snapshot.models[0].modelId);
  const frames=Buffer.from(command.pcm,'base64');
  assert.equal(frames.length,23*640);
  assert.equal(frames.readInt16LE(0),2200);
  console.log(JSON.stringify({id,type:'response',result:{type:'listening_finished',snapshot,transcript:{text:'schedule a review'}}}));
});
`,
      { mode: 0o700 },
    );
    const cwd = fileURLToPath(new URL('../', import.meta.url));
    const child = spawn(
      process.execPath,
      ['--import', '../../packages/bridge-client/node_modules/tsx/dist/loader.mjs', 'src/run.ts'],
      {
        cwd,
        env: {
          PATH: process.env.PATH,
          HOME: data,
          TMPDIR: data,
          GCLOUD_PROJECT: projectId,
          FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST,
          GCE_METADATA_HOST: '127.0.0.1:9',
          LINGXI_ROOM_PORT: '0',
          LINGXI_HOST_PORT: '0',
          LINGXI_ROOM_WEB_ORIGINS: origin,
          LINGXI_ROOM_ASR_MODEL: modelId,
          LINGXI_ROOM_MIXER: process.env.LINGXI_TEST_MIXER,
          LINGXI_ROOM_DATA: data,
          LINGXI_AUDIO_HELPER_BIN: helper,
        },
      },
    );
    const output = [],
      diagnostics = [];
    createInterface({ input: child.stdout }).on('line', (line) => output.push(line));
    child.stderr.on('data', (v) => diagnostics.push(v.toString()));
    const exited = once(child, 'exit');
    const ws = [];
    let ownerHost;
    t.after(() => {
      ownerHost?.({ action: 'stop' });
      for (const client of ws) client.terminate();
      if (child.exitCode === null) child.kill();
    });
    await until(() => output.length || child.exitCode !== null);
    assert.ok(output.length, diagnostics.join(''));
    const { roomPort, hostPort, ready } = JSON.parse(output[0]);
    assert.ok(ready && roomPort && hostPort && roomPort !== hostPort);
    const events = [];
    const grant = await issueHostTicket(db, owner.uid, auth, 'wss://host.invalid/bots');
    ownerHost = connectTestHost({
      emit: (type) => events.push(type),
      shutdown() {},
      connect: () =>
        new WebSocket('ws://127.0.0.1:' + hostPort + '/bots', { origin: 'https://desktop.lingxi.invalid' }),
    });
    ownerHost({ action: 'start', port: hostPort, route: { ...auth, generation: 1, revision: 1, ownerUid: owner.uid } });
    ownerHost({ action: 'ticket', grant });
    await until(() => events.includes('registered'));
    async function joinRoom(uid) {
      const ticket = await issueRoomTicket(
        db,
        uid,
        { action: 'joinRoom', teamId, conversationId, generation: 1 },
        'wss://meeting.invalid/voice',
      );
      const socket = new WebSocket('ws://127.0.0.1:' + roomPort + '/voice', { origin });
      ws.push(socket);
      const send = (msg) => socket.send(JSON.stringify(msg));
      const seen = {};
      socket.on('message', (buf, binary) => {
        if (binary) {
          if (buf.readInt16LE(0) === 0x0404) seen.heard = true;
          return;
        }
        const msg = JSON.parse(buf.toString());
        if (msg.type === 'ready') send({ action: 'activate' });
        if (msg.type === 'state') seen.grant = msg.bots[0]?.consent;
        if (msg.type === 'stopping') send({ action: 'released', captureClosed: true, playbackClosed: true });
        seen[msg.type] = true;
      });
      await once(socket, 'open');
      send({ action: 'join', ticket: ticket.ticket });
      await until(() => seen.active);
      return {
        seen,
        send,
        say() {
          const bytes = Buffer.alloc(640);
          for (let i = 0; i < 320; i++) bytes.writeInt16LE(2200, 2 * i);
          for (let i = 0; i < 5; i++) socket.send(bytes);
          for (let i = 0; i < 18; i++) socket.send(Buffer.alloc(640));
        },
        agree() {
          send({ action: 'consent', bot, scope: 'text', version: seen.grant.version, allow: true });
        },
      };
    }
    const a = await joinRoom('Alice'),
      b = await joinRoom('Bob');
    a.send({ action: 'invite', bot });
    await until(() => a.seen.grant && b.seen.grant);
    a.agree();
    await until(() => a.seen.grant.agreed === 1);
    a.say();
    await sleep(520);
    assert.ok(!events.includes('bid'));
    b.agree();
    await until(() => a.seen.grant.listening);
    a.say();
    await until(() => b.seen.heard);
    assert.equal(events.filter((e) => e === 'review').length, 1);
    assert.equal(events.filter((e) => e === 'synthesize').length, 1);
    child.kill('SIGTERM');
    assert.deepEqual(await exited, [0, null]);
    assert.ok(a.seen.ended && b.seen.ended);
    for (const uid of ['Alice', 'Bob']) assert.ok((await voiceSeat(db, uid, { action: 'inspect' })).available);
    assert.equal((await chat.collection('messages').get()).size, 0);
    assert.equal(output.length, 1);
    assert.doesNotMatch(diagnostics.join(''), /schedule a review|2200|Simulated proposal/);
  },
);
