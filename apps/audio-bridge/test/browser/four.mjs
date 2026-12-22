// Firestore emulator + independent host process + UI test devices. All
// device transports terminate at the dedicated IPv4 loopback listener.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join as resolvePath } from 'node:path';
import { fork, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { clientHarness } from './clients.mjs';
import { installTeamBridge } from '../../src/teamBridge.ts';
import { installVoiceRelay } from '../../src/hostRelay.ts';
import { issueHostTicket } from '../../../firebase/src/voice-host.mjs';
import {
  issueRoomTicket,
  redeemRoomTicket,
  watchRoomAuthority,
  roomSeats,
} from '../../../firebase/src/voice-rooms.mjs';
import { createRoomData } from './room-data.mjs';
import { voiceSeat } from '../../../firebase/src/voice-seat.mjs';
assert.match(process.env.FIRESTORE_EMULATOR_HOST ?? '', /^127\.0\.0\.1:\d+$/);
// Running this file directly requires no devices. Only run-four.py opts in
// to the dedicated simulator pair. Keep evidence for the two modes separate.
const native = process.argv.includes('--native');
console.log(
  native ? 'SIMULATOR_UI' : 'SIMULATED_MOBILE_PAGES',
  process.env.ROOM_ELECTRON ? 'PACKAGED_ELECTRON' : 'SIMULATED_DESKTOP',
);
const command = promisify(execFile);
const mobile = async (...steps) => {
  assert.ok(native);
  const result = await command(
    'python3',
    [fileURLToPath(new URL('../native/android-room-ui.py', import.meta.url)), ...steps],
    { timeout: 105000 },
  );
  console.log(result.stdout.trim());
  return result.stdout;
};
const fromFirebase = createRequire(new URL('../../../firebase/package.json', import.meta.url));
const { initializeApp, deleteApp } = fromFirebase('firebase-admin/app');
const { getFirestore } = fromFirebase('firebase-admin/firestore');
const staged = !!process.env.ROOM_STAGE_DIR;
const stage = staged ? await (await import('../stage/client.mjs')).connectStage() : undefined;
const app = !stage && initializeApp({ projectId: 'demo-lingxi-four' });
const db = stage?.db ?? getFirestore(app);
const teardown = stage ? [() => stage.close()] : [() => deleteApp(app), () => db.terminate()];
try {
  const { teamId, conversationId, owner, members, chat, auth } = await createRoomData(db, staged);
  const joinCommand = { action: 'joinRoom', teamId, conversationId, generation: 1 };
  if (stage) {
    assert.ok(process.env.ROOM_ELECTRON);
    await stage.call(owner.uid, joinCommand, 403);
    await stage.call('Bob', auth, 403);
    stage.origin = (await import('../stage/client.mjs')).origin;
    stage.rooms = await (await import('../stage/service.mjs')).startRooms(stage);
    teardown.push(() => stage.rooms.close());
    console.log('NONPARTICIPANT_REVIEWER_OK');
  }
  const ingress = createServer();
  ingress.listen(0, '127.0.0.1');
  await once(ingress, 'listening');
  teardown.push(() => ingress.close());
  const relay = !stage && installVoiceRelay(ingress, { db, path: '/bots' });
  if (relay) teardown.push(() => relay.close());
  const packaged = process.env.ROOM_ELECTRON
    ? await (await import('../electron/driver.mjs')).packagedClients(ingress, native ? mobile : undefined, stage)
    : undefined;
  const child =
    packaged?.child ??
    fork(fileURLToPath(new URL('./host-process.mjs', import.meta.url)), [], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR },
    });
  teardown.push(() => {
    if (packaged) return packaged.close();
    if (child.connected) child.send({ action: 'stop' });
  });
  const count = {};
  let recognized = 0;
  child.on('message', async ({ type }) => {
    count[type] = (count[type] ?? 0) + 1;
    if (type === 'register') {
      try {
        const grant = stage
          ? await stage.call(owner.uid, auth)
          : await issueHostTicket(db, owner.uid, auth, packaged?.address ?? 'wss://host.invalid/bots');
        child.send({ action: 'ticket', grant });
      } catch {
        process.exitCode = 1;
        console.error('Host registration failed');
      }
    }
    console.log('host', type);
  });
  child.send({
    action: 'start',
    port: ingress.address().port,
    route: { ...auth, generation: 1, revision: 1, ownerUid: owner.uid },
  });
  async function until(f, ms = 12000) {
    const limit = Date.now() + ms;
    while (!f()) {
      if (Date.now() > limit) throw Error('Timed out ' + f);
      await sleep(25);
    }
  }
  const { server, origin, desktop, browser, errors, btn, click, join } = await clientHarness(
    native ? 28746 : 0,
    packaged,
    stage,
  );
  teardown.push(
    () => server.close(),
    () => desktop.clear(),
    () => browser.close(),
  );
  const tickets = new Map([
    ['A'.repeat(43), 'Alice'],
    ['Bob', 'Bob'],
    ['Android', 'Android'],
    ['iOS', 'iOS'],
    ['MoveIOS', 'iOS'],
  ]);
  const dispose = stage
    ? (await import('../stage/service.mjs')).attachNativeIngress(server, stage, stage.cert, joinCommand)
    : installTeamBridge(server, {
        path: '/voice',
        origins: [
          origin,
          'https://desktop.lingxi.invalid',
          'https://android.lingxi.invalid',
          'https://ios.lingxi.invalid',
        ],
        mixer: process.env.LINGXI_TEST_MIXER,
        async redeem(ticket) {
          const uid = tickets.get(ticket);
          assert.ok(uid);
          tickets.delete(ticket);
          const result = await issueRoomTicket(
            db,
            uid,
            { action: 'joinRoom', teamId, conversationId, generation: 1 },
            'wss://test.invalid/voice',
          );
          const principal = await redeemRoomTicket(db, result.ticket);
          console.log('admitted', uid);
          return principal;
        },
        reserve: roomSeats(db),
        watch(scope, changed, lost) {
          const source = relay.provider(teamId, conversationId, async () => {
            recognized++;
            console.log('transcribed', recognized);
            return 'schedule a review';
          });
          return watchRoomAuthority(db, scope, source, changed, lost, source.remoteCandidate);
        },
      });
  teardown.push(dispose);
  try {
    await until(() => count.registered === 1);
    if (native) {
      await mobile('start');
      console.log('START_IOS');
    }
    const a = await join('Alice', 1050),
      b = await join('Bob', 390);
    const third = native ? undefined : await join('iOS', 402);
    const fourth = native ? undefined : await join('Android', 412);
    if (native) await mobile('Team call', 'Join call', 'Mute', 'Unmute');
    await a
      .getByText(/Participants.*4/)
      .or(a.getByText('Call ended'))
      .first()
      .waitFor({ timeout: 105000 });
    assert.equal(await a.getByText('Call ended').isVisible(), false, 'Desktop disconnected during setup');
    console.log('FOUR_PRESENT');
    await click(a, 'Invite Bot');
    await click(a, 'Allow temporary transcript');
    await click(b, 'Allow temporary transcript');
    if (third) await click(third, 'Allow temporary transcript');
    await a.getByText(/Waiting for everyone.*3\/4/).waitFor({ timeout: 60000 });
    await b.evaluate(() => simulation.say());
    await sleep(1200);
    assert.equal(stage ? stage.rooms.recognized() : recognized, 0);
    console.log('NO_TRANSCRIPT_BEFORE_UNANIMOUS_CONSENT');
    if (fourth) await click(fourth, 'Allow temporary transcript');
    else await mobile('Allow temporary transcript');
    await a.getByText(/Receiving temporary transcript/).waitFor();
    if (native && packaged) {
      await b.getByText(/Receiving temporary transcript/).waitFor();
      await a.screenshot({ path: resolvePath(process.env.TMPDIR, 'desktop.png') });
      await b.screenshot({ path: resolvePath(process.env.TMPDIR, 'web.png') });
      await mobile('capture-room');
    }
    const policy = async (allow) => {
      const updated = count.updated ?? 0;
      child.send({ action: 'policy', allow });
      await until(() => count.updated > updated);
    };
    const say = async (speaker = a) => {
      const reviewed = count.review ?? 0;
      await speaker.evaluate(() => simulation.say());
      await until(() => count.review > reviewed);
    };
    await policy(false);
    await say(b);
    await sleep(500);
    assert.ok(!count.synthesize);
    if (packaged) await until(() => count.rejected === 1);
    await policy(true);
    const resumed = packaged?.stall();
    if (!packaged) {
      child.send({ action: 'stall' });
      await until(() => count.paused);
    }
    const start = performance.now();
    await say(a);
    await until(() => count.synthesize === 1);
    assert.ok((packaged ? await resumed : count.resumed === 1) && performance.now() - start > 1500);
    console.log('WEAK_LINK_RECOVERED', Math.round(performance.now() - start));
    await Promise.all(
      [a, b, third, fourth]
        .filter(Boolean)
        .map((page) => page.waitForFunction(() => simulation.heardBot === true, undefined, { timeout: 8000 })),
    );
    console.log('APPROVED_BOT_PLAYBACK_CONFIRMED');
    await sleep(800);
    await policy('wait');
    await say(b);
    if (fourth) await click(fourth, 'Revoke listening');
    else await mobile('Revoke listening');
    await until(() => count.cancelled === 1);
    assert.equal(count.synthesize, 1);
    await a.getByText(/Waiting for everyone.*0\/4/).waitFor();
    console.log('UNANIMOUS_REVOKE_APPROVAL_OK');
    const moved = await join('MoveIOS', 400);
    assert.equal(await moved.evaluate(() => !!simulation.track), false);
    await click(moved, 'Move call to this device');
    if (third) {
      await btn(third, 'Release and transfer').waitFor();
      assert.equal(await moved.evaluate(() => !!simulation.track), false);
      await click(third, 'Release and transfer');
      await third.getByText('Call ended').waitFor();
      assert.equal(await third.evaluate(() => simulation.track.readyState), 'ended');
    }
    await btn(moved, 'Mute').waitFor({ timeout: 35000 });
    await a.getByText(/Participants.*4/).waitFor();
    console.log(native ? 'IOS_TO_WEB_OK' : 'BROWSER_HANDOFF_OK');
    if (packaged) {
      // A connection loss must also abort an open native review even if
      // the remote relay can no longer deliver a cancellation packet.
      for (const p of [a, b, moved]) await click(p, 'Allow temporary transcript');
      if (fourth) await click(fourth, 'Allow temporary transcript');
      else await mobile('Allow temporary transcript');
      await a.getByText(/Receiving temporary transcript/).waitFor();
      await say(moved);
    }
    if (packaged) packaged.disconnect();
    else child.send({ action: 'drop' });
    if (packaged) {
      await until(() => count.cancelled === 2);
      console.log('LINK_LOSS_DISMISSED_APPROVAL');
    }
    await until(() => count.registered >= 2);
    await btn(a, 'Invite Bot').waitFor();
    assert.equal(count.synthesize, 1);
    console.log('HOST_RECOVERED_NO_REPLAY');
    if (native) {
      await mobile('Hang up', 'Call ended');
      const evidence = await mobile('evidence');
      assert.match(evidence, /heard mix/);
      assert.match(evidence, /heard approved Bot/);
      assert.match(evidence, /capture and playback closed/);
    }
    for (const p of [fourth, b, moved, a].filter(Boolean)) {
      if (p === b) await p.evaluate(() => simulation.socket.close());
      else await click(p, 'Hang up');
      await p.getByText('Call ended').waitFor();
      assert.equal(await p.evaluate(() => simulation.track.readyState), 'ended');
    }
    for (const uid of members) {
      const status = stage
        ? await stage.call(uid, { action: 'inspect' })
        : await voiceSeat(db, uid, { action: 'inspect' });
      assert.equal(status.available, true);
    }
    if (stage) {
      assert.equal(stage.rooms.recognized(), 4);
      console.log('FOUR_TRANSCRIPTS_ALL_SEATS_FREE');
    }
    assert.equal((await chat.collection('messages').get()).size, 0);
    if (stage) {
      for (const collection of ['voiceAuthorities', 'voiceTickets', 'voiceHostTickets'])
        assert.equal((await db.collection(collection).limit(1).get()).empty, true, collection);
      console.log('NO_MESSAGES_OR_OUTSTANDING_TICKETS');
    }
    assert.deepEqual(errors, []);
    if (packaged) {
      assert.equal(count.approved, 1);
      assert.equal(count.rejected, 1);
      assert.equal(count.cancelled, 2);
      assert.equal(count.review, 4);
      console.log('PACKAGED_APPROVAL_OK');
    }
    console.log(native ? 'FOUR_OK' : 'FOUR_BROWSERS_OK', count);
  } catch (error) {
    console.error(error.message, error.stderr ?? '', errors, { recognized, count });
    for (const p of browser.contexts().flatMap((c) => c.pages()))
      console.error((await p.locator('body').innerText()).slice(0, 320));
    process.exitCode = 1;
  }
} finally {
  for (const close of teardown.reverse()) {
    try {
      await close();
    } catch (error) {
      console.error('Room teardown failed', error.message);
      process.exitCode = 1;
    }
  }
}
