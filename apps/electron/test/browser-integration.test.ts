import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserIntegration, BROWSER_EXTENSION_ID, BROWSER_PROTOCOL, browserPermission } from '../src/main/browserIntegration.js';
import type { ComputerDevicePolicy } from '../src/shared/computerSettings.js';
import { keyDescription, permittedCdpMethod, permitsNavigation } from '../browser-extension/policy.js';
import { browserCatalog, browserSettingsPath } from '../src/shared/browserCatalog.js';

const policy = (): ComputerDevicePolicy => ({ revision:'one',enabled:true,apps:[],browser:{ selectedBrowser:'chrome',history:'ask',siteTools:true,fullCdp:false,defaultBrowsing:'ask',defaultDownloads:'ask',sites:[] } });

test('each supported browser registers its own host and reports the selected identity to the agent', async () => {
  for (const browser of browserCatalog.filter(browser => browser.profileDirectory)) {
    const root = mkdtempSync(join(tmpdir(), 'lingxi-browser-adapter-'));
    const current = policy(); current.browser.selectedBrowser = browser.id;
    const profiles = join(root, 'profiles');
    const service = new BrowserIntegration({ policy: () => current, descriptorPath: join(root, 'connection.json'), nativeHostPath: join(root, 'native-host'), bridgeExecutable: process.execPath, extensionDirectory: fileURLToPath(new URL('../browser-extension', import.meta.url)), nativeMessagingRoot: profiles });
    try {
      const agent = await service.start();
      await service.install();
      for (const candidate of browserCatalog.filter(candidate => candidate.profileDirectory)) {
        assert.equal(existsSync(join(profiles, candidate.profileDirectory!, 'NativeMessagingHosts/com.lingxi.browser.json')), candidate.id === browser.id, browser.name);
      }
      assert.equal(service.status().browserId, browser.id);
      assert.equal(service.status().connected, false, 'registration is not a completed handshake');
      const suffix = browser.id === 'chrome' ? '' : `.${browser.id}`;
      const native = JSON.parse(readFileSync(join(root, `connection.json.native${suffix}`), 'utf8'));
      const handshake = (browserId: string) => fetch(native.url + '/extension/message', { method: 'POST', headers: { authorization: `Bearer ${native.token}` }, body: JSON.stringify({ protocol: BROWSER_PROTOCOL, extensionId: BROWSER_EXTENSION_ID, peerId: 'adapter-peer', browserId, type: 'hello' }) });
      assert.equal((await handshake(browser.id === 'chrome' ? 'edge' : 'chrome')).status, 400, 'another browser cannot satisfy this selection');
      assert.equal(service.status().connected, false);
      assert.equal((await handshake(browser.id)).status, 200);
      assert.equal(service.status().connected, true);
      const response = await fetch(agent.url + '/agent', { method: 'POST', headers: { authorization: `Bearer ${agent.token}` }, body: JSON.stringify({ sessionId: 'status-only', action: 'status' }) });
      const { result } = await response.json() as any;
      assert.deepEqual(result.browser, { id: browser.id, name: browser.name });
      assert.equal(result.settingsPath, browserSettingsPath);
      assert.deepEqual(result.supportedBrowsers.map((browser: any) => browser.id), ['chrome', 'edge', 'brave', 'chromium']);
    } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
  }
});

test('a fresh policy requires a selection and never silently registers Chrome', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lingxi-browser-no-selection-'));
  const current = policy(); current.browser.selectedBrowser = null;
  const service = new BrowserIntegration({ policy: () => current, descriptorPath: join(root, 'connection.json'), nativeHostPath: join(root, 'native-host'), bridgeExecutable: process.execPath, extensionDirectory: fileURLToPath(new URL('../browser-extension', import.meta.url)), nativeMessagingRoot: join(root, 'profiles') });
  try {
    await assert.rejects(service.install(), /Choose a supported browser/);
    assert.equal(service.status().browserId, null);
    assert.equal(service.status().connected, false);
    assert.equal(existsSync(join(root, 'profiles')), false);
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});

