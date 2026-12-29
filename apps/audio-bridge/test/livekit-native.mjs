// Local QA controller. Never put a ticket in argv, logs, or the environment.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { dispose } from '@livekit/rtc-node';
import { RoomServiceClient } from 'livekit-server-sdk';
import { LiveKitRoom } from '../src/livekitRoom.ts';

assert.equal(process.env.LINGXI_TEST_LIVEKIT, '1');
const binary = resolve(process.argv[2]);
const sync = process.argv.includes('--synchronized');
const config = { url: 'ws://127.0.0.1:38960', key: 'devkey', secret: 'secret' };
const id = randomUUID();
const admin = new RoomServiceClient('http://127.0.0.1:38960', config.key, config.secret);
const seats = [];
let finished = false;
let invalid = false;
const lost = () => { if (!finished) invalid = true; };
const room = await LiveKitRoom.open(config, id, lost);
const child = spawn(binary, [], {
  // Bound native scheduling and collector work on the shared test host.
  env: {
    LINGXI_TEST_LIVEKIT: '1',
    GOMAXPROCS: '4',
    GOGC: '500',
    GOMEMLIMIT: '1536MiB',
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
  },
  stdio: ['pipe', 'pipe', 'inherit'],
});
const exited = new Promise((res) => {
  child.once('exit', res);
  child.once('error', () => res(-1));
});
child.stdin.on('error', () => { invalid = true; });
const reader = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
async function read() {
  const { value, done } = await reader.next();
  assert(!done, 'native SDK process exited early');
  return JSON.parse(value);
}
const send = (value) => child.stdin.write(JSON.stringify(value) + '\n');
const timeout = setTimeout(() => child.kill(), 135000);
try {
  for (let index = 0; index < 32; index++) {
    const seat = room.seat('Synthetic ' + index, () => { invalid = true; }, lost);
    seats.push(seat);
    const { token, url } = await seat.ticket();
    assert.equal(url, config.url);
    send({ token });
    const response = await read();
    assert.equal(response.index, index);
    await seat.confirm(response.sid);
  }
  console.log('LIVEKIT_JOINED', seats.length);
  send({ run: true, sync });
  assert.equal(await read(), 'published');
  console.log('LIVEKIT_PUBLISHED', 32);
  assert.equal(await read(), 'ready');
  console.log('LIVEKIT_ALL_SUBSCRIBED', 992);
  assert.equal(await read(), 'finished');
  finished = true;
  send({ release: true });
  const result = await read();
  console.log('LIVEKIT_NATIVE_PCM', JSON.stringify(result));
  assert.equal(await exited, 0);
  assert.equal(invalid, false);
  assert.equal(result.invalid, 0);
  assert.equal(result.sync, sync);
  assert.equal(result.paths, 992);
  assert.equal(result.submitted, 59520);
  assert.equal(result.shortPaths, 0);
  assert(result.txBytes >= result.submitted * 72);
  assert(result.rxBytes >= 992 * 1860 * 68);
  assert.equal(result.decodedPackets + result.concealed, 992 * 1860);
  assert.equal(result.samples, 992 * 31 * 60 * 960);
  assert.equal(result.detected, 992 * 31);
  for (const key of ['missing', 'stale', 'late', 'backlogged']) assert.equal(result[key], 0, key);
  assert(result.timing.max <= 850 && result.scheduled.max <= 850 && result.maxPcmGapMs <= 850);
  console.log('LIVEKIT_NATIVE_PASS', result.detected);
} finally {
  clearTimeout(timeout);
  finished = true;
  if (child.exitCode === null) child.kill();
  await exited;
  const releases = [];
  for (let i = 0; i < seats.length; i += 8) {
    releases.push(...await Promise.allSettled(seats.slice(i, i + 8).map((s) => s.close())));
  }
  try {
    await room.close();
    assert(releases.every((r) => r.status === 'fulfilled'));
    assert.equal((await admin.listRooms(['voice-' + id])).length, 0);
    console.log('LIVEKIT_RELEASED', seats.length);
  } finally {
    await dispose();
  }
}
