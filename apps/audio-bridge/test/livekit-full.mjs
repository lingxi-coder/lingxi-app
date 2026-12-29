// Keep all 32 x 31 remote audio streams open. Check the source tone on
// every stream in every cycle, as well as the continuous PCM delivery.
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
  TrackSource,
  dispose,
} from '@livekit/rtc-node';
import { RoomServiceClient } from 'livekit-server-sdk';
import { LiveKitRoom, speechPublishOptions } from '../src/livekitRoom.ts';
import { classifyProbe, completeStream, detectTone } from './livekitTiming.mjs';

assert.equal(process.env.LINGXI_TEST_LIVEKIT, '1');
const count = 32,
  // Each SDK worker services all tracks on one event loop. Limit a burst
  // to 62 inbound tracks per process without shedding subscriptions.
  group = 2,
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
// Every cycle has a distinct tone for a given SSRC. A buffered previous
// cycle cannot be mistaken for a late start of this one.
const toneAt = (index, cycle) => tones[(index + cycle) % count];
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
    const c = {
      index,
      room,
      inputs: new Map(),
      readers: new Set(),
      probes: [],
      streams: [],
      starts: [],
      energy: [],
      seen: new Set(),
    };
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
    // A paced virtual microphone needs headroom when the SDK thread is
    // descheduled. This is a capacity, not a pre-roll. Keep events on their
    // original wall-clock deadlines, including during a burst.
    c.source = new AudioSource(48000, 1, 200);
    c.track = LocalAudioTrack.createAudioTrack('mic', c.source);
    await c.room.localParticipant.publishTrack(c.track, speechPublishOptions());
  }
  const subscriptions = (c) =>
    [...c.room.remoteParticipants.values()]
      .filter((p) => p.name !== 'LingXi Bot')
      .flatMap((p) => [...p.trackPublications.values()].filter((pub) => pub.source === TrackSource.SOURCE_MICROPHONE));
  function selectedCandidate(entries) {
    const records = entries.map(({ stats }) => stats.value);
    const selected = records.find((s) => s.transport?.selectedCandidatePairId)?.transport.selectedCandidatePairId;
    if (!selected) return;
    const pair = records.find((s) => s.rtc?.id === selected)?.candidatePair;
    if (!pair?.remoteCandidateId) return;
    return records.find((s) => s.rtc?.id === pair.remoteCandidateId)?.candidate;
  }
  async function readStats(c) {
    const { publisherStats, subscriberStats } = await c.room.getRtcStats();
    const flows = new Map();
    let sent = 0, txPackets = 0, rxPackets = 0, discarded = 0, samples = 0, jitter = 0,
      lost = 0,
      delay = 0,
      emitted = 0,
      decodeTime = 0, processingDelay = 0, targetDelay = 0, concealed = 0;
    for (const { stats: s } of [...publisherStats, ...subscriberStats]) {
      if (s.case === 'outboundRtp') {
        sent += Number(s.value.sent?.bytesSent ?? 0);
        txPackets += Number(s.value.sent?.packetsSent ?? 0);
      }
      if (s.case === 'inboundRtp') {
        flows.set(s.value.stream?.ssrc, Number(s.value.inbound?.bytesReceived ?? 0));
        lost += Number(s.value.received?.packetsLost ?? 0);
        rxPackets += Number(s.value.received?.packetsReceived ?? 0);
        jitter += Number(s.value.received?.jitter ?? 0);
        discarded += Number(s.value.inbound?.packetsDiscarded ?? 0);
        samples += Number(s.value.inbound?.totalSamplesReceived ?? 0);
        delay += Number(s.value.inbound?.jitterBufferDelay ?? 0);
        emitted += Number(s.value.inbound?.jitterBufferEmittedCount ?? 0);
        decodeTime += Number(s.value.inbound?.totalDecodeTime ?? 0);
        processingDelay += Number(s.value.inbound?.totalProcessingDelay ?? 0);
        targetDelay += Number(s.value.inbound?.jitterBufferTargetDelay ?? 0);
        concealed += Number(s.value.inbound?.concealedSamples ?? 0);
      }
    }
    // Single-PC LiveKit reports inbound streams in publisherStats.
    const receiving = subscriberStats.length ? subscriberStats : publisherStats;
    const remote = selectedCandidate(receiving);
    return {
      flows, sent, txPackets, rxPackets, discarded, samples, jitter, lost, delay, emitted, concealed, decodeTime, processingDelay, targetDelay,
      transport: remote?.protocol ?? 'unknown', port: remote?.port,
    };
  }
  // Attach once, before the simultaneous start. Never detach after a match.
  function receive(c, index) {
    const audio = new AudioStream(c.inputs.get(c.identities[index]).track, {
      sampleRate: 48000,
      numChannels: 1,
      frameSizeMs: 100,
    });
    const reader = audio.getReader();
    c.readers.add(reader);
    const path = { index, frames: 0, samples: 0, last: 0, gap: 0, matched: -1 };
    c.streams.push(path);
    void (async () => {
      while (c.readers.has(reader) && !stopped) {
        const { value, done } = await reader.read();
        if (done) {
          if (!stopped && c.readers.has(reader)) invalid++;
          return;
        }
        const arrived = time();
        const x = value.data;
        try {
          const age = arrived - c.start;
          if (!(age >= 0) || c.finished) continue;
          if (!x.length || x.length % 960 !== 0 || value.sampleRate !== 48000 || value.channels !== 1) {
            invalid++;
            continue;
          }
          path.gap = Math.max(path.gap, arrived - (path.last || c.start));
          path.last = arrived;
          path.frames += x.length / 960;
          path.samples += x.length;
          const cycle = Math.floor(age / 1200);
          if (cycle >= count - 1 || path.matched === cycle) continue;
          const strength = detectTone(x, toneAt(index, cycle));
          if (!strength) continue;
          path.matched = cycle;
          c.probes.push({ index, cycle, arrived });
          c.energy.push(strength);
          c.seen.add(index);
        } finally {
          x.fill(0);
        }
      }
    })().catch(() => {
      if (c.readers.has(reader) && !stopped) invalid++;
    });
  }
  async function clear(c, reader) {
    if (c.readers.delete(reader)) await reader.cancel();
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
        for (let i = 0; i < count; i++) if (i !== c.index) receive(c, i);
        assert.equal(c.readers.size, count - 1);
        c.before = await readStats(c);
      }
      return clients.reduce((sum, c) => sum + c.inputs.size, 0);
    }
    if (cmd === 'run') {
      const cpu = process.cpuUsage();
      let submittedFrames = 0, maxCaptureWait = 0, maxSchedulerLag = 0;
      let peak = 0, maxFrameLag = 0, overdueFrames = 0;
      // Each virtual device has an independent capture loop. A backpressured
      // source must not delay the other device sharing its Node worker.
      const capture = async (c) => {
        const phase = framePhase(c.index);
        for (let cycle = 0; cycle < count - 1; cycle++) {
          const begin = data + 1200 * cycle;
          for (let tick = 0; tick < 60; tick++) {
            const due = begin + phase + 20 * tick;
            const delay = due - time();
            if (delay > 0) {
              await wait(delay);
              maxSchedulerLag = Math.max(maxSchedulerLag, time() - due);
            }
            const active = tick >= 12 && tick < 40;
            const frame = new AudioFrame(active ? toneAt(c.index, cycle).pcm.slice() : new Int16Array(960), 48000, 1, 960);
            const submitted = time();
            const lag = submitted - due;
            maxFrameLag = Math.max(maxFrameLag, lag);
            if (lag >= 20) overdueFrames++;
            if (tick === 12) c.starts.push(submitted);
            await c.source.captureFrame(frame);
            submittedFrames++;
            maxCaptureWait = Math.max(maxCaptureWait, time() - submitted);
          }
          peak = Math.max(peak, process.memoryUsage().rss);
        }
      };
      for (const c of clients) c.start = data;
      const end = data + (count - 1) * 1200;
      await Promise.all(clients.map(capture));
      await wait(Math.max(0, end - time()));
      const used = process.cpuUsage(cpu);
      await Promise.all(clients.map((c) => c.source.waitForPlayout()));
      // Finish the last frame's playout, never extend a tone deadline.
      await wait(Math.max(0, end + 160 - time()));
      for (const c of clients) {
        c.finished = true;
        assert.equal(c.readers.size, count - 1);
      }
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
          streams: c.streams.map(({ index, samples, frames, last, gap }) => ({
            index, samples, frames, gap: Math.max(gap, end - last),
          })),
          quality: c.energy,
          rx,
          tx: after.sent - c.before.sent,
          txPackets: after.txPackets - c.before.txPackets,
          rxPackets: after.rxPackets - c.before.rxPackets,
          jitter: after.jitter,
          discarded: after.discarded - c.before.discarded,
          samples: after.samples - c.before.samples,
          lost: after.lost - c.before.lost,
          transport: after.transport,
          port: after.port,
          delay: after.delay - c.before.delay,
          emitted: after.emitted - c.before.emitted,
          decodeTime: after.decodeTime - c.before.decodeTime,
          processingDelay: after.processingDelay - c.before.processingDelay,
          targetDelay: after.targetDelay - c.before.targetDelay,
          concealed: after.concealed - c.before.concealed,
        });
      }
      return { measured, invalid, cpu: used.user + used.system, peak, submittedFrames, maxCaptureWait, maxSchedulerLag, maxFrameLag, overdueFrames, duration: time() - data };
    }
    if (cmd === 'stop') {
      stopped = true;
      const closed = await Promise.allSettled(
        clients.map(async (c) => {
          await Promise.all([...c.readers].map((reader) => clear(c, reader)));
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
    const sum = (key) => stats.reduce((a, s) => a + s[key], 0);
    const emitted = sum('emitted');
    const submittedFrames = runs.reduce((n, r) => n + r.submittedFrames, 0);
    assert.equal(submittedFrames, count * (count - 1) * 60, 'all 20 ms frames must be submitted');
    // Emit resource and frame-scheduling diagnostics even when a deadline fails.
    const resources = {
      worker_cpu_percent: Math.round(runs.reduce((a, r) => a + r.cpu, 0) / duration / 10),
      worker_peak_sum_mib: Math.round(runs.reduce((a, r) => a + r.peak, 0) / 1048576),
    };
    const pcm = stats.flatMap((s) => s.streams);
    const short = pcm.filter((p) => !completeStream(p, 1200 * (count - 1)));
    const incomplete = [];
    let maxStartLag = 0;
    const scheduledDelays = [];
    for (const s of stats) {
      const received = new Map(s.probes.map((p) => [p.cycle * count + p.index, p.arrived]));
      for (let cycle = 0; cycle < count - 1; cycle++) {
        for (let index = 0; index < count; index++) {
          if (index === s.index) continue;
          const scheduled = start + 1200 * cycle + framePhase(index) + 240;
          const captured = starts.get(index)[cycle];
          const lag = Math.round(captured - scheduled);
          maxStartLag = Math.max(maxStartLag, lag);
          const result = classifyProbe(scheduled, captured, received.get(cycle * count + index));
          if (result.fromSchedule !== undefined) scheduledDelays.push(result.fromSchedule);
          if (result.status !== 'ok')
            incomplete.push({ receiver: s.index, sender: index, cycle, lag, ...result });
        }
      }
    }
    console.log(
      'LIVEKIT_LOAD_TIMING',
      JSON.stringify({
        synchronized,
        maxStartLag,
        submittedFrames,
        pcmPaths: pcm.length,
        pcmFrames: pcm.reduce((n, p) => n + p.frames, 0),
        minSamples: Math.min(...pcm.map((p) => p.samples)),
        maxPcmGapMs: Math.ceil(Math.max(...pcm.map((p) => p.gap))),
        shortPaths: short.length,
        detected: delays.length,
        p95_ms: Math.round(delays[Math.ceil(delays.length * 0.95) - 1]),
        p99_ms: Math.round(delays[Math.ceil(delays.length * 0.99) - 1]),
        maxTimerLagMs: Math.round(Math.max(...runs.map((r) => r.maxSchedulerLag))),
        maxCaptureWaitMs: Math.round(Math.max(...runs.map((r) => r.maxCaptureWait))),
        sentPackets: sum('txPackets'),
        receivedPackets: sum('rxPackets'),
        discardedPackets: sum('discarded'),
        meanLastJitterMs: Math.round(1000 * sum('jitter') / paths),
        receivedSamples: sum('samples'),
        maxFrameLag: Math.round(Math.max(...runs.map((r) => r.maxFrameLag))),
        overdueFrames: runs.reduce((n, r) => n + r.overdueFrames, 0),
        ...resources,
        workers: workers.length,
        lost: sum('lost'),
        jitter_buffer_ms: emitted > 0 ? Math.round((1000 * sum('delay')) / emitted) : null,
        sdkDecodeSeconds: sum('decodeTime') || null,
        sdkProcessingDelayRaw: sum('processingDelay') || null,
        meanTargetMs: emitted && sum('targetDelay') ? Math.round(1000 * sum('targetDelay') / emitted) : null,
        concealed_samples: sum('concealed'),
        subscriberTransport: [...new Set(stats.map((s) => s.transport))],
        subscriberPorts: [...new Set(stats.map((s) => s.port).filter(Number.isInteger))].sort((a, b) => a - b),
        incomplete: incomplete.length,
        missing: incomplete.filter((s) => s.status === 'missing').length,
        noFrames: pcm.filter((p) => !p.frames).length,
        late: incomplete.filter((s) => s.status === 'late').length,
        backlogged: incomplete.filter((s) => s.status === 'backlogged').length,
        maxScheduledMs: scheduledDelays.length ? Math.round(Math.max(...scheduledDelays)) : null,
        stale: incomplete.filter((s) => s.status === 'stale').length,
        max_ms: Math.round(delays.at(-1)),
        sample: incomplete.slice(0, 16),
      }),
    );
    assert.equal(pcm.length, paths, 'all streams must remain open');
    assert.equal(short.length, 0, 'missing PCM samples or playout gap');
    assert.equal(delays.length, paths * (count - 1), 'missing decoded tones');
    assert.equal(incomplete.length, 0, 'invalid capture-to-receive time or missed deadline');
    const energies = stats.flatMap((s) => s.quality).sort((a, b) => a - b);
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
        ...resources,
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