test('an asynchronous setup cannot register a browser after its policy changed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lingxi-browser-setup-race-'));
  const current = policy();
  const service = new BrowserIntegration({ policy: () => current, descriptorPath: join(root, 'connection.json'), nativeHostPath: join(root, 'native-host'), bridgeExecutable: process.execPath, extensionDirectory: fileURLToPath(new URL('../browser-extension', import.meta.url)), nativeMessagingRoot: join(root, 'profiles') });
  try {
    const setup = service.install();
    current.revision = 'changed-during-setup';
    current.browser.selectedBrowser = 'edge';
    service.policyChanged();
    await assert.rejects(setup, /settings changed/);
    assert.equal(service.status().browserId, 'edge');
    assert.equal(service.status().installed, false);
    assert.equal(existsSync(join(root, 'profiles')), false);
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});
async function fixture(audience?: ConstructorParameters<typeof BrowserIntegration>[0]["audience"]) {
  const root = mkdtempSync(join(tmpdir(),'lingxi-browser-test-'));
  let current = policy();
  const service = new BrowserIntegration({ audience,policy:() => current,descriptorPath:join(root,'connection.json'),nativeHostPath:join(root,'native-host'),bridgeExecutable:process.execPath,extensionDirectory:fileURLToPath(new URL('../browser-extension',import.meta.url)),nativeManifestPath:join(root,'manifest.json') });
  const agent = await service.start(); await service.install();
  const native = JSON.parse(readFileSync(join(root,'connection.json.native'),'utf8')) as { url:string;token:string };
  const effects: Record<string,unknown>[] = [];
  const controls: string[] = [];
  const peerId = 'controlled-peer';
  const post = async (descriptor: typeof agent,path:string,input:unknown,headers:Record<string,string> = {}) => {
    const response = await fetch(descriptor.url+path,{ method:'POST',headers:{ authorization:`Bearer ${descriptor.token}`,'content-type':'application/json',...headers },body:JSON.stringify(input) });
    return { status:response.status,data:await response.json() as any };
  };
  const nativePost = (input:Record<string,unknown>) => post(native,'/extension/message',{ ...input,protocol:BROWSER_PROTOCOL,extensionId:BROWSER_EXTENSION_ID,browserId:'chrome',peerId });
  await nativePost({ type:'hello' });
  const controller = new AbortController();
  let holdAction: string | undefined;
  let held: (() => void) | undefined;
  let heldMessage: any;
  const seenHold = new Promise<void>(resolve => { held = resolve; });
  const pump = (async () => {
    while (!controller.signal.aborted) {
      const response = await fetch(native.url+'/extension/poll',{ headers:{ authorization:`Bearer ${native.token}`,'x-lingxi-browser-peer':peerId },signal:controller.signal });
      if (response.status !== 200) break;
      const message = await response.json() as any;
      if (message.type !== 'command') { controls.push(message.type); if (message.type === 'disconnect') break; continue; }
      const input = message.payload;
      if (input.action === holdAction) { heldMessage = message; held?.(); continue; }
      let result:unknown;
      if (input.action === 'inspect') result = { url:input.tabId === 9 ? 'about:blank' : 'https://example.test/path',id:input.tabId ?? 7 };
      else if (input.action === 'ping') result = { connected:true };
      else if (input.action === 'tabs') result = { tabs:[{ id:7,url:'https://example.test/path',title:'Allowed' },{ id:8,url:'https://private.test/',title:'Private' },
        ...(effects.some(item => item.action === 'tabs_create_mcp') ? [{ id:9,url:'about:blank',title:'Old title' }] : [])] };
      else if (input.action === 'preview') { effects.push(input); result = { jpeg:'/9j/AA==' }; }
      else { effects.push(input); result = input.action === 'screenshot' ? { image:{ data:'base64-test',mimeType:'image/png' } } : { ok:true,tabId:7 }; }
      await nativePost({ id:message.id,result });
    }
  })().catch(error => { if (!controller.signal.aborted) throw error; });
  return {
    root,service,effects,controls,agent,native,post,nativePost,
    call:(input:Record<string,unknown>) => post(agent,'/agent',{ sessionId:'controlled-session',...input }),
    change:(update:(value:ComputerDevicePolicy)=>void) => { const next = structuredClone(current); update(next); current = next; service.policyChanged(); },
    hold:(action:string) => { holdAction = action; return seenHold; },
    release:async (result:unknown = { ok:true }) => { effects.push(heldMessage.payload); await nativePost({ id:heldMessage.id,result }); },
    close:async () => { controller.abort(); await service.close(); await pump; rmSync(root,{ recursive:true,force:true }); },
  };
}

