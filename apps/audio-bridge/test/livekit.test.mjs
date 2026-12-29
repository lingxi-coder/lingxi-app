// Real LiveKit SFU and official SDK, disposable protocol clients only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import {
  AudioFrame,
  AudioSource,
  AudioStream,
  Room,
  RoomEvent,
  TrackSource,
  LocalAudioTrack,
  TrackPublishOptions,
  SimulateScenarioKind,
  dispose,
} from '@livekit/rtc-node';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import { installTeamBridge } from '../src/teamBridge.ts';
import { LiveKitRoom } from '../src/livekitRoom.ts';
const { WebSocket } = createRequire(new URL('../../../packages/bridge-client/package.json', import.meta.url))('ws');
const origin = 'https://operator.invalid';
const bot = 'test_bot_livekit';
const config = { url: 'ws://127.0.0.1:38960', key: 'devkey', secret: 'secret' };
async function verifyToken(token, expected) {
  const response = await fetch('http://127.0.0.1:38960/rtc/validate', {
    headers: { Authorization: 'Bearer ' + token },
    redirect: 'error',
    signal: AbortSignal.timeout(3000),
  });
  assert.equal(response.status, expected);
  const body = await response.text();
  if (expected === 401) assert.match(body, /revoked/i);
  else assert.equal(body, 'success');
}
const names = ['Desktop', 'Web', 'iOS', 'Android'];
const tone = (hz, n = 960) => Int16Array.from({ length: n }, (_, i) => 6000 * Math.sin((Math.PI * i * hz) / 24000));
const admin = new RoomServiceClient('http://127.0.0.1:38960', config.key, config.secret);
test(
  'LiveKit: consent, host review, withdrawal, handoff and explicit release',
  { skip: process.env.LINGXI_TEST_LIVEKIT !== '1', timeout: 60000 },
  async () => {
    const clients = [],
      live = new Set(),
      minted = new Set(),
      errors = [];
    const count = { asr: 0, review: 0, speech: 0, cancel: 0 };
    let roomName;
    const host = {
      current: (p) => live.has(p.uid),
      participant: () => true,
      canInvite: () => true,
      canManage: () => false,
      mentionsPerson: () => false,
      destination: () => bot,
      bots: () => [{ sharedBotId: bot, name: 'Planner', description: '' }],
      addressees: () => [{ sharedBotId: bot, name: 'Planner' }],
      mayBid: async () => true,
      conversation: () => ({ kind: 'group', participants: ['shared_bot:' + bot], autoReply: { targets: [bot] } }),
      candidate: () => ({
        eligible: true,
        async decide() {
          return { bid: { tier: 'rule', score: 1 }, hold: true };
        },
      }),
      async transcribe() {
        count.asr++;
        return 'synthetic speech';
      },
      async permit(_, speaker, id, hold, signal, all) {
        assert(hold && all.length === 4);
        if (++count.review === 1) return false;
        if (count.review === 2) return true;
        return new Promise((resolve) =>
          signal.addEventListener(
            'abort',
            () => {
              count.cancel++;
              resolve(false);
            },
            { once: true },
          ),
        );
      },
      async speak() {
        count.speech++;
        return tone(1200, 38400);
      },
    };
    const server = createServer();
    const stop = installTeamBridge(server, {
      livekit: config,
      path: '/voice',
      origins: [origin],
      async redeem(token) {
        if (!minted.delete(token)) throw Error('denied');
        const [device] = token.split('.');
        const uid = device === 'Moved' ? 'iOS' : device;
        return { uid, displayName: uid, device, generation: 1, teamId: 'demo', conversationId: 'lab' };
      },
      async reserve(p) {
        assert(!live.has(p.uid));
        live.add(p.uid);
        return async () => {
          live.delete(p.uid);
        };
      },
      async watch() {
        return { host, close() {} };
      },
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const until = async (check, label, timeout = 10000) => {
      const end = performance.now() + timeout;
      while (!check()) {
        if (errors.length) throw errors[0];
        assert(
          performance.now() < end,
          label + JSON.stringify([count, clients.map((c) => [c.name, c.state, c.heard, c.bot, c.grant?.agreed])]),
        );
        await wait(25);
      }
    };
    async function join(name) {
      const socket = new WebSocket('ws://127.0.0.1:' + server.address().port + '/voice', { origin });
      const send = (body) => socket.send(JSON.stringify(body));
      const room = new Room();
      const source = new AudioSource(48000, 1, 40);
      const local = LocalAudioTrack.createAudioTrack('synthetic', source);
      const c = { socket, send, room, source, name, state: 'connecting', heard: 0, bot: 0 };
      clients.push(c);
      let closing;
      c.close = () =>
        (closing ??= (async () => {
          clearInterval(c.beat);
          await room.disconnect();
          await local.close(true);
        })());
      room.on(RoomEvent.TrackSubscribed, (track, pub, owner) => {
        void (async () => {
          const reader = new AudioStream(track, { sampleRate: 48000, numChannels: 1, frameSizeMs: 20 }).getReader();
          for (;;) {
            const next = await reader.read();
            if (next.done) return;
            const pcm = next.value.data;
            if (pcm.some((x) => Math.abs(x) > 1000)) {
              if (owner.name === 'LingXi Bot') c.bot++;
              else c.heard++;
            }
            pcm.fill(0);
          }
        })().catch((e) => {
          if (!closing) errors.push(e);
        });
      });
      socket.on(
        'message',
        (raw, binary) =>
          void (async () => {
            assert(!binary);
            const msg = JSON.parse(raw);
            if (msg.type === 'state') {
              c.grant = msg.bots[0]?.consent;
              c.members = msg.members.length;
              return;
            }
            if (msg.type === 'ready') send({ action: 'activate' });
            if (msg.type === 'active') {
              assert.equal(msg.livekit.url, config.url);
              c.original = msg.livekit.token;
              c.beat = setInterval(() => send({ action: 'beat' }), 2500);
              await room.connect(config.url, msg.livekit.token, { autoSubscribe: true, dynacast: false });
              roomName = room.name;
              const sid = room.localParticipant.sid;
              const p = await admin.getParticipant(roomName, room.localParticipant.identity);
              assert.equal(p.permission.canPublish, false);
              assert.equal(p.permission.canSubscribe, false);
              send({ action: 'joined', sid });
            }
            if (msg.type === 'enabled') {
              const p = await admin.getParticipant(roomName, room.localParticipant.identity);
              assert(p.permission.canPublish && p.permission.canSubscribe && !p.permission.canPublishData);
              assert.deepEqual([...p.permission.canPublishSources], [2]);
              await room.localParticipant.publishTrack(
                local,
                new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }),
              );
              c.state = 'enabled';
              return;
            }
            if (msg.type === 'offer') {
              c.request = msg.request;
              return;
            }
            if (msg.type === 'stopping') {
              await c.close();
              if (c.delayReceipt) {
                c.release = () => send({ action: 'released', captureClosed: true, playbackClosed: true });
              } else send({ action: 'released', captureClosed: true, playbackClosed: true });
            }
            if (msg.type === 'ended') c.ended = (c.ended ?? 0) + 1;
            if (['ended', 'occupied', 'waiting', 'stopping'].includes(msg.type)) c.state = msg.type;
            if (['denied', 'unconfirmed'].includes(msg.type)) throw Error(name + ' ' + msg.type);
          })().catch((e) => errors.push(e)),
      );
      await once(socket, 'open');
      const key = name + '.' + randomUUID();
      minted.add(key);
      send({ action: 'join', ticket: key, platform: name === 'Moved' ? 'Web' : name });
      return c;
    }
    let checkingShutdown = false, failed = false;
    try {
      const request = globalThis.fetch;
      for (const date of [null, new Date(Date.now() + 60_000).toUTCString()]) {
        let checked = 0;
        globalThis.fetch = async (...args) => {
          const response = await request(...args);
          if (!String(args[0]).endsWith('/rtc/validate')) return response;
          checked++;
          const headers = new Headers(response.headers);
          if (date) headers.set('date', date);
          else headers.delete('date');
          return new Response(response.body, { status: response.status, headers });
        };
        try {
          const id = randomUUID();
          await assert.rejects(LiveKitRoom.open(config, id, () => {}), /admission failed/);
          assert.equal(checked, 1);
          assert.equal((await admin.listRooms(['voice-' + id])).length, 0);
        } finally {
          globalThis.fetch = request;
        }
      }
      const fence = await LiveKitRoom.open(config, randomUUID(), () => errors.push(Error('authority lost')));
      const rejected = new Room(),
        replay = new Room();
      const seat = fence.seat(
        'invalid',
        () => errors.push(Error('unexpected audio')),
        () => {},
      );
      try {
        const ticket = await seat.ticket();
        await assert.rejects(seat.ticket());
        await rejected.connect(ticket.url, ticket.token, { autoSubscribe: true, dynacast: false });
        const participant = rejected.localParticipant;
        const expired = new AccessToken(config.key, config.secret, { identity: randomUUID(), ttl: -300 });
        expired.addGrant({
          room: rejected.name,
          roomJoin: true,
          canPublish: false,
          canSubscribe: false,
          canPublishData: false,
        });
        const validation = await fetch('http://127.0.0.1:38960/rtc/validate', {
          headers: { Authorization: 'Bearer ' + (await expired.toJwt()) },
          redirect: 'error',
          signal: AbortSignal.timeout(3000),
        });
        assert.equal(validation.status, 401);
        assert.match(await validation.text(), /expir|expired|expiry/i);
        await assert.rejects(seat.confirm('PA_Other'));
        await assert.rejects(seat.confirm(participant.sid));
        const flags = (await admin.getParticipant(rejected.name, participant.identity)).permission;
        assert(!flags.canPublish && !flags.canSubscribe && !flags.canPublishData);
        await seat.close();
        await verifyToken(ticket.token, 401);
        const waiting = fence.seat(
          'unused',
          () => assert.fail(),
          () => {},
        );
        const unused = await waiting.ticket();
        await verifyToken(unused.token, 200);
        // The participant has never joined. An ambiguous revoke must still
        // block a handoff, even though listParticipants() is already empty.
        const remove = fence.admin.removeParticipant.bind(fence.admin);
        let failures = 0;
        fence.admin.removeParticipant = async () => {
          failures++;
          throw Error('simulated admin outage');
        };
        try {
          await assert.rejects(waiting.close(), /simulated admin outage/);
          assert.equal(failures, 2);
          await verifyToken(unused.token, 200);
        } finally {
          fence.admin.removeParticipant = remove;
        }
        // The device can leave while the SFU is routing a removal. A lost
        // response must be retried for the same identity without rolling back the cutoff.
        let attempts = 0;
        let originalArgs;
        fence.admin.removeParticipant = async (...args) => {
          attempts++;
          if (attempts === 1) {
            originalArgs = args;
            await remove(...args);
            throw Error('simulated lost removal response');
          }
          assert.deepEqual(args.slice(0, 2), originalArgs.slice(0, 2));
          assert(args[2].revokeTokenTs >= originalArgs[2].revokeTokenTs);
          return remove(...args);
        };
        try {
          await waiting.close();
          assert.equal(attempts, 2);
          await verifyToken(unused.token, 401);
          console.log('LIVEKIT_REVOKE_RETRY_CONFIRMED');
        } finally {
          fence.admin.removeParticipant = remove;
        }
        const enrolled = fence.seat(
          'refreshed',
          () => assert.fail(),
          () => {},
        );
        const grant = await enrolled.ticket();
        await replay.connect(grant.url, grant.token, { autoSubscribe: false, dynacast: false });
        await enrolled.confirm(replay.localParticipant.sid);
        await until(() => !!replay.token && replay.token !== grant.token, 'refreshed JWT', 10000);
        const refreshed = replay.token;
        await verifyToken(refreshed, 200);
        await replay.disconnect();
        // Simulate a five-second lag on the control host, without changing
        // the machine clock or the token issued by the real SFU.
        fence.admin.removeParticipant = (room, identity, options) =>
          remove(room, identity, { ...options, revokeTokenTs: options.revokeTokenTs - 5n });
        try {
          await enrolled.close();
        } finally {
          fence.admin.removeParticipant = remove;
        }
        await verifyToken(refreshed, 401);
        await verifyToken(grant.token, 401);
        console.log('LIVEKIT_REVOKED initial unused refreshed');

        // Closing the last local seat and its room happens in the same turn.
        // Delay the real Admin RPC to expose deletion racing token revocation.
        const last = fence.seat('last', () => assert.fail(), () => {});
        await last.ticket();
        const deleted = fence.admin.deleteRoom.bind(fence.admin);
        const lifecycle = [];
        fence.admin.removeParticipant = async (...args) => {
          await wait(180);
          await remove(...args);
          lifecycle.push('removed');
        };
        fence.admin.deleteRoom = async (...args) => {
          lifecycle.push('delete');
          return deleted(...args);
        };
        const completions = await Promise.allSettled([last.close(), fence.close()]);
        assert.deepEqual(lifecycle, ['removed', 'delete']);
        assert.deepEqual(completions.map((r) => r.status), ['fulfilled', 'fulfilled']);
        console.log('LIVEKIT_LAST_SEAT_RELEASED_BEFORE_DELETE');
      } finally {
        await rejected.disconnect();
        await replay.disconnect();
        await fence.close();
      }
      const [a, b, c, d] = await Promise.all(names.map(join));
      await until(() => clients.every((x) => x.state === 'enabled' && x.members === 4), 'admission', 20000);
      console.log('four authorized');
      const consent = (p, allow = true) =>
        p.send({ action: 'consent', bot, scope: 'text', allow, version: p.grant.version });
      const say = async (speaker = a) => {
        for (let i = 0; i < 72; i++) {
          const data = i < 30 ? tone(500) : new Int16Array(960);
          await speaker.source.captureFrame(new AudioFrame(data, 48000, 1, 960));
        }
        await speaker.source.waitForPlayout();
        await wait(220);
      };
      a.send({ action: 'invite', bot });
      await until(() => clients.every((p) => p.grant), 'invited');
      [a, b, c].forEach((p) => consent(p));
      await until(() => a.grant.agreed === 3, '3/4 consent');
      await wait(400);
      await say();
      assert.equal(count.asr, 0);
      assert.equal(a.heard, 0);
      assert([b, c, d].every((p) => p.heard > 5));
      consent(d);
      await until(() => a.grant.listening, 'all granted');
      await wait(500);
      await say();
      await until(() => count.review === 1, 'first rejection');
      assert.equal(count.speech, 0);
      await say();
      await until(() => clients.every((x) => x.bot > 4), 'approved track');
      assert.equal(count.speech, 1);
      await wait(900);
      await say();
      await until(() => count.review === 3, 'awaiting approval');
      consent(d, false);
      await until(() => count.cancel === 1 && !a.grant.listening, 'revoke');
      await say();
      assert.equal(count.asr, 3);
      const received = b.heard,
        priorSid = b.room.localParticipant.sid;
      await b.room.simulateScenario(SimulateScenarioKind.SIMULATE_SIGNAL_RECONNECT);
      await wait(1200);
      await say();
      assert.equal(b.room.localParticipant.sid, priorSid);
      assert(b.heard > received + 4);
      assert.equal(count.asr, 3);
      console.log('LIVEKIT_SIGNAL_RESUMED');
      await until(() => c.room.token && c.room.token !== c.original, 'prior refreshed');
      const retired = c.room.token;
      await verifyToken(retired, 200);
      c.delayReceipt = true;
      const moved = await join('Moved');
      await until(() => moved.state === 'occupied', 'single seat');
      assert(!moved.room.localParticipant);
      moved.send({ action: 'take' });
      await until(() => !!c.request, 'transfer approval');
      c.send({ action: 'transfer', request: c.request });
      await until(() => !!c.release, 'waiting for both media shutdown receipts');
      await wait(350);
      assert.equal(moved.state, 'waiting');
      assert(!moved.room.localParticipant);
      await verifyToken(retired, 401);
      await verifyToken(c.original, 401);
      // A partial receipt cannot unlock the target. A repeated complete
      // receipt must neither move the seat twice nor report a false failure.
      c.send({ action: 'released', captureClosed: true, playbackClosed: false });
      await wait(125);
      assert.equal(moved.state, 'waiting');
      assert(!moved.room.localParticipant);
      c.release();
      c.release();
      await until(() => c.state === 'ended' && moved.state === 'enabled', 'release and move');
      assert.equal(c.ended, 1);
      await verifyToken(retired, 401);
      console.log('LIVEKIT_TRANSFER_FENCE_OK');
      await wait(400);
      await say();
      assert(moved.heard > 4);
      assert.equal(count.asr, 3);
      for (const p of [a, b, d, moved]) consent(p);
      await until(() => a.grant.listening, 'fresh consent');
      await wait(400);
      await say();
      await until(() => count.review === 4, 'new speech only after renewed consent');
      // A different member can interrupt an outstanding review while everyone
      // is still consenting. Check that separately from an explicit withdrawal.
      await say(b);
      await until(() => count.review === 5 && count.cancel === 2, 'new speaker supersedes review');
      assert(a.grant.listening);
      assert.equal(count.speech, 1);
      console.log('LIVEKIT_REVIEW_INTERRUPTED still consenting');
      consent(a, false);
      await until(() => count.cancel === 3 && !a.grant.listening, 'repeated revoke');
      assert.equal(count.speech, 1);
      for (const p of [a, b, d, moved]) p.send({ action: 'stop' });
      await until(() => clients.every((p) => p.state === 'ended'), 'confirmed stop');
      assert.equal(live.size, 0);
      assert.deepEqual(errors, []);
      console.log('LIVEKIT_OK', count, 'active seats', live.size);
      checkingShutdown = true;
      await until(() => clients.every((p) => p.socket.readyState === WebSocket.CLOSED), 'previous sockets retired');
      // An activated device can lose the control link before its local release
      // receipt is returned. Closing the SFU room alone cannot confirm release.
      const missing = await join('Web');
      await until(() => missing.state === 'enabled', 'admitted before shutdown');
      missing.delayReceipt = true;
      const shutdown = stop();
      await until(() => !!missing.release, 'shutdown requested both receipts');
      missing.socket.terminate();
      await assert.rejects(shutdown, /activated room release unconfirmed/i);
      assert.equal(missing.ended, undefined);
      assert.equal(live.size, 1);
      assert.deepEqual(errors, []);
      console.log('LIVEKIT_SHUTDOWN_UNCONFIRMED missing receipt');
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      for (const c of clients) {
        c.socket.terminate();
        await c.close().catch(() => {});
      }
      try {
        await stop();
      } catch (error) {
        // Terminating a test client before its receipt can reject stop.
        // Preserve the original failure and always release the HTTP listener.
        if (!checkingShutdown && !failed) throw error;
      } finally {
        server.close();
        if (roomName) await admin.deleteRoom(roomName).catch(() => {});
        await dispose();
      }
    }
  },
);
