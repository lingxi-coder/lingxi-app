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
  assert.equal(await connection.desktopRequest({action:'poll'}),'bot.desktop');
  assert.deepEqual(calls,['bot.desktop']);
  (connection as any).fail({kind:'network',auto:true});
  assert.equal(connection.state.phase,'failed');
  await assert.rejects(connection.desktopRequest({action:'poll'}),/No desktop link/);
});

test('ordinary viewer cannot send a desktop request and keeps its normal channel', async () => {
  const {connection,calls} = fixture(false);
  await assert.rejects(connection.desktopRequest({action:'poll'}),/No desktop link/);
  await connection.request('apps.list',{});
  assert.deepEqual(calls,['apps.list']);
  assert.ok(connection.files);
});