test('browser transport separates agent and extension credentials and rejects web origins',async () => {
  const f = await fixture();
  try {
    assert.equal(f.service.status().connected,true);
    assert.equal((await f.post(f.agent,'/extension/message',{})).status,403);
    assert.equal((await f.post(f.native,'/agent',{ action:'tabs',sessionId:'x' })).status,403);
    assert.equal((await f.post(f.agent,'/agent',{ action:'tabs',sessionId:'x' },{ origin:'https://evil.test' })).status,403);
  } finally { await f.close(); }
});

test('switching browsers revokes the old transport, in-flight work and approval nonces', async () => {
  const f = await fixture();
  try {
    const approval = await f.call({ action: 'navigate', url: 'https://example.test/path' });
    f.change(value => { value.revision = 'edge-selection'; value.browser.selectedBrowser = 'edge'; });
    assert.equal(f.service.status().browserId, 'edge');
    assert.equal(f.service.status().connected, false);
    assert.equal((await f.nativePost({ type: 'heartbeat' })).status, 403);
    await f.service.install();
    const native = JSON.parse(readFileSync(join(f.root, 'connection.json.native.edge'), 'utf8'));
    assert.notEqual(native.token, f.native.token);
    assert.equal((await f.post(native, '/extension/message', { protocol: BROWSER_PROTOCOL, extensionId: BROWSER_EXTENSION_ID, browserId: 'edge', peerId: 'edge-peer', type: 'hello' })).status, 200);
    const replay = await f.call({ action: 'navigate', url: 'https://example.test/path', approvalNonce: approval.data.approval.nonce, approved: true });
    assert.equal(replay.status, 400);
    assert.deepEqual(f.effects, []);
  } finally { await f.close(); }
  const active = await fixture();
  try {
    active.change(value => { value.browser.defaultBrowsing = 'allow'; value.revision = 'allow'; });
    const arrived = active.hold('navigate');
    const request = active.call({ action: 'navigate', url: 'https://example.test/path' });
    await arrived;
    active.change(value => { value.browser.selectedBrowser = 'brave'; value.revision = 'brave-selection'; });
    const response = await request;
    assert.equal(response.status, 400);
    assert.match(response.data.error, /permissions changed/);
    assert.deepEqual(active.effects, []);
  } finally { await active.close(); }
});

test('site approval binds the entire request, scopes and revision; tabs do not leak unapproved sites',async () => {
  const f = await fixture();
  try {
    const first = await f.call({ action:'navigate',url:'https://example.test/path' });
    assert.equal(first.status,200); assert.match(first.data.approval.label,/https:\/\/example.test/); assert.equal(f.effects.length,0);
    const mismatch = await f.call({ action:'navigate',url:'https://other.test/path',approvalNonce:first.data.approval.nonce,approved:true });
    assert.equal(mismatch.status,400); assert.equal(f.effects.length,0);
    const second = await f.call({ action:'navigate',url:'https://example.test/path' });
    const accepted = await f.call({ action:'navigate',url:'https://example.test/path',approvalNonce:second.data.approval.nonce,approved:true });
    assert.equal(accepted.status,200); assert.equal(f.effects.length,1);
    assert.deepEqual((await f.call({ action:'tabs' })).data.result.tabs,[{ id:7,url:'https://example.test/path',title:'Allowed' }]);
    assert.ok((await f.call({ action:'history' })).data.approval,'browsing grant does not grant profile history');
    assert.ok((await f.call({ action:'download',url:'https://example.test/file' })).data.approval,'browsing grant does not grant downloads');
    f.change(p => { p.revision = 'two'; p.browser.defaultBrowsing = 'deny'; });
    const denied = await f.call({ action:'navigate',url:'https://example.test/path' });
    assert.equal(denied.status,400); assert.match(denied.data.error,/denied/); assert.equal(f.effects.length,1);
  } finally { await f.close(); }
});

