import { clientHarness } from './clients.mjs';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { installTeamBridge } from '../../src/teamBridge.ts';
import { defaultAutoReply } from '../../../electron/src/main/bots/store.ts';
const { server, origin, desktop, browser, errors, btn, click, join } = await clientHarness();
const bot = 'bot_06',
  tickets = new Set(['Alice', 'Bob', 'MoveAlice']);
let recognized = 0,
  released = 0,
  spoke = 0,
  raw = 0;
const dispose = installTeamBridge(server, {
  mixer: process.env.LINGXI_TEST_MIXER,
  path: '/voice',
  origins: [origin, 'https://desktop.lingxi.invalid'],
  redeem: async (uid) => {
    if (uid === 'A'.repeat(43)) uid = 'Alice';
    assert.ok(tickets.delete(uid));
    const device = uid;
    if (uid === 'MoveAlice') uid = 'Alice';
    return { uid, displayName: uid, generation: 1, device, teamId: 'team_0001', conversationId: 'channel_6' };
  },
  reserve: async () => async () => {
    released++;
  },
  watch: async () => ({
    close() {},
    host: {
      current: () => true,
      participant: () => true,
      canInvite: () => true,
      canManage: () => false,
      destination: () => 'synthetic',
      bots: () => [{ sharedBotId: bot, name: 'Planner', description: '' }],
      addressees: () => [{ sharedBotId: bot, name: 'Planner' }],
      mayBid: async (id) => id === bot,
      candidate: () => ({ eligible: true, settings: { ...defaultAutoReply(), keywords: ['schedule'] } }),
      conversation: () => ({
        kind: 'group',
        participants: ['user:Alice', 'user:Bob', 'shared_bot:' + bot],
        autoReply: { targets: [bot] },
      }),
      mentionsPerson: () => false,
      original() {
        raw++;
      },
      async transcribe() {
        recognized++;
        return 'schedule a review';
      },
      async speak() {
        spoke++;
        return new Int16Array(48000).fill(1111);
      },
      async permit() {
        return true;
      },
    },
  }),
});
try {
  const a = await join('Alice', 390),
    b = await join('Bob', 1050);
  await click(a, 'Invite Bot');
  await click(a, 'Allow temporary transcript');
  await b.getByText(/Waiting for everyone.*1\/2/).waitFor();
  assert.equal(await btn(b, 'Remove from call').count(), 0);
  await a.evaluate(() => simulation.say());
  await sleep(1200);
  assert.equal(recognized, 0);
  await click(b, 'Allow temporary transcript');
  await a.getByText(/Receiving temporary transcript/).waitFor();
  assert.equal(
    await a.evaluate(
      () => document.querySelector('dialog').scrollWidth <= document.querySelector('dialog').clientWidth,
    ),
    true,
  );
  await a.evaluate(() => simulation.say());
  await sleep(1300);
  assert.equal(spoke, 1);
  assert.equal(raw, 0);
  await click(a, /Allow original audio/);
  await click(b, /Allow original audio/);
  await a.getByText(/Receiving original audio/).waitFor();
  await a.evaluate(() => simulation.say());
  await sleep(1300);
  assert.equal(raw, 1);
  await click(b, /Revoke original audio/);
  await click(a, 'Revoke listening');
  await b.getByText(/Waiting for everyone.*0\/2/).waitFor();
  await a.evaluate(() => simulation.say());
  await sleep(1200);
  assert.equal(raw, 1);
  assert.equal(spoke, 2);
  await click(a, 'Remove from call');
  await btn(a, 'Invite Bot').waitFor();
  await click(b, 'Mute');
  assert.equal(await b.evaluate(() => simulation.track.enabled), false);
  const target = await join('MoveAlice', 390);
  await click(target, 'Move call to this device');
  await btn(a, 'Release and transfer').waitFor();
  assert.equal(await target.evaluate(() => !!simulation.track), false);
  assert.equal(await a.evaluate(() => simulation.track.readyState), 'live');
  await click(a, 'Release and transfer');
  await a.getByText('Call ended').waitFor();
  await btn(target, 'Mute').waitFor();
  assert.equal(await a.evaluate(() => simulation.track.readyState), 'ended');
  assert.equal(await target.evaluate(() => simulation.track.readyState), 'live');
  assert.equal(released, 0);
  for (const [page, lost] of [
    [b, 'stop'],
    [target, 'released'],
  ]) {
    await page.evaluate((lost) => {
      const original = simulation.socket;
      const send = original.send.bind(original);
      original.send = (data) => {
        if (typeof data === 'string' && JSON.parse(data).action === lost) {
          simulation.failed = lost;
          throw Error('Simulated transport loss');
        }
        send(data);
      };
    }, lost);
    await click(page, 'Hang up');
    await page.getByText('Call ended').waitFor({ timeout: 9000 });
    assert.equal(await page.evaluate(() => simulation.failed), lost);
    assert.equal(await page.evaluate(() => simulation.track.readyState), 'ended');
    assert.equal(await page.evaluate(() => simulation.closed), 1);
  }
  assert.equal(released, 2);
  assert.deepEqual(errors, []);
  console.log(
    'Desktop renderer with connect-src none and main relay + Web disconnect recovery, real WebSocket + Rust mix, 3 browser clients, Desktop to Web handoff, consent, deny, raw, revoke, remove, mute, stop OK',
  );
} catch (e) {
  console.error(e.message, errors);
  for (const p of browser.contexts().flatMap((c) => c.pages()))
    console.error((await p.locator('body').innerText()).slice(0, 480));
  process.exitCode = 1;
} finally {
  await browser.close();
  desktop.clear();
  await dispose();
  server.close();
}
