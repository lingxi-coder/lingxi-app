import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { installTeamBridge } from '../src/teamBridge.js';

const { WebSocket } = createRequire(new URL('../../../packages/bridge-client/package.json', import.meta.url))('ws');

for (const failures of [1, 5, Infinity]) {
  test('cancelled join drains a late reservation with bounded retries: ' + failures, { timeout: 5000 }, async () => {
    const server = createServer();
    const origin = 'https://test.invalid';
    let enter!: () => void, resume!: () => void;
    const started = new Promise<void>((resolve) => (enter = resolve));
    const reserved = new Promise<void>((resolve) => (resume = resolve));
    let exhausted!: () => void;
    const initialRetries = new Promise<void>((resolve) => (exhausted = resolve));
    let reservations = 0;
    let attempts = 0,
      watched = false;
    const dispose = installTeamBridge(server, {
      path: '/voice',
      origins: [origin],
      livekit: {url:'ws://127.0.0.1:38960',key:'devkey',secret:'secret'},
      async redeem(ticket) {
        if (ticket !== 'test') throw Error('Denied');
        return { uid: 'test', displayName: 'Guest', generation: 1, device: 'Web', teamId: 't', conversationId: 'c' };
      },
      async reserve() {
        if (++reservations > 1) throw Error('End probe after recovery');
        enter();
        await reserved;
        return async () => {
          if (++attempts === 3) exhausted();
          if (attempts <= failures) throw Error('Transient release failure');
        };
      },
      async watch() {
        watched = true;
        throw Error('No room should open for this join');
      },
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const connection = once(server, 'connection');
    const ws = new WebSocket('ws://127.0.0.1:' + address.port + '/voice', { origin });
    try {
      const [transport] = await connection;
      const closed = once(transport, 'close');
      await once(ws, 'open');
      ws.send(JSON.stringify({ action: 'join', ticket: 'test' }));
      await started;
      ws.close();
      await closed;
      resume();
      if (failures === 5) {
        await initialRetries;
        const reconnect = async (ticket: string) => {
          const probe = new WebSocket(ws.url, { origin });
          await once(probe, 'open');
          probe.send(JSON.stringify({ action: 'join', ticket }));
          await once(probe, 'close');
        };
        await reconnect('invalid');
        assert.equal(attempts, 3);
        await reconnect('test');
        assert.equal(attempts, 6);
        assert.equal(reservations, 2);
      }
      if (failures === Infinity) await assert.rejects(dispose(), /release unconfirmed/);
      else await dispose();
      assert.equal(watched, false);
      assert.equal(attempts, failures === 1 ? 2 : 6);
    } finally {
      resume();
      ws.terminate();
      await dispose().catch(() => {});
      server.close();
    }
  });
}
