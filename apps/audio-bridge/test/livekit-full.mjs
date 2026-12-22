// Real 32-way SFU fan-out, one decoding process per four virtual clients.
// All receiver subscriptions remain active. Rotate the PCM probe independently
// and verify RTP byte growth for every subscribed stream for the whole run.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import {
  AudioFrame,
  AudioSource,
  AudioStream,
  LocalAudioTrack,
  Room,
  RoomEvent,
  TrackPublishOptions,
  TrackSource,
  dispose,
} from '@livekit/rtc-node';
import { RoomServiceClient } from 'livekit-server-sdk';
import { LiveKitRoom } from '../src/livekitRoom.ts';

assert.equal(process.env.LINGXI_TEST_LIVEKIT, '1');
const count = 32,
  group = 4,
  paths = count * (count - 1);
// All senders run at 50 fps. Independent devices do not share one timer
// interrupt. Keep the synchronized burst as a separate contention test.
const synchronized = process.argv.includes('--synchronized');
const framePhase = (index) => (synchronized ? 0 : (Math.floor(index / group) * 20) / (count / group));
const config = { url: 'ws://127.0.0.1:38960', key: 'devkey', secret: 'secret' };
const admin = new RoomServiceClient('http://127.0.0.1:38960', config.key, config.secret);
const name = (i) => 'Synthetic ' + i;
const tones = Array.from({ length: count }, (_, i) => {
  const w = ((450 + 50 * i) * Math.PI) / 24000;
  const sin = Float64Array.from({ length: 960 }, (_, j) => Math.sin(j * w));
  const cos = Float64Array.from({ length: 960 }, (_, j) => Math.cos(j * w));
  return { sin, cos, pcm: Int16Array.from(sin, (x) => 6000 * x) };
});
const until = async (check, message, ms = 30000) => {
  const end = Date.now() + ms;
  while (!check()) {
    assert(Date.now() < end, message());
    await wait(80);
  }
};
const time = () => Number(process.hrtime.bigint()) / 1e6;