test('policy changes reject in-flight results and invalidate pending approvals',async () => {
  const f = await fixture();
  try {
    const approval = await f.call({ action:'navigate',url:'https://example.test/path' });
    f.change(p => { p.revision = 'two'; });
    assert.equal((await f.call({ action:'navigate',url:'https://example.test/path',approvalNonce:approval.data.approval.nonce,approved:true })).status,400);
    f.change(p => { p.revision = 'three'; p.browser.defaultBrowsing = 'allow'; });
    const held = f.hold('navigate');
    const operation = f.call({ action:'navigate',url:'https://example.test/path' });
    await held;
    f.change(p => { p.revision = 'four'; p.enabled = false; });
    const result = await operation; assert.equal(result.status,400); assert.match(result.data.error,/permissions changed/);
    assert.equal(f.effects.length,0);
  } finally { await f.close(); }
});

test('removing connection prevents an already-running native host from reauthorizing itself',async () => {
  const f = await fixture();
  try {
    await f.service.remove();
    assert.equal(f.service.status().installed,false); assert.equal(f.service.status().connected,false);
    assert.equal((await f.nativePost({ type:'heartbeat' })).status,403);
    await f.service.install();
    assert.equal((await f.nativePost({ type:'hello' })).status,403,'reinstall never revives the removed native credential');
    assert.equal((await f.call({ action:'navigate',url:'https://example.test/path' })).status,200); // Approval alone is not execution.
    assert.equal(f.effects.length,0);
  } finally { await f.close(); }
});

test('canceling a queued request neither cancels the active operation nor later executes the queued action',async () => {
  const f = await fixture();
  try {
    f.change(p => { p.revision = 'two'; p.browser.defaultBrowsing = 'allow'; });
    const held = f.hold('navigate');
    const active = f.call({ action:'navigate',url:'https://example.test/active' });
    await held;
    const controller = new AbortController();
    const queued = fetch(f.agent.url+'/agent',{ method:'POST',headers:{ authorization:`Bearer ${f.agent.token}`,'content-type':'application/json' },body:JSON.stringify({ action:'navigate',sessionId:'controlled-session',url:'https://example.test/queued' }),signal:controller.signal });
    await new Promise(resolve => setTimeout(resolve,30));
    controller.abort(); await assert.rejects(queued);
    await new Promise(resolve => setTimeout(resolve,10));
    await f.release(); assert.equal((await active).status,200);
    await new Promise(resolve => setTimeout(resolve,30));
    assert.deepEqual(f.effects.map(input => input.url),['https://example.test/active']);
  } finally { await f.close(); }
});

test('a different Chrome peer cannot inherit conversation grants or pending approvals',async () => {
  const f = await fixture(); const now = Date.now;
  try {
    const history = await f.call({ action:'history' });
    assert.equal((await f.call({ action:'history',approvalNonce:history.data.approval.nonce,approved:true })).status,200);
    const pending = await f.call({ action:'navigate',url:'https://example.test/path' });
    Date.now = () => now()+36_000;
    const switched = await f.post(f.native,'/extension/message',{ protocol:BROWSER_PROTOCOL,extensionId:BROWSER_EXTENSION_ID,browserId:'chrome',peerId:'different-profile',type:'hello' });
    assert.equal(switched.status,200);
    assert.ok((await f.call({ action:'history' })).data.approval,'profile A history consent does not authorize profile B');
    const replayed = await f.call({ action:'navigate',url:'https://example.test/path',approvalNonce:pending.data.approval.nonce,approved:true });
    assert.equal(replayed.status,400);
    assert.equal(f.effects.length,1);
  } finally { Date.now = now; await f.close(); }
});

