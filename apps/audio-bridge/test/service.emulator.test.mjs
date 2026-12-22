import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { installVoiceRelay } from '../src/hostRelay.ts';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { createRoomData } from './browser/room-data.mjs';
import { issueHostTicket } from '../../firebase/src/voice-host.mjs';
import { serviceConfig } from '../src/service.ts';

const fromFirebase = createRequire(new URL('../../firebase/package.json', import.meta.url));
const { initializeApp, deleteApp } = fromFirebase('firebase-admin/app');
const { getFirestore } = fromFirebase('firebase-admin/firestore');
const { WebSocket } = createRequire(new URL('../../../packages/bridge-client/package.json', import.meta.url))('ws');
const local = /^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '');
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
    LIVEKIT_URL:'ws://127.0.0.1:38960',LIVEKIT_API_KEY:'devkey',LIVEKIT_API_SECRET:'secret',
  };
  assert.ok(serviceConfig(env).origins.includes('https://ios.lingxi.invalid'));
  for (const invalid of [
    { LINGXI_HOST_PORT: '9010' },
    { LINGXI_ROOM_PORT: '-1' },
    { LIVEKIT_URL:'ws://remote.invalid' },
    { LIVEKIT_URL:'wss://user@remote.invalid' },
    { LIVEKIT_API_SECRET:'' },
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