async function worker() {
  const clients = [];
  let stopped = false,
    invalid = 0;
  const init = async ({ index, url, token }) => {
    assert.equal(url, config.url);
    const room = new Room();
    // One tokenRefreshed listener per bound audio track.
    room.setMaxListeners(count + 3);
    const c = { index, room, inputs: new Map(), probes: [], windows: [], starts: [], energy: [], seen: new Set() };
    clients.push(c);
    room.on(RoomEvent.Disconnected, () => {
      if (!stopped) invalid++;
    });
    room.on(RoomEvent.TrackSubscribed, (track, pub, owner) => {
      if (owner.name === 'LingXi Bot') return;
      if (pub.source !== TrackSource.SOURCE_MICROPHONE || owner.name === name(index) || c.inputs.has(owner.identity)) {
        invalid++;
        return;
      }
      c.inputs.set(owner.identity, { track, sid: pub.sid });
    });
    room.on(RoomEvent.TrackUnsubscribed, (_, pub, owner) => {
      if (!stopped && c.inputs.get(owner.identity)?.sid === pub.sid) {
        invalid++;
        c.inputs.delete(owner.identity);
      }
    });
    await room.connect(url, token, { autoSubscribe: false, dynacast: false });
    return { index, sid: room.localParticipant.sid, identity: room.localParticipant.identity };
  };
  async function publish(c) {
    c.source = new AudioSource(48000, 1, 40);
    c.track = LocalAudioTrack.createAudioTrack('mic', c.source);
    await c.room.localParticipant.publishTrack(
      c.track,
      new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }),
    );
  }
  const subscriptions = (c) =>
    [...c.room.remoteParticipants.values()]
      .filter((p) => p.name !== 'LingXi Bot')
      .flatMap((p) => [...p.trackPublications.values()].filter((pub) => pub.source === TrackSource.SOURCE_MICROPHONE));
  async function readStats(c) {
    const { publisherStats, subscriberStats } = await c.room.getRtcStats();
    const flows = new Map();
    let sent = 0,
      lost = 0;
    for (const { stats: s } of [...publisherStats, ...subscriberStats]) {
      if (s.case === 'outboundRtp') sent += Number(s.value.sent?.bytesSent ?? 0);
      if (s.case === 'inboundRtp') {
        flows.set(s.value.stream?.ssrc, Number(s.value.inbound?.bytesReceived ?? 0));
        lost += Number(s.value.received?.packetsLost ?? 0);
      }
    }
    return { flows, sent, lost };
  }
  function probe(c, index, at, cycle) {
    const { sin, cos } = tones[index];
    const audio = new AudioStream(c.inputs.get(c.identities[index]).track, {
      sampleRate: 48000,
      numChannels: 1,
      frameSizeMs: 20,
    });
    const reader = audio.getReader();
    c.reader = reader;
    // Retain counters only. A late tone helps explain a miss but never
    // satisfies the original 850 ms observation window.
    const window = { frames: 0, peakRms: 0, bestTone: 0, firstLateMs: null };
    c.windows[cycle] = window;
    void (async () => {
      while (c.reader === reader && !stopped) {
        const item = await reader.read();
        if (item.done) return;
        const x = item.value.data;
        try {
          const arrived = time();
          const delay = arrived - at;
          if (c.reader !== reader || delay < 0) continue;
          let a = 0,
            b = 0,
            power = 0;
          for (let i = 0; i < x.length; i++) {
            a += x[i] * sin[i];
            b += x[i] * cos[i];
            power += x[i] * x[i];
          }
          const strength = power > 0 ? (2 * (a * a + b * b)) / x.length / power : 0;
          if (delay > 850) {
            if (power > x.length * 1000000 && strength > 0.55) window.firstLateMs ??= Math.round(delay);
            continue;
          }
          window.frames++;
          window.peakRms = Math.max(window.peakRms, Math.round(Math.sqrt(power / x.length)));
          if (power > x.length * 1000000) window.bestTone = Math.max(window.bestTone, +strength.toFixed(4));
          if (power > x.length * 1000000 && strength > 0.55) {
            c.probes.push({ index, cycle, arrived });
            c.energy.push(Math.min(1, strength));
            c.seen.add(index);
            // Stop copying PCM into the Node stream as soon as the tone is
            // identified. This releases the probe, not the SFU subscription.
            await clear(c).catch(() => invalid++);
            return;
          }
        } finally {
          x.fill(0);
        }
      }
    })().catch(() => {
      if (c.reader === reader && !stopped) invalid++;
    });
  }
  async function clear(c) {
    const reader = c.reader;
    c.reader = undefined;
    if (reader) await reader.cancel();
  }
  async function execute(cmd, data) {
    if (cmd === 'join') return Promise.all(data.map(init));
    if (cmd === 'publish') {
      for (const c of clients) await publish(c);
      return;
    }
    if (cmd === 'subscribe') {
      for (const c of clients) {
        await until(
          () => subscriptions(c).length === count - 1,
          () => name(c.index) + ' missing publications',
        );
        c.identities = data;
        for (const pub of subscriptions(c)) pub.setSubscribed(true);
        await wait(100);
      }
      return;
    }
    if (cmd === 'ready') {
      await until(
        () => clients.every((c) => c.inputs.size === count - 1),
        () => clients.map((c) => c.index + '=' + c.inputs.size).join(),
        45000,
      );
      for (const c of clients) {
        for (let i = 0; i < count; i++) assert.equal(c.inputs.has(c.identities[i]), i !== c.index);
        c.before = await readStats(c);
      }
      return clients.reduce((sum, c) => sum + c.inputs.size, 0);
    }
    if (cmd === 'run') {
      const cpu = process.cpuUsage();
      let peak = 0;
      // Each virtual device has an independent capture loop. A backpressured
      // source must not delay the other three devices sharing its Node worker.
      await Promise.all(
        clients.map(async (c) => {
          const phase = framePhase(c.index);
          for (let cycle = 0; cycle < count - 1; cycle++) {
            const begin = data + 1200 * cycle;
            const sender = (c.index + cycle + 1) % count;
            probe(c, sender, begin + framePhase(sender) + 240, cycle);
            for (let tick = 0; tick < 60; tick++) {
              const delay = begin + phase + 20 * tick - time();
              if (delay > 0) await wait(delay);
              const active = tick >= 12 && tick < 40;
              const frame = new AudioFrame(active ? tones[c.index].pcm.slice() : new Int16Array(960), 48000, 1, 960);
              if (tick === 12) c.starts.push(time());
              await c.source.captureFrame(frame);
            }
            await clear(c);
            peak = Math.max(peak, process.memoryUsage().rss);
          }
        }),
      );
      const used = process.cpuUsage(cpu);
      await Promise.all(clients.map((c) => c.source.waitForPlayout()));
      await wait(160);
      const measured = [];
      for (const c of clients) {
        const after = await readStats(c);
        assert.equal(c.inputs.size, count - 1);
        assert.equal(after.flows.size, count - 1, 'expected a separate inbound SSRC for every speaker');
        let rx = 0;
        for (const [ssrc, bytes] of after.flows) {
          const delta = bytes - (c.before.flows.get(ssrc) ?? 0);
          assert(delta > 5000, 'no sustained RTP for a peer');
          rx += delta;
        }
        measured.push({
          arrived: c.seen.size,
          index: c.index,
          starts: c.starts,
          probes: c.probes,
          windows: c.windows,
          quality: c.energy,
          rx,
          tx: after.sent - c.before.sent,
          lost: after.lost - c.before.lost,
        });
      }
      return { measured, invalid, cpu: used.user + used.system, peak, duration: time() - data };
    }
    if (cmd === 'stop') {
      stopped = true;
      const closed = await Promise.allSettled(
        clients.map(async (c) => {
          await clear(c);
          await c.room.disconnect();
          await c.track?.close(true);
        }),
      );
      await dispose();
      assert(closed.every((result) => result.status === 'fulfilled'), 'client release failed');
      return;
    }
    throw Error('unknown operation');
  }
  process.once('disconnect', () => {
    if (!stopped) process.exit(1);
  });
  process.on('message', async ({ cmd, data }) => {
    try {
      const result = await execute(cmd, data);
      process.send({ cmd, result });
    } catch (err) {
      process.send({ cmd, failure: err.name + ': ' + String(err.message).slice(0, 180) });
    }
    if (cmd === 'stop') process.disconnect();
  });
}
async function parent() {
  let finished = false;
  const id = randomUUID(),
    seats = [],
    workers = [],
    invalid = [];
  const media = await LiveKitRoom.open(config, id, () => {
    if (!finished) invalid.push('room lost');
  });
  const launch = () => {
    const child = fork(new URL(import.meta.url), synchronized ? ['--worker', '--synchronized'] : ['--worker'], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    workers.push(child);
    return child;
  };
  const send = (child, cmd, data, ms = 60000) =>
    new Promise((resolve, reject) => {
      const clean = () => {
        clearTimeout(deadline);
        child.off('message', answer);
        child.off('exit', exit);
      };
      const exit = () => {
        clean();
        reject(Error(cmd + ' worker exited'));
      };
      const answer = (m) => {
        if (m.cmd !== cmd) return;
        clean();
        if (m.failure) reject(Error(cmd + ' ' + m.failure));
        else resolve(m.result);
      };
      const deadline = setTimeout(() => {
        clean();
        reject(Error(cmd + ' timeout'));
      }, ms);
      child.on('message', answer);
      child.once('exit', exit);
      if (!child.connected) return exit();
      child.send({ cmd, data });
    });
  try {
    const identities = [];
    for (let i = 0; i < count; i += group) {
      const child = launch(),
        grants = [];
      for (let j = i; j < i + group; j++) {
        const seat = media.seat(
          name(j),
          () => invalid.push('unauthorized listening'),
          () => {
            if (!finished) invalid.push('seat lost');
          },
        );
        seats.push(seat);
        grants.push({ index: j, ...(await seat.ticket()) });
      }
      for (const { index, identity, sid } of await send(child, 'join', grants)) {
        await seats[index].confirm(sid);
        identities[index] = identity;
      }
    }
    assert.equal(new Set(identities).size, count);
    console.log('LIVEKIT_JOINED', identities.length);
    await Promise.all(workers.map((child) => send(child, 'publish')));
    console.log('LIVEKIT_PUBLISHED', count);
    for (const child of workers) await send(child, 'subscribe', identities);
    const ready = await Promise.all(workers.map((child) => send(child, 'ready')));
    assert.equal(
      ready.reduce((a, b) => a + b),
      paths,
    );
    console.log('LIVEKIT_ALL_SUBSCRIBED', paths);
    const start = time() + 1200;
    const runs = await Promise.all(workers.map((child) => send(child, 'run', start, 90000)));
    const stats = runs.flatMap((r) => r.measured);
    const duration = Math.max(...runs.map((r) => r.duration));
    // All workers share the same monotonic host clock. Compare a decoded
    // tone with its publishing client's actual SDK capture call, not a timer.
    const starts = new Map(stats.map((s) => [s.index, s.starts]));
    const delays = stats
      .flatMap((s) => s.probes.map(({ arrived, index, cycle }) => arrived - starts.get(index)[cycle]))
      .sort((a, b) => a - b);
    const incomplete = [];
    let maxStartLag = 0;
    for (const s of stats) {
      const received = new Set(s.probes.map((p) => p.cycle));
      for (let cycle = 0; cycle < count - 1; cycle++) {
        const index = (s.index + cycle + 1) % count;
        const lag = Math.round(starts.get(index)[cycle] - (start + 1200 * cycle + framePhase(index) + 240));
        maxStartLag = Math.max(maxStartLag, lag);
        if (!received.has(cycle)) {
          incomplete.push({ receiver: s.index, sender: index, cycle, lag, ...s.windows[cycle] });
        }
      }
    }
    console.log(
      'LIVEKIT_LOAD_TIMING',
      JSON.stringify({
        synchronized,
        maxStartLag,
        lost: stats.reduce((n, s) => n + s.lost, 0),
        missing: incomplete.length,
        noFrames: incomplete.filter((s) => !s.frames).length,
        late: incomplete.filter((s) => s.firstLateMs !== null).length,
        sample: incomplete.slice(0, 16),
      }),
    );
    assert.equal(delays.length, paths, 'missing decoded tones');
    assert(delays.every((ms) => Number.isFinite(ms) && ms >= 0), 'stale tone from previous cycle');
    assert(delays.every((ms) => ms <= 850), 'decoded tone exceeded the capture-to-receive deadline');
    const energies = stats.flatMap((s) => s.quality).sort((a, b) => a - b);
    const sum = (key) => stats.reduce((a, s) => a + s[key], 0);
    assert.equal(stats.length, count);
    assert.deepEqual(invalid, []);
    assert(runs.every((r) => r.invalid === 0));
    console.log(
      'LIVEKIT_SFU_32',
      JSON.stringify({
        clients: count,
        synchronized,
        max_ms: Math.round(delays.at(-1)),
        publishers: count,
        receivers: count,
        paths,
        arrived: sum('arrived'),
        p50_ms: Math.round(delays[Math.ceil(delays.length * 0.5) - 1]),
        p95_ms: Math.round(delays[Math.ceil(delays.length * 0.95) - 1]),
        duration_ms: Math.round(duration),
        publisher_kbps: +((sum('tx') * 8) / duration / count).toFixed(2),
        receiver_kbps: +((sum('rx') * 8) / duration / count).toFixed(2),
        lost: sum('lost'),
        median_tone_energy: +energies[Math.floor(energies.length / 2)].toFixed(4),
        worker_cpu_percent: Math.round(runs.reduce((a, r) => a + r.cpu, 0) / duration / 10),
        worker_peak_sum_mib: Math.round(runs.reduce((a, r) => a + r.peak, 0) / 1048576),
      }),
    );
    assert.equal(sum('arrived'), paths);
  } finally {
    finished = true;
    const closed = await Promise.allSettled(workers.map((c) => send(c, 'stop', null, 5000)));
    for (const c of workers) if (c.exitCode === null) c.kill();
    const released = await Promise.allSettled(seats.map((s) => s.close()));
    try {
      await media.close();
      assert.equal((await admin.listRooms(['voice-' + id])).length, 0);
      assert(closed.every((result) => result.status === 'fulfilled'), 'worker release failed');
      assert(released.every((result) => result.status === 'fulfilled'), 'seat release failed');
      console.log('LIVEKIT_RELEASED', released.length);
    } finally {
      await dispose();
    }
  }
}
if (process.argv.includes('--worker')) await worker();
else await parent();
