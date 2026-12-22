import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { openTeamMedia } from '@lingxi/bridge-client';
import { DesktopRoomMedia } from '../src/main/teams/roomMedia';

test('Desktop keeps the room ticket and destination in main, scopes the stream and cuts stale sessions', () => {
  const results: unknown[] = [];
  const writes: unknown[] = [];
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1,
    bufferedAmount: 0,
    terminate() {
      this.emit('close');
    },
    close() {
      this.emit('close');
    },
    send(data: unknown) {
      writes.push(data);
    },
  });
  const url = 'wss://media.invalid/voice';
  const media = new DesktopRoomMedia((address) => {
    assert.equal(address, url);
    return socket as unknown as ReturnType<typeof openTeamMedia>;
  });
  const ticket = 'X'.repeat(43);
  let current = true;
  const response = media.issue(1, 'a', { ticket, url }, () => current);
  assert.ok('ticket' in response);
  const handle = response.ticket;
  assert.notEqual(handle, ticket);
  const channel = randomUUID();
  const open = { channel, handle, action: 'open' } as const;
  const emit = (frame: unknown) => results.push(frame);
  assert.throws(() => media.handle(2, 'a', open, emit));
  assert.throws(() => media.handle(1, 'b', open, emit));
  assert.throws(() => media.handle(1, 'a', { ...open, handle: 'unissued' }, emit));
  media.handle(1, 'a', open, emit);
  socket.emit('open');
  const send = (data: string | ArrayBuffer) => media.handle(1, 'a', { ...open, action: 'send', data }, emit);
  assert.throws(() => send(new ArrayBuffer(640)));
  assert.throws(() => send(JSON.stringify({ action: 'join', ticket: 'wrong' })));
  send(JSON.stringify({ action: 'join', ticket: handle }));
  assert.deepEqual(JSON.parse(writes[0] as string), { action: 'join', ticket });
  assert.throws(() => send(JSON.stringify({ action: 'join', ticket: handle })));
  assert.throws(() => send(new ArrayBuffer(642)));
  send(new ArrayBuffer(640));
  assert.equal(writes.length, 2);
  socket.emit('message', Buffer.alloc(1920), true);
  assert.equal(results.length, 2);
  current = false;
  assert.throws(() => send(new ArrayBuffer(640)));
  media.reconcile();
  assert.deepEqual(results.at(-1), { channel, type: 'close' });
  assert.throws(() => media.handle(1, 'a', open, emit));
  media.clear();
});

test('the Desktop voice client refuses unsecured URLs and credential-bearing targets before opening a socket', () => {
  for (const address of [
    'ws://media.invalid/',
    'https://media.invalid/',
    'wss://media.invalid/?key=x',
    'wss://user@media.invalid/',
  ]) {
    assert.throws(() => openTeamMedia(address), /INVALID_INPUT/);
  }
});
