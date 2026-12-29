import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { AccountCalls } from '../src/main/audio/accountCalls';
import { BotLiveRelay, type LiveRoute, type LiveEndpoint } from '../src/main/audio/botLiveRelay';
import type { Exchange, Listing } from '../src/main/audio/voiceExchange';
import type { PeerLink } from '../src/main/remoteControl/peerHost';

type Packet = Record<string, unknown>;
const receipt = { captureClosed: true, playbackClosed: true };
function linkPair() {
  const receivers = new Map<number, (fragment: Uint8Array) => void>();
  const listeners: Array<(reason: string) => void> = [];
  let connected = true;
  const side = (index: number): PeerLink => ({
    connId: randomUUID(),
    candidate: undefined,
    get connected() {
      return connected;
    },
    onFragment(handle) {
      receivers.set(index, handle);
    },
    sendFragment(data) {
      if (!connected) throw Error('offline');
      const copy = data.slice();
      queueMicrotask(() => {
        if (connected) receivers.get(1 - index)?.(copy);
      });
    },
    onState(cb) {
      cb('connected');
    },
    onClose(cb) {
      listeners.push(cb);
    },
    close(reason) {
      if (!connected) return;
      connected = false;
      listeners.forEach((cb) => cb(reason));
    },
  });
  return [side(0), side(1)] as const;
}

function fixture(publishing?: (label: string) => Promise<void>, clock?: () => number) {
  let seat: Listing | undefined, accept: ((link: PeerLink, label: string) => void) | undefined;
  let last: PeerLink | undefined,
    opens = 0,
    stops = 0;
  const exchange: Exchange = {
    async inspect() {
      return seat;
    },
    async reserve(e, bot, model, attach) {
      if (seat) throw Error('occupied');
      const current = (seat = { id: randomUUID(), bot, model, label: e.label, ready: false });
      accept = attach;
      return {
        async publish(label) {
          if (publishing) await publishing(label);
          assert.equal(current, seat);
          Object.assign(current, { ready: true, label });
        },
        async release() {
          assert.equal(current, seat);
          seat = undefined;
        },
      };
    },
    async dial(uid, listing, label) {
      assert.ok(seat?.ready && seat.id === listing.id && uid === 'me');
      const [a, b] = linkPair();
      accept!(a, label);
      last = b;
      return b;
    },
  };
  function device(name: string) {
    let emit = (_: string) => {};
    let operation = '';
    const events: Packet[] = [];
    const route: LiveRoute = {
      target: {
        sessionId: name,
        model: 'voice',
        botId: 'bot',
        botRevision: 1,
        revision: 1,
        profileId: 'p',
        accountScope: 'acct',
      },
      botName: 'Planner',
      current: () => true,
      start(operationId) {
        operation = operationId;
        opens++;
        emit(
          JSON.stringify({
            operationId,
            type: 'session_ready',
            sessionId: name,
            model: 'voice',
            requestedProfileId: 'p',
            profileId: 'x',
            accountScope: 'acct',
            isolated: false,
            continuousAudio: false,
            inputFormat: { encoding: 'pcm16', channels: 1, sampleRateHz: 16000 },
          }),
        );
      },
      runtime: {
        sessionId: name,
        realtimeAudioSupported: true,
        startRealtimeAudio() {
          throw Error('unexpected');
        },
        onRealtimeAudioEvent(cb) {
          emit = cb;
          return () => {};
        },
        stopRealtimeAudio() {
          stops++;
        },
        realtimeAudioInput() {},
      },
    };
    const host = new AccountCalls(
      new BotLiveRelay(
        async () => route,
        async () => true,
        clock,
      ),
    );
    host.bind(exchange);
    const e: LiveEndpoint = {
      uid: 'me',
      device: name,
      session: name,
      connection: name,
      label: name,
      current: () => true,
      publish: (p) => events.push(p),
    };
    const ticket = randomUUID();
    const rpc = (action: string, params: Packet = {}) =>
      host.receive(e, { action, ticket, ...params }) as Promise<Packet>;
    return {
      host,
      events,
      rpc,
      audio() {
        emit(
          JSON.stringify({
            operationId: operation,
            sessionId: name,
            type: 'audio_delta',
            encoding: 'pcm16',
            channels: 1,
            sampleRateHz: 16000,
            audioBase64: 'AQI=',
          }),
        );
      },
    };
  }
  const a = device('alpha'),
    b = device('beta');
  async function handoff() {
    const first = await a.rpc('probe');
    await a.rpc('start', { stamp: first.stamp });
    const next = await b.rpc('probe');
    assert.equal(next.from, 'alpha · Planner');
    await b.rpc('take', { stamp: next.stamp });
    await setImmediate();
    const request = a.events.find((p) => p.type === 'offer')?.request;
    assert.ok(request);
    await assert.rejects(a.rpc('release', { ...receipt, request, playbackClosed: false }));
    assert.equal(b.events.length, 0);
    await a.rpc('release', { ...receipt, request });
    await setImmediate();
    assert.equal(b.events.at(-1)?.type, 'ready');
    assert.equal(b.events.at(-1)?.epoch, 2);
    assert.equal(opens, 1);
    await assert.rejects(a.rpc('input', { epoch: 1, seq: 0, pcm: 'AQI=' }));
  }
  return { a, b, handoff, lose: () => last!.close('offline'), counts: () => ({ opens, stops }), seat: () => seat };
}

