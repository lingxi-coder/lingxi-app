// Simulate the two native wire clients with official RTC Node sessions.
// These stand-ins do not claim iOS or Android application coverage.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { randomBytes } from 'node:crypto';
import { AudioFrame, AudioSource, LocalAudioTrack, Room, TrackPublishOptions, TrackSource } from '@livekit/rtc-node';

export async function peer(platform, WebSocket, address, tickets, errors) {
  assert.equal(process.env.LINGXI_TEST_LIVEKIT, '1');
  assert.match(address, /^ws:\/\/127\.0\.0\.1:\d+\/voice$/);
  const socket = new WebSocket(address, { origin: 'https://' + platform.toLowerCase() + '.lingxi.invalid' });
  const room = new Room();
  const src = new AudioSource(48000, 1, 40);
  const track = LocalAudioTrack.createAudioTrack('simulated-mic', src);
  const send = (body) => socket.send(JSON.stringify(body));
  const hz = platform === 'iOS' ? 700 : 1100;
  const samples = Int16Array.from({ length: 960 }, (_, i) => 6000 * Math.sin((i * Math.PI * hz) / 24000));
  let heartbeat,
    done = false,
    stream;
  const enabled = Promise.withResolvers();
  const ended = Promise.withResolvers();
  socket.on(
    'message',
    (raw) =>
      void (async () => {
        const msg = JSON.parse(raw);
        switch (msg.type) {
          case 'ready':
            send({ action: 'activate' });
            break;
          case 'active':
            assert.equal(msg.livekit.url, 'ws://127.0.0.1:38960');
            await room.connect(msg.livekit.url, msg.livekit.token, { autoSubscribe: true, dynacast: false });
            send({ action: 'joined', sid: room.localParticipant.sid });
            break;
          case 'enabled':
            heartbeat = setInterval(() => send({ action: 'beat' }), 3000);
            await room.localParticipant.publishTrack(
              track,
              new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }),
            );
            stream = (async () => {
              while (!done) await src.captureFrame(new AudioFrame(samples.slice(), 48000, 1, 960));
            })().catch(() => errors.push('synthetic source'));
            enabled.resolve();
            break;
          case 'stopping':
            done = true;
            clearInterval(heartbeat);
            await stream;
            await room.disconnect();
            await track.close(true);
            send({ action: 'released', captureClosed: true, playbackClosed: true });
            break;
          case 'ended':
            ended.resolve();
            break;
          case 'unconfirmed':
          case 'denied':
            throw Error(msg.type);
        }
      })().catch((err) => {
        errors.push(err.name);
        enabled.reject(err);
        socket.terminate();
      }),
  );
  await once(socket, 'open');
  const ticket = randomBytes(32).toString('base64url');
  tickets.set(ticket, platform);
  send({ action: 'join', platform, ticket });
  const timeout = () =>
    wait(9500, undefined, { ref: false }).then(() => {
      throw Error('peer timeout');
    });
  try {
    await Promise.race([enabled.promise, timeout()]);
  } catch (err) {
    socket.terminate();
    await room.disconnect();
    await track.close(true);
    throw err;
  }
  return async () => {
    try {
      send({ action: 'stop' });
      await Promise.race([ended.promise, timeout()]);
    } finally {
      done = true;
      clearInterval(heartbeat);
      socket.terminate();
      await room.disconnect();
    }
  };
}
