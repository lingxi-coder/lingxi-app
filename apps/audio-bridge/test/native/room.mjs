// One simulated old owner, one other participant and the actual native
// controller under test. Only the test connector translates WSS to loopback.
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { installTeamBridge } from '../../src/teamBridge.ts';

const { WebSocket } = createRequire(new URL('../../../../packages/bridge-client/package.json', import.meta.url))('ws');
const [platform, command, ...args] = process.argv.slice(2);
assert.ok(['Android', 'iOS'].includes(platform) && command && process.env.LINGXI_TEST_MIXER);
const http = createServer();
http.listen(0, '127.0.0.1');
await once(http, 'listening');
const port = http.address().port;
const identity = new Map([
  ['previous', 'actor'],
  [platform, 'actor'],
  ['other', 'other'],
]);
const bot = 'bot_test',
  seen = new Set();
let releases = 0;
const stop = installTeamBridge(http, {
  path: '/voice',
  origins: ['https://test.invalid', 'https://' + platform.toLowerCase() + '.lingxi.invalid'],
  mixer: process.env.LINGXI_TEST_MIXER,
  async redeem(ticket) {
    const uid = identity.get(ticket);
    assert.ok(uid);
    identity.delete(ticket);
    return { uid, device: ticket, generation: 1, displayName: uid, teamId: 'teamtest', conversationId: 'roomtest' };
  },
  async reserve() {
    return async () => {
      releases++;
    };
  },
  async watch() {
    return {
      close() {},
      host: {
        current: () => true,
        participant: () => true,
        canInvite: () => true,
        canManage: () => false,
        destination: () => 'test',
        bots: () => [{ sharedBotId: bot, name: 'Planner' }],
        addressees: () => [{ sharedBotId: bot, name: 'Planner' }],
        mayBid: async () => false,
        candidate: () => undefined,
        conversation: () => ({ kind: 'group', participants: [] }),
        mentionsPerson: () => false,
        transcribe: async () => '',
        permit: async () => false,
        speak: async () => new Int16Array(),
      },
    };
  },
});
const clients = [];
const pcm = Buffer.alloc(640);
for (let i = 0; i < 320; i++) pcm.writeInt16LE(300, 2 * i);
async function join(ticket) {
  const socket = new WebSocket('ws://127.0.0.1:' + port + '/voice', { origin: 'https://test.invalid' });
  clients.push(socket);
  const send = (body) => socket.send(JSON.stringify(body));
  let invited = false;
  const active = new Promise((resolve) =>
    socket.on('message', (data, binary) => {
      if (binary) return;
      const e = JSON.parse(data);
      if (e.type === 'ready') send({ action: 'activate' });
      if (e.type === 'active') resolve();
      if (e.type === 'offer') {
        assert.equal(e.platform, platform);
        seen.add('offer');
        setTimeout(() => send({ action: 'transfer', request: e.request }), 200);
      }
      if (e.type === 'stopping')
        setTimeout(() => send({ action: 'released', captureClosed: true, playbackClosed: true }), 150);
      if (e.type === 'ended') seen.add('released');
      if (ticket === 'other' && e.type === 'state') {
        const grant = e.bots[0]?.consent;
        if (grant && !invited) {
          invited = true;
          send({ action: 'consent', bot, scope: 'text', version: grant.version, allow: true });
        }
        if (grant?.listening) seen.add('authorized');
        if (grant && !grant.listening && seen.has('authorized')) seen.add('revoked');
      }
    }),
  );
  await once(socket, 'open');
  send({ action: 'join', ticket });
  await active;
  const clock = setInterval(() => {
    if (socket.readyState === 1) send({ action: 'beat' });
  }, 3000);
  socket.on('close', () => clearInterval(clock));
  return socket;
}
let samples;
try {
  await join('previous');
  const other = await join('other');
  samples = setInterval(() => {
    if (other.readyState === 1 && seen.has('released')) other.send(pcm);
  }, 20);
  const child = spawn(command, args, {
    stdio: 'inherit',
    env: { ...process.env, LINGXI_ROOM_TEST_PORT: String(port) },
  });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
  assert.deepEqual(seen, new Set(['offer', 'released', 'authorized', 'revoked']));
  assert.equal(releases, 1);
  console.log(platform, 'native handoff, consent, playback, revoke and stop OK');
} finally {
  clearInterval(samples);
  for (const client of clients) client.terminate();
  stop();
  http.close();
}