test('exact origin overrides and extension guards preserve site, download and CDP boundaries',() => {
  const p = policy(); p.browser.defaultBrowsing = 'allow'; p.browser.sites = [{ origin:'https://private.test',browsing:'deny',downloads:'allow' }];
  assert.equal(browserPermission(p,'https://private.test','browsing'),'deny');
  assert.equal(browserPermission(p,'https://child.private.test','browsing'),'allow');
  assert.equal(browserPermission(p,'https://private.test','downloads'),'allow');
  const guard = { ...p.browser,allowedOrigins:['https://private.test'] };
  assert.equal(permitsNavigation(guard,'https://private.test/no'),false,'a session grant cannot override a site deny');
  assert.equal(permitsNavigation(guard,'file:///etc/passwd'),false);
  assert.equal(permittedCdpMethod('Fetch.disable'),false);
  assert.equal(permittedCdpMethod('Target.createTarget'),false);
  assert.equal(permittedCdpMethod('Network.getAllCookies'),false);
  assert.equal(permittedCdpMethod('Page.setDownloadBehavior'),false);
  assert.equal(permittedCdpMethod('Runtime.evaluate'),true);
  assert.throws(() => keyDescription('cmd+v'),/Clipboard/);
  for (const chord of ['cmd+tab','alt+tab','ctrl+tab','cmd+space','ctrl+up','ctrl+meta+q']) assert.throws(() => keyDescription(chord));
  assert.deepEqual(keyDescription('shift+enter'),{ key:'Enter',modifiers:8 });
});


test('a delivered command timeout sends session cancellation before subsequent calls',async t => {
  const f = await fixture();
  try {
    f.change(value => { value.revision = 'allowed'; value.browser.defaultBrowsing = 'allow'; });
    t.mock.timers.enable({ apis:['setTimeout'] });
    const held = f.hold('navigate');
    const operation = f.call({ action:'navigate',url:'https://example.test/slow' });
    await held;
    t.mock.timers.tick(30_001);
    const timedOut = await operation;
    assert.equal(timedOut.status,400);
    assert.match(timedOut.data.error,/did not respond/);
    // The same-session next call traverses the relay after its cancellation.
    assert.equal((await f.call({ action:'tabs' })).status,200);
    assert.ok(f.controls.includes('cancel'));
    t.mock.timers.reset();
    await f.release(); // Late replies cannot resurrect the timed-out request.
    assert.equal((await f.call({ action:'tabs' })).status,200);
  } finally { t.mock.timers.reset(); await f.close(); }
});


test('browser status reports readiness without extension commands or site approval', async () => {
  const f = await fixture();
  try {
    const connected = await f.call({ action:'status' });
    assert.equal(connected.status,200);
    assert.deepEqual({ connected:connected.data.result.connected, enabled:connected.data.result.enabled }, { connected:true, enabled:true });
    assert.equal(connected.data.approval,undefined);
    assert.equal(connected.data.result.extensionDirectory,undefined);
    f.change(value => { value.enabled = false; });
    const disabled = await f.call({ action:'status' });
    assert.equal(disabled.data.result.enabled,false);
    assert.match(disabled.data.result.guidance,/turned off/);
    await f.service.remove();
    f.change(value => { value.enabled = true; });
    const disconnected = await f.call({ action:'status' });
    assert.equal(disconnected.status,200);
    assert.equal(disconnected.data.result.connected,false);
    assert.match(disconnected.data.result.guidance,/untested/);
    assert.deepEqual(f.effects,[]);
  } finally { await f.close(); }
});

