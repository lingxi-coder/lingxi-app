import assert from 'node:assert/strict';
import test from 'node:test';
import { ViewerConnection } from '../src/remote/viewerConnection';

// A synthetic connection after its handshake. No transport, signing key or account.
function fixture(desktopOnly: boolean) {
  const calls: string[] = [];
  const connection = new ViewerConnection({
    desktopOnly, uid:'sim', hostId:'target', deviceName:'test', appVersion:'test',
  } as any);
  const live = {
    ready:true, kind:'webrtc', filesOpen:true, files:{},
    rpc:{
      async request(method: string) { calls.push(method); return method; },
      async notify(method: string) { calls.push(method); },
    },
  };
  Object.assign(connection,{ live, current:{ phase:'ready' } });
  return { connection, live, calls };
}

test('desktop viewer only exchanges desktop requests and does not redial after a drop', async () => {
  const {connection,live,calls} = fixture(true);
  assert.equal(connection.files,undefined);
  assert.throws(() => connection.fileSession());
  await assert.rejects(connection.request('apps.list',{}),/Desktop assistance only/);
  connection.notify('unrelated',{});
  connection.onNotification(method => calls.push(method));
  (connection as any).receive(live,'unrelated',{});
  (connection as any).receive(live,'bot.desktop.state',{version:3,seq:0,revision:1});
  assert.equal(await connection.desktopRequest({version:3, action:'subscribe', seq:0}),'bot.desktop');
  assert.deepEqual(calls,['bot.desktop.state','bot.desktop']);
  (connection as any).fail({kind:'network',auto:true});
  assert.equal(connection.state.phase,'failed');
  await assert.rejects(connection.desktopRequest({version:3, action:'subscribe', seq:0}),/No desktop link/);
});

test('ordinary viewer cannot send a desktop request and keeps its normal channel', async () => {
  const {connection,calls} = fixture(false);
  await assert.rejects(connection.desktopRequest({version:3, action:'subscribe', seq:0}),/No desktop link/);
  await connection.request('apps.list',{});
  assert.deepEqual(calls,['apps.list']);
  assert.ok(connection.files);
});

test('revoking while the pairing offer is in flight waits for settlement before removing both nodes', async () => {
  for (const succeeds of [true, false]) {
    const removed: string[] = [];
    const connection = new ViewerConnection({
      desktopOnly: true, uid: 'sim', hostId: 'target', deviceName: 'test', appVersion: 'test',
      rtdb: { remove: async (path: string) => { removed.push(path); } },
    } as any);
    let settle!: () => void;
    const offerWrite = new Promise<void>((resolve, reject) => {
      settle = () => succeeds ? resolve() : reject(new Error('lost reply'));
    });
    const attempt = {
      connId: 'simulated', abort: { abort() {} }, approval: { reject() {} }, closed: { reject() {} }, offerWrite,
    };
    (connection as any).dispose(attempt, 'revoked');
    (connection as any).dispose(attempt, 'revoked');
    assert.equal(removed.length, 0);
    settle(); await Promise.resolve();
    assert.equal(removed.length, 2);
    assert.ok(removed.every(path => path.endsWith('/simulated')));
    assert.notEqual(removed[0], removed[1]);
  }
});
