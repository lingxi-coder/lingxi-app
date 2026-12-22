import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { connectTestHost } from './host-fixture.mjs';
const { WebSocket } = createRequire(new URL('../../../../packages/bridge-client/package.json', import.meta.url))('ws');
assert.ok(process.send);
process.on(
  'message',
  connectTestHost({
    emit: (type) => process.send({ type }),
    shutdown: () => process.disconnect(),
    connect(url, port) {
      assert.equal(url, 'wss://host.invalid/bots');
      return new WebSocket('ws://127.0.0.1:' + port + '/bots', { origin: 'https://desktop.lingxi.invalid' });
    },
  }),
);
