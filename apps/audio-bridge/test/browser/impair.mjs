// Loopback-only transport impairment for the isolated SFU fixture. Forward
// opaque ICE/DTLS/SRTP datagrams, without touching machine routing or keys.
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import assert from 'node:assert/strict';

export async function impairment() {
  assert.equal(process.env.LINGXI_TEST_LIVEKIT, '1');
  const loop = '127.0.0.1',
    server = 38962;
  const bind = () => {
    const s = createSocket('udp4');
    s.bind(0, loop);
    return s;
  };
  const local = bind(),
    peers = new Map(),
    timers = new Set();
  let loss = 0,
    seen = 0,
    dropped = 0,
    seed = 91,
    closed = false;
  function forward(sock, msg, port) {
    if (closed) return;
    seen++;
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    if ((seed / 4294967296) * 100 < loss) {
      dropped++;
      return;
    }
    if (!loss) return sock.send(msg, port, loop);
    const timer = setTimeout(
      () => {
        timers.delete(timer);
        if (!closed) sock.send(msg, port, loop);
      },
      35 + (seed % 16),
    );
    timers.add(timer);
  }
  local.on('message', (packet, { address, port }) => {
    if (address !== loop || port === server || closed) return;
    let peer = peers.get(port);
    if (!peer) {
      if (peers.size >= 16) return;
      peer = bind();
      peers.set(port, peer);
      peer.on('message', (msg, remote) => {
        if (remote.address === loop && remote.port === server) forward(local, msg, port);
      });
    }
    forward(peer, packet, server);
  });
  await once(local, 'listening');
  return {
    port: local.address().port,
    setLoss(value) {
      loss = value;
    },
    stats() {
      return { seen, dropped };
    },
    close() {
      closed = true;
      for (const t of timers) clearTimeout(t);
      for (const p of peers.values()) p.close();
      local.close();
    },
  };
}