test('session-owned blank tabs require no site grant and never relay an unapproved destination', async () => {
  const f = await fixture();
  try {
    const created = await f.call({ action:'tabs_create_mcp',url:'https://private.test/',tabId:99 });
    assert.equal(created.status,200);
    assert.deepEqual(f.effects[0],{ action:'tabs_create_mcp',sessionId:'controlled-session' });
    assert.deepEqual((await f.call({ action:'tabs' })).data.result.tabs,[{ id:9,url:'about:blank',title:'' }]);
    assert.equal((await f.call({ action:'get_page_text',tabId:9 })).status,400);
    const closed = await f.call({ action:'tabs_close_mcp',tabId:9 });
    assert.equal(closed.status,200);
    assert.deepEqual(f.effects[1],{ action:'tabs_close_mcp',sessionId:'controlled-session',tabId:9,expectedOrigin:'about:blank' });
    f.change(policy => { policy.revision = 'off'; policy.enabled = false; });
    assert.equal((await f.call({ action:'tabs_create_mcp' })).status,400);
    assert.equal(f.effects.length,2);
  } finally { await f.close(); }
});

test('browser MCP actions retain site approval, exact arguments, trusted policy and CDP restrictions', async () => {
  const f = await fixture();
  try {
    const request = { action:'computer',operation:'left_click',tabId:7,coordinate:[8,10] };
    const approval = (await f.call(request)).data.approval;
    assert.match(approval.label,/https:\/\/example.test/);
    const changed = await f.call({ ...request,coordinate:[9,10],approvalNonce:approval.nonce,approved:true });
    assert.equal(changed.status,400);
    assert.deepEqual(f.effects,[]);
    const granted = await f.call({ ...request,approvalNonce:(await f.call(request)).data.approval.nonce,approved:true });
    assert.equal(granted.status,200);
    assert.deepEqual(f.effects[0].coordinate,request.coordinate);
    for (const action of ['get_page_text','read_page','find','form_input','tabs_close_mcp']) {
      assert.equal((await f.call({ action })).status,400);
      const reply = await f.call({ action,tabId:7,policy:{ fullCdp:true },expectedOrigin:'https://wrong.test' });
      assert.equal(reply.status,200);
      assert.equal(f.effects.at(-1)?.expectedOrigin,'https://example.test');
      assert.equal((f.effects.at(-1)?.policy as any).fullCdp,false);
    }
    assert.equal((await f.call({ action:'navigate',url:'back',tabId:7 })).status,200);
    assert.equal((await f.call({ action:'navigate',url:'forward' })).status,400);
    assert.equal((await f.call({ action:'navigate',url:'https://example.test',force:true })).status,400);
    const diagnostics = ['read_console_messages','read_network_requests','resize_window'];
    for (const action of diagnostics) {
      const reply = await f.call({ action,tabId:7,policy:{ fullCdp:true } });
      assert.equal(reply.status,400);
      assert.match(reply.data.error,/Full CDP/);
    }
    f.change(policy => { policy.revision = 'diagnostics'; policy.browser.fullCdp = true; policy.browser.defaultBrowsing = 'allow'; });
    for (const action of diagnostics) assert.equal((await f.call({ action,tabId:7 })).status,200);
    f.change(policy => { policy.revision = 'denied'; policy.browser.defaultBrowsing = 'deny'; });
    assert.match((await f.call(request)).data.error,/denied/);
    assert.match((await f.call({ action:'tabs_close_mcp',tabId:7 })).data.error,/denied/);
  } finally { await f.close(); }
});