test('a remote handoff timeout clears only the waiting host and permits a second request', async (t) => {
  let now = 0;
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { a, b, seat, counts } = fixture(undefined, () => now);
  await a.rpc('start', { stamp: (await a.rpc('probe')).stamp });
  await b.rpc('take', { stamp: (await b.rpc('probe')).stamp });
  await setImmediate();
  assert.equal(a.events.at(-1)?.type, 'offer');
  now = 11000;
  await a.rpc('beat');
  now = 21000;
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(b.events.at(-1)?.type, 'closed');
  assert.equal((await b.rpc('end', receipt)).closed, true);
  assert.equal(b.host.active, false);
  assert.equal(seat()?.label, 'alpha');
  await b.rpc('take', { stamp: (await b.rpc('probe')).stamp });
  await setImmediate();
  assert.equal(a.events.filter((e) => e.type === 'offer').length, 2);
  await b.rpc('end', receipt);
  assert.equal(counts().opens, 1);
  await a.rpc('end', receipt);
  assert.equal(seat(), undefined);
});

test('two valid probes race for one account and only one model starts', async () => {
  const { a, b, counts, seat } = fixture();
  const [one, two] = await Promise.all([a.rpc('probe'), b.rpc('probe')]);
  const results = await Promise.allSettled([
    a.rpc('start', { stamp: one.stamp }),
    b.rpc('start', { stamp: two.stamp }),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(counts().opens, 1);
  await (a.host.active ? a : b).rpc('end', receipt);
  assert.equal(seat(), undefined);
});

test('cancelling a remote request withdraws it at the origin without closing the first device', async () => {
  const { a, b, seat, counts } = fixture();
  const first = await a.rpc('probe');
  await a.rpc('start', { stamp: first.stamp });
  const offer = await b.rpc('probe');
  await b.rpc('take', { stamp: offer.stamp });
  await setImmediate();
  assert.equal(a.events.at(-1)?.type, 'offer');
  await b.rpc('end', receipt);
  assert.equal(a.events.at(-1)?.type, 'withdrawn');
  assert.equal(b.host.active, false);
  assert.ok(seat());
  assert.deepEqual(counts(), { opens: 1, stops: 0 });
  await a.rpc('end', receipt);
});

test('cross-host handoff preserves the Agent and requires both release flags', async () => {
  const f = fixture();
  await f.handoff();
  await f.b.rpc('end', receipt);
  assert.equal(f.seat(), undefined);
  assert.deepEqual(f.counts(), { opens: 1, stops: 1 });
  assert.equal(f.a.host.active || f.b.host.active, false);
});

test('losing the channel after takeover cuts output without claiming a confirmed hangup', async () => {
  const f = fixture();
  await f.handoff();
  f.lose();
  assert.equal(f.counts().stops, 1);
  assert.equal(f.b.events.at(-1)?.type, 'closed');
  assert.equal(
    f.b.events.some((e) => 'proof' in e),
    false,
  );
  await assert.rejects(f.b.rpc('end', { ...receipt, captureClosed: false }));
  assert.ok(f.seat());
  assert.ok(f.a.host.active && f.b.host.active);
  await f.b.rpc('end', receipt);
  assert.equal(f.seat(), undefined);
  assert.equal(f.a.host.active || f.b.host.active, false);
  assert.deepEqual(f.counts(), { opens: 1, stops: 1 });
});

test('a slow account publication gates both directions until the grant is committed', async () => {
  let publish!: () => void;
  const delayed = new Promise<void>((resolve) => {
    publish = resolve;
  });
  const f = fixture(() => delayed);
  const { a } = f;
  await a.rpc('start', { stamp: (await a.rpc('probe')).stamp });
  a.audio();
  await assert.rejects(a.rpc('input', { epoch: 1, seq: 0, pcm: 'AQI=' }));
  assert.equal(a.events.length, 0);
  publish();
  await setImmediate();
  a.audio();
  assert.deepEqual(
    a.events.map((p) => p.type),
    ['ready', 'audio'],
  );
  await a.rpc('end', receipt);
  assert.equal(f.seat(), undefined);
});

test('a failed publication never waits for devices that were not activated', async () => {
  const f = fixture(async () => {
    throw Error('offline');
  });
  await f.a.rpc('start', { stamp: (await f.a.rpc('probe')).stamp });
  await setImmediate();
  assert.deepEqual(
    f.a.events.map((p) => p.type),
    ['closed'],
  );
  assert.equal(f.a.host.active, false);
  assert.equal(f.seat(), undefined);
  assert.deepEqual(f.counts(), { opens: 1, stops: 1 });
});

test('losing the destination during publication cannot strand a cross-host handoff', async () => {
  let publish!: () => void;
  const delayed = new Promise<void>((resolve) => {
    publish = resolve;
  });
  const f = fixture(async (label) => {
    if (label === 'beta') await delayed;
  });
  const { a, b } = f;
  await a.rpc('start', { stamp: (await a.rpc('probe')).stamp });
  await setImmediate();
  await b.rpc('take', { stamp: (await b.rpc('probe')).stamp });
  await setImmediate();
  await a.rpc('release', { ...receipt, request: a.events.at(-1)?.request });
  f.lose();
  publish();
  await setImmediate();
  assert.equal(
    b.events.some((e) => e.type === 'ready'),
    false,
  );
  assert.equal(a.host.active || b.host.active, false);
  assert.equal(f.seat(), undefined);
  assert.deepEqual(f.counts(), { opens: 1, stops: 1 });
});
