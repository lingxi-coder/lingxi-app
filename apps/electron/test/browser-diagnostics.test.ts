import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diagnosticAction, diagnosticEvent, directCommand, clearDiagnostics } from '../browser-extension/diagnostics.js';

const origin = 'https://site.test';
const tabId = 73;
const frame = { id:'top', loaderId:'page-1', url:origin + '/index' };
const policy = {
  fullCdp:true, revision:'a', allowedOrigins:[origin, 'https://allowed.test'],
  sites:[{ origin:'https://denied.test', browsing:'deny' }], defaultBrowsing:'ask',
};

function fixture() {
  const tabData:Record<string, any> = {};
  const current = { ...frame };
  const commands:any[] = [];
  const emit = (method:string, params:unknown, source:unknown = { tabId }) =>
    diagnosticEvent(source, method, params, tabData);
  const context = (id:number, frameId:string, site:string, isDefault = true) =>
    emit('Runtime.executionContextCreated', { context:{ id, origin:site, auxData:{ frameId, isDefault } } });
  const log = (value:string, type = 'log', executionContextId = 15, source?:unknown) =>
    emit('Runtime.consoleAPICalled', { type, executionContextId, args:[{ type:'string', value }] }, source);
  const request = (url:string, changes:Record<string,unknown> = {}) =>
    emit('Network.requestWillBeSent', {
      documentURL:current.url, loaderId:current.loaderId, frameId:current.id,
      request:{ method:'GET', url, headers:{ Bearer:'private-header' }, postData:'private-body' }, ...changes,
    });
  const sendCommand = async (method:string, params?:unknown) => {
    commands.push({ method, params });
    if (method === 'Page.getFrameTree') return { frameTree:{ frame:current } };
    if (method === 'Runtime.disable') emit('Runtime.executionContextsCleared', {});
    if (method === 'Runtime.enable') {
      context(15, 'top', origin);
      log('replayed-before-enable');
    }
  };
  const run = async (action:string, fields:Record<string,unknown> = {}, verify = async () => {}) =>
    (await diagnosticAction({ action, tabId, expectedOrigin:origin, sessionId:'s', policy, ...fields },tabData,sendCommand,verify)).text;
  return { tabData, current, commands, emit, context, log, request, run, sendCommand };
}

test('navigation releases only diagnostic owners and serializes a rapid re-subscription', async () => {
  const f = fixture();
  await directCommand(f.tabData, f.sendCommand, 'Runtime.enable', {});
  await f.run('read_console_messages');
  f.log('shared');
  assert.match(await f.run('read_console_messages'), /shared/);
  await f.run('read_network_requests');
  await f.run('read_network_requests', { clear:true });
  assert.ok(!f.commands.some(c => c.method.endsWith('.disable')));
  f.emit('Page.navigatedWithinDocument', { frameId:'top' });
  await f.run('read_network_requests');
  await f.run('read_console_messages');
  f.log('new page');
  assert.match(await f.run('read_console_messages'), /new page/);
  assert.deepEqual(f.commands.filter(c => c.method.startsWith('Network.')).map(c => c.method), ['Network.enable', 'Network.disable', 'Network.enable']);
  assert.ok(!f.commands.some(c => c.method === 'Runtime.disable'));
  await directCommand(f.tabData, f.sendCommand, 'Network.enable', {});
  await clearDiagnostics(f.tabData);
  assert.equal(f.commands.filter(c => c.method === 'Network.disable').length, 1);
  await directCommand(f.tabData, f.sendCommand, 'Network.disable', {});
  assert.equal(f.commands.filter(c => c.method === 'Network.disable').length, 2);
});

test('failed observation releases an enabled domain without disrupting another one', async () => {
  const f = fixture();
  await f.run('read_network_requests');
  let count = 0;
  await assert.rejects(f.run('read_console_messages', {}, async () => {
    if (++count === 2) throw new Error('revoked');
  }), /revoked/);
  assert.deepEqual(f.commands.filter(c => c.method.endsWith('.disable')).map(c => c.method), ['Runtime.disable']);
  f.request(origin + '/still-live');
  assert.match(await f.run('read_network_requests'), /still-live/);
});

test('diagnostics require the explicit CDP setting, a verified target and a bounded tab-only viewport', async () => {
  const f = fixture();
  for (const action of ['read_console_messages', 'read_network_requests', 'resize_window']) {
    await assert.rejects(f.run(action, { policy:{ ...policy, fullCdp:false } }), /disabled/);
  }
  for (const width of [0, -1, 1.5, 8193, Infinity, '1200']) {
    await assert.rejects(f.run('resize_window', { width, height:720 }), /dimensions/);
  }
  await assert.rejects(f.run('resize_window', { width:1280, height:720 }, async () => { throw new Error('revoked'); }), /revoked/);
  assert.equal(f.commands.length, 0);
  f.tabData.lastViewport = {};
  assert.match(await f.run('resize_window', { width:1280, height:720 }), /viewport.*1280×720/);
  assert.deepEqual(f.commands, [{ method:'Emulation.setDeviceMetricsOverride', params:{ width:1280, height:720, deviceScaleFactor:0, mobile:false } }]);
  assert.equal(f.tabData.lastViewport, undefined);
});

