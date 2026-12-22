// Explicitly run against a private dev server, never a configured account.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  AudioFrame,
  AudioSource,
  AudioStream,
  Room,
  RoomEvent,
  TrackSource,
  LocalAudioTrack,
  TrackPublishOptions,
  dispose,
} from '@livekit/rtc-node';
import { RoomServiceClient } from 'livekit-server-sdk';
import { LiveKitRoom } from '../src/livekitRoom.ts';
assert.equal(process.env.LINGXI_TEST_LIVEKIT, '1');
assert(
  process.argv.slice(2).every((flag) => flag === '--ring'),
  'For 32-way mutual subscriptions run livekit-full.mjs',
);
const config = { url: 'ws://127.0.0.1:38960', key: 'devkey', secret: 'secret' };
const id = randomUUID();
const admin = new RoomServiceClient('http://127.0.0.1:38960', config.key, config.secret);
const clients = [],
  peaks = [],
  errors = [];
const n = 32;
let start = 0,
  pulse = -1,
  finished = false;
function sample() {
  const { rss } = process.memoryUsage();
  peaks.push(rss);
}
const media = await LiveKitRoom.open(config, id, () => errors.push('room lost'));
async function totals() {
  let sent = 0,
    received = 0,
    lost = 0,
    peakJitter = 0;
  await Promise.all(
    clients.map(async ({ room }, index) => {
      const { publisherStats, subscriberStats } = await room.getRtcStats();
      const streams = [...publisherStats, ...subscriberStats];
      for (const { stats: s } of streams) if (s.case === 'outboundRtp') sent += Number(s.value.sent?.bytesSent ?? 0);
      if (!ring && index === 0) return;
      for (const { stats: s } of streams)
        if (s.case === 'inboundRtp') {
          const bytes = Number(s.value.inbound?.bytesReceived ?? 0);
          received += bytes;
          lost += Number(s.value.received?.packetsLost ?? 0);
          peakJitter = Math.max(peakJitter, s.value.received?.jitter ?? 0);
        }
    }),
  );
  return { sent, received, lost, peakJitter };
}
function probe(c, track, index) {
  const { sin, cos } = inputs[index];
  const reader = new AudioStream(track, { sampleRate: 48000, numChannels: 1, frameSizeMs: 20 }).getReader();
  c.readers.push(reader);
  void (async () => {
    while (!finished) {
      const item = await reader.read();
      if (item.done) return;
      const x = item.value.data;
      try {
        if (pulse < 0 || finished) continue;
        const key = pulse * n + index;
        if (c.onsets.has(key)) continue;
        let a = 0,
          b = 0,
          total = 0;
        for (let i = 0; i < x.length; i++) {
          a += x[i] * cos[i];
          b += x[i] * sin[i];
          total += x[i] * x[i];
        }
        if (total > 960 * 1e6) {
          const energy = Math.min(1, (2 * (a * a + b * b)) / (x.length * total));
          if (energy > 0.55) {
            c.onsets.set(key, performance.now() - start);
            c.levels.push(energy);
          }
        }
      } finally {
        x.fill(0);
      }
    }
  })().catch(() => {
    if (!finished) errors.push('track closed');
  });
}
const ring = process.argv.includes('--ring');
const cycles = 5;
const inputs = Array.from({ length: n }, () => {
  const hz = 500;
  const sin = Float64Array.from({ length: 960 }, (_, i) => Math.sin((i * Math.PI * hz) / 24000));
  const cos = Float64Array.from({ length: 960 }, (_, i) => Math.cos((i * Math.PI * hz) / 24000));
  return { sin, cos, tone: Int16Array.from(sin, (v) => 6000 * v) };
});
const sources = [],
  tracks = [];
