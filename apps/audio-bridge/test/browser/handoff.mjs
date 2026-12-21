import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { voiceSeat } from '../../../firebase/src/voice-seat.mjs';
import { AccountCalls } from '../../../electron/src/main/audio/accountCalls.ts';
import { BotLiveRelay } from '../../../electron/src/main/audio/botLiveRelay.ts';
import { VoiceExchange } from '../../../electron/src/main/audio/voiceExchange.ts';
import { PeerHost } from '../../../electron/src/main/remoteControl/peerHost.ts';
import { chromium, chrome, electron, buildSync } from './environment.mjs';
const fromFirebase = createRequire(new URL('../../../firebase/package.json', import.meta.url));
const { initializeApp, deleteApp } = fromFirebase('firebase-admin/app');
const { getFirestore } = fromFirebase('firebase-admin/firestore');
const rtc = buildSync({
  absWorkingDir: electron,
  write: false,
  bundle: true,
  format: 'iife',
  platform: 'browser',
  entryPoints: ['src/renderer/remoteRtc/main.ts'],
}).outputFiles[0].text;
async function until(f) {
  const deadline = Date.now() + 14000;
  while (!f()) {
    if (Date.now() > deadline) throw Error('waiting for ' + f);
    await sleep(25);
  }
}
test(
  'two hosts negotiate a real isolated data channel over Firestore, retaining the first model',
  { timeout: 47000 },
  async (t) => {
    assert.match(process.env.FIRESTORE_EMULATOR_HOST ?? '', /^127\.0\.0\.1:\d+$/);
    const app = initializeApp({ projectId: 'demo-lingxi-voice6' });
    const account = 'synthetic-' + randomUUID();
    const db = getFirestore(app);
    const browser = await chromium.launch({
      executablePath: chrome,
      headless: true,
      args: [
        '--mute-audio',
        '--disable-background-networking',
        '--disable-sync',
        '--disable-extensions',
        '--no-first-run',
        '--no-proxy-server',
        '--allow-loopback-in-peer-connection',
        '--disable-features=WebRtcHideLocalIpsWithMdns',
      ],
    });
    const all = [];
    const writes = new Set(),
      listeners = new Set();
    t.after(async () => {
      for (const p of all) p.dispose();
      await browser.close();
      assert.equal(listeners.size, 0);
      await Promise.allSettled([...writes]);
      await db.terminate();
      await deleteApp(app);
    });
    const fake = {
      async voiceSeat(uid, m) {
        const write = voiceSeat(db, uid, m);
        writes.add(write);
        try {
          return await write;
        } finally {
          writes.delete(write);
        }
      },
      async firestore() {
        return {
          db,
          sdk: {
            doc: (_, ...p) => db.doc(p.join('/')),
            onSnapshot: (doc, _, cb, fail) => {
              const off = doc.onSnapshot((s) => cb({ metadata: {}, data: () => s.data() }), fail);
              listeners.add(off);
              return () => {
                listeners.delete(off);
                off();
              };
            },
          },
        };
      },
    };
    let opens = 0,
      ends = 0;
    const frames = [];
    const ctx = await browser.newContext({ permissions: [], serviceWorkers: 'block' });
    async function side(name) {
      const page = await ctx.newPage();
      await page.route('https://fixture.invalid/', (r) =>
        r.fulfill({ body: '<body></body>', contentType: 'text/html' }),
      );
      await page.goto('https://fixture.invalid/');
      await page.route('**/*', (r) => r.abort());
      page.on('pageerror', (e) => console.error(e.message));
      let receive;
      await page.exposeFunction('packet', (m) => {
        // Limit ICE in this fixture to loopback. No external STUN or TURN.
        if (m.sdp)
          m.sdp = m.sdp.replace(/^(a=candidate:\S+ \d+ udp \d+ )([\d.]+)( \d+ typ host.*)$/gim, '$1127.0.0.1$3');
        if (m.data) m.data = Uint8Array.from(m.data).buffer;
        receive(m);
      });
      await page.addScriptTag({ content: rtc });
      await page.evaluate(() => {
        const c = new MessageChannel();
        window.postMessage('lingxi-remote-rtc-port', '*', [c.port2]);
        window.peer = c.port1;
        peer.onmessage = ({ data: m }) => {
          if (m.data) m.data = Array.from(new Uint8Array(m.data));
          window.packet(m);
        };
      });
      const peers = new PeerHost({
        createWindow: () => ({
          async open() {
            return {
              post(m) {
                if (m.data) m = { ...m, data: Array.from(new Uint8Array(m.data)) };
                void page
                  .evaluate((x) => {
                    if (x.data) x.data = Uint8Array.from(x.data).buffer;
                    peer.postMessage(x);
                  }, m)
                  .catch(() => {});
              },
              onMessage(f) {
                receive = f;
              },
            };
          },
          close() {},
          onGone() {},
        }),
      });
      all.push(peers);
      let notify, op;
      const events = [];
      const host = new AccountCalls(
        new BotLiveRelay(
          async () => ({
            target: { sessionId: name, model: 'model-x', botId: 'bot-A', profileId: 'p', accountScope: 'acct' },
            current: () => true,
            start(id) {
              opens++;
              op = id;
              notify(
                JSON.stringify({
                  type: 'session_ready',
                  sessionId: name,
                  operationId: op,
                  model: 'model-x',
                  isolated: false,
                  requestedProfileId: 'p',
                  profileId: 'exec',
                  accountScope: 'acct',
                  inputFormat: { channels: 1, encoding: 'pcm16', sampleRateHz: 16000 },
                }),
              );
            },
            runtime: {
              onRealtimeAudioEvent(cb) {
                notify = cb;
                return () => {};
              },
              realtimeAudioInput(body) {
                frames.push(JSON.parse(body));
              },
              stopRealtimeAudio() {
                ends++;
              },
            },
          }),
          async () => true,
        ),
      );
      let connection;
      const exchange = new VoiceExchange(fake, peers, []);
      const dial = exchange.dial.bind(exchange);
      exchange.dial = async (...args) => (connection = await dial(...args));
      host.bind(exchange);
      const endpoint = {
        uid: account,
        session: name,
        device: name,
        connection: name,
        label: name,
        current: () => true,
        publish: (e) => {
          events.push(e);
        },
      };
      const ticket = randomUUID();
      return {
        rpc: (action, x = {}) => host.receive(endpoint, { ticket, action, ...x }),
        events,
        host,
        unplug: () => connection.close('Simulated link loss'),
      };
    }
    const a = await side('Alpha'),
      b = await side('Beta');
    const p = await a.rpc('probe');
    await a.rpc('start', { stamp: p.stamp });
    assert.equal(opens, 1);
    const receipt = { captureClosed: true, playbackClosed: true };
    await until(() => a.events.some((e) => e.type === 'ready'));
    const beat = setInterval(() => a.rpc('beat').catch(() => {}), 3000);
    t.after(() => clearInterval(beat));
    const q = await b.rpc('probe');
    assert.match(q.from, /Alpha/);
    await b.rpc('take', { stamp: q.stamp });
    await until(() => a.events.some((e) => e.type === 'offer'));
    assert.ok(!b.events.some((e) => e.type === 'ready'));
    const request = a.events.find((e) => e.type === 'offer').request;
    await assert.rejects(a.rpc('release', { ...receipt, request, captureClosed: false }));
    assert.equal(b.events.length, 0);
    await a.rpc('release', { ...receipt, request });
    clearInterval(beat);
    await until(() => b.events.some((e) => e.type === 'ready'));
    const epoch = b.events.at(-1).epoch;
    await b.rpc('input', { epoch, seq: 0, pcm: 'AQI=' });
    await assert.rejects(a.rpc('input', { epoch: 1, seq: 0, pcm: 'AQI=' }));
    assert.equal(frames.at(-1).type, 'audio');
    assert.equal(opens, 1);
    assert.equal(ends, 0);
    b.unplug();
    await until(() => b.events.some((e) => e.type === 'closed') && ends === 1);
    assert.ok(a.host.active && b.host.active);
    assert.ok((await voiceSeat(db, account, { action: 'inspect' })).id);
    await assert.rejects(b.rpc('end', { ...receipt, playbackClosed: false }));
    await b.rpc('end', receipt);
    assert.equal(ends, 1);
    assert.equal(a.host.active, false);
    assert.equal(b.host.active, false);
    assert.deepEqual(await voiceSeat(db, account, { action: 'inspect' }), { available: true });
  },
);
