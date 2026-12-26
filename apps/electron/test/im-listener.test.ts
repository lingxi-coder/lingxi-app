import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ImChannels } from '../src/main/imChannels';
import type { ImCommand, ImStatus } from '../src/shared/imChannels';

async function fixture(fakeWorker = false) {
  const root = mkdtempSync(join(tmpdir(), 'im-loopback-'));
  const foreign = createServer((_, r) => {
    r.writeHead(200, { 'content-type': 'text/html' });
    r.end('not fakechat');
  });
  foreign.listen(0, '127.0.0.1');
  await once(foreign, 'listening');
  const address = foreign.address();
  if (!address || typeof address === 'string') throw Error('missing port');
  const port = address.port;
  const opened: string[] = [];
  const unavailable = (): never => {
    throw Error('vault forbidden');
  };
  const entry = fakeWorker ? join(root, 'mock.mjs') : resolve('../cli/channels/main.mjs');
  if (fakeWorker)
    writeFileSync(
      entry,
      `
   import {createInterface} from 'node:readline'
   import {existsSync,writeFileSync} from 'node:fs'
   const input=createInterface({input:process.stdin})
   input.on('close',()=>process.exit(0))
   input.once('line',line=>{
    const {PORT}=JSON.parse(line)
    const server=Bun.serve({hostname:'127.0.0.1',port:Number(PORT),fetch:()=>new Response('ok',{headers:{'Content-Type':'text/html','X-Fakechat-Instance':process.env.LINGXI_IM_INSTANCE}})})
    console.log('LXIM '+JSON.stringify({status:'running'}))
    const waitForDrop=setInterval(async()=>{
     if(!existsSync(import.meta.dir+'/close-listener'))return
     clearInterval(waitForDrop)
     await server.stop(true)
     writeFileSync(import.meta.dir+'/closed','')
    },10)
    setInterval(()=>console.log('LXIM '+JSON.stringify({status:'running'})),100)
   })
 `,
    );
  let owner = 'mock', epoch = 0;
  const service = new ImChannels({
    root,
    entry,
    account: () => owner,
    epoch: () => epoch,
    bun: 'bun',
    cli: join(root, 'never-call'),
    vault: { isEncryptionAvailable: () => false, encryptString: unavailable, decryptString: unavailable },
    openLocal: async (url: string) => {
      opened.push(url);
    },
  });
  const list = async () => (await service.execute({ action: 'list' })).find((r) => r.id === 'fakechat')!;
  const { scope } = await list();
  await service.execute({
    action: 'save',
    scope,
    id: 'fakechat',
    revision: '',
    values: { PORT: String(port) },
  });
  const { revision } = await list();
  let runId: string | undefined;
  const act = async (action: Exclude<ImCommand['action'], 'list'>) => {
    const rows = await service.execute({ action, id: 'fakechat', scope, revision, runId: action === 'start' ? undefined : runId });
    runId = rows.find(r => r.id === 'fakechat')?.runId;
    return rows;
  };
  const wait = async (status: ImStatus) => {
    for (let i = 0; i < 130; i++) {
      if ((await list()).status === status) return;
      await delay(60);
    }
    assert.fail('Expected ' + status + ', got ' + (await list()).status);
  };
  const release = async () => {
    if (foreign.listening) {
      foreign.close();
      await once(foreign, 'close');
    }
  };
  return {
    port,
    act,
    list,
    wait,
    opened,
    release,
    configPath: join(root, createHash('sha256').update(owner).digest('hex'), 'fakechat.json'),
    switchAccount: () => { owner = 'another-owner'; service.accountChanged(); },
    rotateLogin: () => { epoch++; service.accountChanged(); },
    service,
    drop: async (replace = false) => {
      const work = root;
      writeFileSync(join(work, 'close-listener'), '');
      for (let i = 0; i < 100 && !existsSync(join(work, 'closed')); i++) await delay(20);
      assert.ok(existsSync(join(work, 'closed')));
      if (replace) {
        foreign.listen(port, '127.0.0.1');
        await once(foreign, 'listening');
      }
    },
    cleanup: async () => {
      await service.dispose();
      await release();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('old controls cannot stop a replacement worker or survive a login rotation', async t => {
  const f = await fixture(true);
  t.after(f.cleanup);
  await f.release();
  await f.act('start');
  await f.wait('running');
  const { id, scope, revision, runId } = await f.list();
  await f.act('stop');
  await f.act('start');
  await f.wait('running');
  await assert.rejects(f.service.execute({ id, scope, revision, action: 'stop', runId }), /stale channel/);
  assert.equal((await f.list()).status, 'running');
  f.rotateLogin();
  const loggedInAgain = await f.list();
  assert.notEqual(loggedInAgain.scope, scope);
  assert.equal(loggedInAgain.status, 'stopped');
});

test('a running channel is still visible and stoppable after its file is damaged', async t => {
  const f = await fixture(true);
  t.after(f.cleanup);
  await f.release();
  await f.act('start');
  await f.wait('running');
  writeFileSync(f.configPath, '{');
  assert.equal((await f.list()).status, 'running');
  await f.act('stop');
  assert.equal((await f.list()).configError, 'damaged');
});

test('account changes invalidate pending commands and hide previous workers immediately', async t => {
  const f = await fixture(true);
  t.after(f.cleanup);
  await f.release();
  await f.act('start');
  await f.wait('running');
  const listing = assert.rejects(f.list(), /stale account/);
  const stopping = assert.rejects(f.act('stop'), /stale account/);
  f.switchAccount();
  const row = await f.list();
  assert.equal(row.status, 'stopped');
  assert.equal(row.revision, '');
  assert.deepEqual(row.sessions, []);
  await Promise.all([listing, stopping]);
});

test('a worker still reporting running after its listener closes cannot advertise or open the page', async (t) => {
  const f = await fixture(true);
  t.after(f.cleanup);
  await f.release();
  await f.act('start');
  await f.wait('running');
  await f.drop();
  assert.notEqual((await f.list()).status, 'running');
  await assert.rejects(f.act('open'));
  assert.deepEqual(f.opened, []);
  await f.wait('failed');
});
test('foreign HTTP 200, restart, verified open and stop', async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  await f.act('start');
  await f.wait('failed');
  await assert.rejects(f.act('open'));
  await f.release();
  for (let i = 0; i < 2; i++) {
    await f.act('start');
    await f.wait('running');
    await f.act('open');
    assert.equal(f.opened[i], 'http://127.0.0.1:' + f.port + '/');
    await f.act('stop');
    assert.equal((await f.list()).status, 'stopped');
    await assert.rejects(f.act('open'));
    await assert.rejects(fetch(f.opened[i], { signal: AbortSignal.timeout(1000) }));
  }
});

test('open rechecks ownership immediately when another site replaces a healthy listener', async (t) => {
  const f = await fixture(true);
  t.after(f.cleanup);
  await f.release();
  await f.act('start');
  await f.wait('running');
  await f.drop(true);
  await assert.rejects(f.act('open'));
  assert.deepEqual(f.opened, []);
  assert.notEqual((await f.list()).status, 'running');
  await f.wait('failed');
});
test('stopping during startup invalidates late readiness and allows restarting', async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  await f.release();
  await f.act('start');
  await f.act('stop');
  await f.wait('stopped');
  await assert.rejects(f.act('open'));
  await f.act('start');
  await f.wait('running');
  await f.act('stop');
  await f.wait('stopped');
});