try {
  const setup = performance.now();
  for (let base = 0; base < n; base += 4) {
    await Promise.all(
      Array.from({ length: 4 }, async (_, j) => {
        const name = 'Synthetic ' + (base + j);
        const seat = media.seat(
          name,
          () => errors.push('not authorized to transcribe'),
          () => {
            if (!finished) errors.push('seat lost');
          },
        );
        const room = new Room();
        const c = {
          name,
          seat,
          room,
          index: base + j,
          onsets: new Map(),
          levels: [],
          subscriptions: new Map(),
          readers: [],
        };
        clients.push(c);
        const upstream = 'Synthetic ' + ((base + j + n - 1) % n);
        if (ring)
          room.on(RoomEvent.TrackPublished, (publication, participant) => {
            if (participant.name === upstream && publication.source === TrackSource.SOURCE_MICROPHONE)
              publication.setSubscribed(true);
          });
        room.on(RoomEvent.TrackSubscribed, (track, pub, p) => {
          if (p.name === 'LingXi Bot') return;
          if (ring && p.name !== upstream) errors.push('wrong stream');
          const index = Number(p.name?.split(' ')[1]);
          if (
            !Number.isSafeInteger(index) ||
            !inputs[index] ||
            p.name === name ||
            p.name !== 'Synthetic ' + index ||
            c.subscriptions.has(p.identity) ||
            pub.source !== TrackSource.SOURCE_MICROPHONE
          ) {
            errors.push('unexpected subscription');
            return;
          }
          c.subscriptions.set(p.identity, { sid: pub.sid, index, track });
          probe(c, track, index);
        });
        room.on(RoomEvent.TrackUnsubscribed, (_, pub, p) => {
          if (finished || p.name === 'LingXi Bot') return;
          if (c.subscriptions.get(p.identity)?.sid === pub.sid) c.subscriptions.delete(p.identity);
        });
        const grant = await seat.ticket();
        await room.connect(grant.url, grant.token, { autoSubscribe: !ring, dynacast: false });
        await seat.confirm(room.localParticipant.sid);
      }),
    );
  }
  const speakers = ring ? clients : clients.slice(0, 1);
  const others = ring ? clients : clients.slice(1);
  for (const c of speakers) {
    const src = new AudioSource(48000, 1, 40);
    sources.push(src);
    const track = LocalAudioTrack.createAudioTrack('simulated-mic', src);
    tracks.push(track);
    await c.room.localParticipant.publishTrack(
      track,
      new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }),
    );
  }
  const expected = 1;
  const paths = expected * others.length;
  const until = performance.now() + 45000;
  const subscribed = () => others.reduce((v, c) => v + c.subscriptions.size, 0);
  while (subscribed() < paths && performance.now() < until && !errors.length) await sleep(80);
  assert.equal(subscribed(), paths, 'missing audio subscriptions');
  for (const c of others) {
    assert.equal(c.subscriptions.size, expected);
  }
  console.log('LIVEKIT_SUBSCRIPTIONS_READY', paths);
  const before = await totals();

  const t0 = performance.now(),
    cpu = process.cpuUsage();
  for (let i = 0; i < cycles * 60; i++) {
    const phase = i % 60;
    if (phase === 12) {
      start = performance.now();
      pulse++;
    }
    if (!phase) {
      sample();
    }
    const active = phase >= 12 && phase < 40;
    await Promise.all(
      sources.map((src, idx) => {
        const data = active ? inputs[idx].tone.slice() : new Int16Array(960);
        return src.captureFrame(new AudioFrame(data, 48000, 1, 960));
      }),
    );
  }
  await Promise.all(sources.map((src) => src.waitForPlayout()));
  await sleep(120);
  const elapsed = performance.now() - t0;
  const used = process.cpuUsage(cpu);
  const after = await totals();
  const values = others.flatMap((c) => [...c.onsets.values()]).sort((a, b) => a - b);
  const quality = others.flatMap((c) => c.levels).sort((a, b) => a - b);
  assert.equal(subscribed(), paths);
  assert.deepEqual(errors, []);
  assert(after.sent > before.sent && after.received > before.received);
  console.log(
    'LIVEKIT_SFU_32',
    JSON.stringify({
      clients: n,
      paths,
      expected_onsets: cycles * others.length,
      publishers: speakers.length,
      receivers: others.length,
      setup_ms: Math.round(t0 - setup),
      duration_ms: Math.round(elapsed),
      arrived: values.length,
      p50_ms: Math.round(values[Math.ceil(values.length * 0.5) - 1]),
      p95_ms: Math.round(values[Math.ceil(values.length * 0.95) - 1]),
      publisher_kbps: +(((after.sent - before.sent) * 8) / elapsed / speakers.length).toFixed(2),
      receiver_kbps: +(((after.received - before.received) * 8) / elapsed / others.length).toFixed(2),
      lost: after.lost - before.lost,
      median_tone_energy: +quality[Math.floor(quality.length / 2)].toFixed(4),
      process_cpu_percent: Math.round((used.user + used.system) / elapsed / 10),
      process_peak_mib: Math.round(Math.max(...peaks) / 1048576),
    }),
  );
  assert.equal(values.length, cycles * others.length, 'missing source-specific tones');
} finally {
  finished = true;
  await Promise.allSettled(
    clients.map(async (c) => {
      await c.seat.close();
      await c.room.disconnect();
    }),
  );
  await Promise.allSettled(tracks.map((track) => track.close(true)));
  await media.close();
  assert(!(await admin.listRooms(['voice-' + id])).length);
  await dispose();
}