test('console captures the current main world only and handles error, expression, limit and clear filters', async () => {
  const f = fixture();
  f.log('before');
  assert.match(await f.run('read_console_messages'), /Started observing/);
  f.context(21, 'top', 'https://other.test');
  f.context(22, 'top', origin, false);
  f.context(23, 'child', origin);
  for (const id of [21, 22, 23]) f.log('foreign', 'log', id);
  f.log('foreign', 'log', 15, { tabId:8 });
  f.log('foreign', 'log', 15, { tabId, sessionId:'child' });
  f.log('info');
  f.log('warning during setup', 'warning');
  f.log('failed', 'error');
  f.emit('Runtime.exceptionThrown', { exceptionDetails:{ executionContextId:15, text:'Uncaught', exception:{ description:'sensitive stack' } } });
  assert.equal(await f.run('read_console_messages'), '[log] info\n[warning] warning during setup\n[error] failed\n[exception] Uncaught');
  assert.equal(await f.run('read_console_messages', { onlyErrors:true }), '[error] failed\n[exception] Uncaught');
  assert.equal(await f.run('read_console_messages', { pattern:'error|warning', limit:1, clear:true }), '[error] failed');
  assert.match(await f.run('read_console_messages'), /No matching/);
  f.emit('Runtime.executionContextDestroyed', { executionContextId:15 });
  f.log('late');
  assert.match(await f.run('read_console_messages'), /No matching/);
  assert.equal(f.commands.filter(c => c.method === 'Runtime.enable').length,1);
  assert.ok(!f.commands.some(c => c.method === 'Network.enable'));
});

test('network only retains safe metadata for authorized destinations and this document', async () => {
  const f = fixture();
  f.request(origin + '/before');
  assert.match(await f.run('read_network_requests'), /Started observing/);
  f.request(origin + '/api/users?token=private-query#private-fragment');
  f.request('https://allowed.test/logo.svg');
  f.request('https://denied.test/no');
  f.request('https://private-user:private-password@site.test/no');
  f.request('https://ungranted.test/no');
  f.request(origin + '/no', { frameId:'child' });
  f.request(origin + '/no', { loaderId:'previous' });
  f.request(origin + '/no', { documentURL:'https://unapproved.test' });
  f.request('data:text/plain,private');
  f.request(origin + '/reset/password/private-credential');
  assert.equal(await f.run('read_network_requests'), 'GET https://site.test/api/users?REDACTED\nGET https://allowed.test/logo.svg\nGET https://site.test/[REDACTED]');
  assert.doesNotMatch(JSON.stringify(f.tabData), /private-/);
  assert.equal(await f.run('read_network_requests',{ urlPattern:'/api/', clear:true }), 'GET https://site.test/api/users?REDACTED');
  assert.match(await f.run('read_network_requests'), /No matching/);
  assert.ok(!f.commands.some(c => c.method.startsWith('Runtime.')));
});

test('diagnostic state is scoped to the session, generation and document and discarded on navigation', async () => {
  const f = fixture();
  await f.run('read_console_messages');
  f.log('old message');
  await f.run('read_network_requests');
  f.request(origin + '/first');
  f.emit('Page.frameNavigated', { frame:{ parentId:'top' } });
  assert.match(await f.run('read_console_messages'), /old message/);
  f.emit('Page.frameNavigated', { frame:{ id:'top' } });
  assert.equal(f.tabData.diagnostics, undefined);
  assert.match(await f.run('read_network_requests'), /Started observing/);
  f.request(origin + '/second');
  f.current.loaderId = 'page-2';
  assert.match(await f.run('read_network_requests'), /Started observing/);
  f.request(origin + '/third');
  assert.match(await f.run('read_network_requests', { policy:{ ...policy, revision:'b' } }), /Started observing/);
  assert.match(await f.run('read_network_requests', { policy:{ ...policy, revision:'b' }, sessionId:'new' }), /Started observing/);
  f.current.url = 'https://other.test/page';
  await assert.rejects(f.run('read_network_requests'), /document changed/);
  assert.equal(f.tabData.diagnostics, undefined);
});

test('an interrupted subscription cannot restore a prior document or collect later events', async () => {
  const f = fixture();
  let verifications = 0;
  await assert.rejects(f.run('read_console_messages', {}, async () => {
    if (++verifications === 2) f.emit('Page.frameDetached', { frameId:'top' });
  }), /changed during observation/);
  f.log('late');
  assert.equal(f.tabData.diagnostics, undefined);
  await f.run('read_network_requests');
  f.request(origin + '/before');
  await f.run('read_console_messages');
  assert.equal(await f.run('read_network_requests'), 'GET https://site.test/before');
  await assert.rejects(f.run('read_network_requests', { policy:{ ...policy, fullCdp:false } }), /disabled/);
  assert.equal(f.tabData.diagnostics, undefined);
});

test('filter safety, bounded logs and sanitization are enforced before storage or output', async () => {
  const f = fixture();
  for (const options of [{ pattern:'(a+)+$' }, { pattern:'[' }, { pattern:42 }, { limit:0 }, { clear:'true' }]) {
    await assert.rejects(f.run('read_console_messages',options), /pattern|options/);
  }
  assert.equal(f.commands.length, 0);
  await f.run('read_console_messages');
  f.log('Authorization: Bearer private-token');
  f.log('visiting https://site.test/page?code=private-code#private-fragment');
  f.emit('Runtime.consoleAPICalled',{ type:'log', executionContextId:15, args:[{ type:'object', description:'private-object' }] });
  assert.equal(await f.run('read_console_messages'), '[log] [REDACTED]\n[log] visiting https://site.test/page?REDACTED\n[log] [object]');
  assert.doesNotMatch(JSON.stringify(f.tabData), /private-/);
  for (let i = 0; i < 500; i++) f.log(`message ${i} ` + 'x '.repeat(1024));
  assert.equal(f.tabData.diagnostics.console.length, 256);
  const latest = await f.run('read_console_messages',{ limit:1000 });
  assert.ok(latest.length <= 24_000);
  assert.match(latest, /message 499 /);
});