test('preview is private to Desktop, refreshed after approval and cleared on revocation', { timeout: 5000 }, async () => {
  const frames: unknown[] = [];
  let ready!: () => void;
  const seen = new Promise<void>(resolve => { ready = resolve; });
  const f = await fixture(session => session === 'controlled-session' ? {
    active: () => true, send: frame => { frames.push(frame); if (frames.length === 2) ready(); },
  } : undefined);
  try {
    assert.equal((await f.call({ action:'preview' })).status,400);
    const request = { action:'navigate',url:'https://example.test/' };
    const pending = await f.call(request);
    assert.deepEqual(f.effects,[]);
    const reply = await f.call({ ...request,approvalNonce:pending.data.approval.nonce,approved:true });
    assert.deepEqual(reply.data.result,{ ok:true,tabId:7 });
    await seen;
    assert.deepEqual(frames[0],{ browser:'chrome',action:'navigate',jpeg:'/9j/AA==' });
    assert.deepEqual(f.effects[1],{ action:'preview',tabId:7,expectedOrigin:'https://example.test',sessionId:'controlled-session' });
    f.change(value => { value.revision = 'revoked'; });
    assert.equal(frames.at(-1),null);
  } finally { await f.close(); }
});

test('a lost preview recipient cannot block policy revocation or preserve the old host grant', { timeout:5000 }, async () => {
  let ready!: () => void;
  const seen = new Promise<void>(resolve => { ready = resolve; });
  const f = await fixture(() => ({
    active: () => true,
    send: frame => { if (!frame) throw new Error('renderer gone'); ready(); },
  }));
  try {
    const request = { action:'navigate', url:'https://example.test/' };
    const pending = await f.call(request);
    await f.call({ ...request, approvalNonce:pending.data.approval.nonce, approved:true });
    await seen;
    f.change(value => { value.revision = 'revoked'; });
    assert.ok((await f.call(request)).data.approval);
  } finally { await f.close(); }
});

test('history previews use only the approved destination and suppress a denied destination', { timeout:5000 }, async () => {
  for (const allowed of [true, false]) {
    const frames: unknown[] = [];
    let ready!: () => void;
    const seen = new Promise<void>(resolve => { ready = resolve; });
    const f = await fixture(() => ({
      active: () => true, send: frame => { frames.push(frame); ready(); },
    }));
    try {
      const destination = 'https://history.test';
      f.change(value => {
        value.browser.defaultBrowsing = 'allow';
        if (!allowed) value.browser.sites.push({ origin:destination, browsing:'deny', downloads:'deny' });
      });
      const arrived = f.hold('navigate');
      const request = f.call({ action:'navigate', url:'back', tabId:7 });
      await arrived;
      await f.release({ tabId:7, url:destination + '/page' });
      assert.equal((await request).status,200);
      await seen;
      assert.equal(Boolean(frames[0]),allowed);
      assert.deepEqual(f.effects.filter(input => input.action === 'preview').map(input => input.expectedOrigin),
        allowed ? [destination] : []);
    } finally { await f.close(); }
  }
});

test('idle registration checks do not publish identical snapshots or consult the policy', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lingxi-browser-heartbeat-'));
  let reads = 0, messages = 0;
  const manifest = join(root, 'manifest.json');
  const service = new BrowserIntegration({
    policy: () => { reads++; return policy(); },
    descriptorPath: join(root, 'descriptor'), nativeHostPath: join(root, 'host'), bridgeExecutable: process.execPath,
    extensionDirectory: root, nativeManifestPath: manifest, onChanged: () => { messages++; },
  });
  const probe = service as unknown as { announceStatus(): void; heartbeat(): void; lastHeartbeat: number; nativeEnabled: boolean };
  try {
    await service.start();
    const initial = reads;
    for (let i = 0; i < 4; i++) probe.announceStatus();
    assert.equal(reads, initial);
    assert.equal(messages, 0);
    const { writeFileSync } = await import('node:fs');
    writeFileSync(manifest, '{}');
    probe.nativeEnabled = true;
    probe.announceStatus();
    assert.equal(messages, 1);
    probe.heartbeat();
    probe.heartbeat();
    assert.equal(messages, 2);
    probe.lastHeartbeat -= 35_001;
    probe.announceStatus();
    probe.announceStatus();
    assert.equal(messages, 3);
    assert.equal(service.status().connected, false);
    rmSync(manifest);
    probe.announceStatus();
    assert.equal(messages, 4);
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});
