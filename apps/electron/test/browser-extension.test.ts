import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import vm from 'node:vm';
import { browserIdentity } from '../browser-extension/browserIdentity.js';
import { pageAction } from '../browser-extension/pageActions.js';
import { computerAction } from '../browser-extension/computer.js';
import { clearDiagnostics, diagnosticAction, diagnosticEvent, directCommand } from '../browser-extension/diagnostics.js';

test('extension identity distinguishes supported browsers and never assumes Chrome for an unknown host', () => {
  const brands = (...names: string[]) => ({ userAgentData: { brands: names.map(brand => ({ brand })) } });
  assert.equal(browserIdentity(brands('Chromium', 'Google Chrome')), 'chrome');
  assert.equal(browserIdentity(brands('Chromium', 'Microsoft Edge')), 'edge');
  assert.equal(browserIdentity(brands('Chromium', 'Brave')), 'brave');
  assert.equal(browserIdentity({ brave: { isBrave: () => true } }), 'brave');
  assert.equal(browserIdentity(brands('Not A Brand', 'Chromium')), 'chromium');
  assert.equal(browserIdentity({ userAgent: 'Chrome/150 Edg/150' }), 'edge');
  assert.equal(browserIdentity({ userAgent: 'Safari/605' }), null);
  assert.equal(browserIdentity({ userAgent: 'Firefox/150' }), null);
  assert.equal(browserIdentity({ ...brands('Chromium'), userAgent: 'Chrome/150 OPR/100' }), null);
  assert.equal(browserIdentity({}), null);
});
import { originOf, permitsNavigation, permittedCdpMethod, keyDescription } from '../browser-extension/policy.js';

function event() {
  const listeners: Function[] = [];
  return {
    listeners,
    addListener:(listener:Function) => listeners.push(listener),
    removeListener:(listener:Function) => { const index = listeners.indexOf(listener); if (index >= 0) listeners.splice(index,1); },
    emit:(...args:unknown[]) => listeners.forEach(listener => listener(...args)),
  };
}
function worker() {
  const incoming = event(); const disconnected = event(); const debuggerEvents = event();
  const tabs = new Map<number,any>(); const contexts = new Map<number,vm.Context>(); const replies = new Map<string,(message:any)=>void>();
  const nodes = [
    { nodeId:'1',role:{ value:'RootWebArea' },name:{ value:'Example' },childIds:['2','3','4'] },
    { nodeId:'2',role:{ value:'textbox' },name:{ value:'Account name' },backendDOMNodeId:12 },
    { nodeId:'3',role:{ value:'button' },name:{ value:'Submit' },backendDOMNodeId:13 },
    { nodeId:'4',role:{ value:'Iframe' },childIds:['5'] },
    { nodeId:'5',role:{ value:'button' },name:{ value:'Other frame' },backendDOMNodeId:14 },
  ];
  const fields = new Map<string,any>();
  class Input {
    type = 'text'; isConnected = true; value = ''; events:string[] = [];
    constructor(public ownerDocument:object) {}
    matches() { return false; }
    dispatchEvent(event:Event) { this.events.push(event.type); }
    scrollIntoView() {}
    getBoundingClientRect() { return { left:10, top:20, width:40, height:20 }; }
    contains(element:unknown) { return element === this; }
  }
  const effects: any[] = []; const commands:any[] = [];
  let tabIndex = 0; let contextIndex = 0;
  let evaluationTimeout = false; let abortedDownloads = 0;
  const downloadFetch = (...args:any[]) => evaluationTimeout ? new Promise((_resolve,reject) => {
    args[1].signal.addEventListener('abort',() => { abortedDownloads++; reject(new Error('aborted')); },{ once:true });
  }) : fetch(args[0],args[1]);
  const debuggerAttached = new Set<number>();
  const attachCalls:number[] = [];
  let setupGate: { method:string,arrived:()=>void,wait:Promise<void> } | undefined;
  const pauseSetup = async (method:string) => { const gate = setupGate; if (gate?.method === method) { setupGate = undefined; gate.arrived(); await gate.wait; } };
  let cssViewport = { clientWidth:1000,clientHeight:700,offsetX:0,offsetY:0,pageX:0,pageY:0,scale:1 };
  let holdTab: number | undefined; let release: (() => void) | undefined; let held: (() => void) | undefined;
  const heldPromise = new Promise<void>(resolve => { held = resolve; });
  class Reader {
    result?: string; onload?:()=>void; onerror?:(error:unknown)=>void;
    readAsDataURL(blob:Blob) { void blob.arrayBuffer().then(bytes => { this.result = `data:${blob.type};base64,${Buffer.from(bytes).toString('base64')}`; this.onload?.(); }).catch(error => this.onerror?.(error)); }
  }
  const chrome:any = {
    runtime:{ id:'nciganheacfkdbpdfdnjnjdkcabfbkmg',onStartup:event(),onInstalled:event(),connectNative:() => ({ onMessage:incoming,onDisconnect:disconnected,disconnect:()=>disconnected.emit(),postMessage:(message:any) => { if (message.id) { replies.get(message.id)?.(message); replies.delete(message.id); } } }) },
    alarms:{ create:()=>undefined,onAlarm:event() },action:{ onClicked:event() },
    tabs:{ onRemoved:event(),onUpdated:event(),onActivated:event(),create:async({url}:any) => {
        const tab = { id:++tabIndex,url,groupId:-1,windowId:1,status:'complete',loaderId:'initial',entries:[],currentIndex:-1 };
        tabs.set(tab.id,{ ...tab });
        await pauseSetup('create');
        return tab;
      },
      get:async(id:number) => {
        if (!tabs.has(id)) throw new Error('Missing tab');
        const snapshot = { ...tabs.get(id) };
        await pauseSetup('get');
        return snapshot;
      },
      group:async({ tabIds,groupId }:any) => { const id = groupId ?? tabIds[0]; for (const tabId of tabIds) tabs.get(tabId).groupId = id; return id; },
      remove:async(id:number) => { tabs.delete(id);chrome.tabs.onRemoved.emit(id); } },
    tabGroups:{ TAB_GROUP_ID_NONE:-1,update:async()=>undefined },
    downloads:{ download:async(input:any) => { effects.push(input); return 71; } },
    debugger:{ onEvent:debuggerEvents,onDetach:event(),attach:async(target:any)=>{ attachCalls.push(target.tabId); await pauseSetup('attach'); debuggerAttached.add(target.tabId); },detach:async(target:any)=>{ await pauseSetup('detach'); debuggerAttached.delete(target.tabId); },
      sendCommand:async(target:any,method:string,params:any = {}) => {
        commands.push({ target,method,params });
        await pauseSetup(method);
        const tab = tabs.get(target.tabId);
        if (method === 'Page.getFrameTree') return { frameTree:{ frame:{ id:'frame',url:tab.url,loaderId:tab.loaderId } } };
        if (method === 'Accessibility.getFullAXTree') return { nodes };
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport:{ ...cssViewport } };
        if (method === 'Page.captureScreenshot') return { data:'controlled-image' };
        if (method === 'Page.navigate') {
          tab.url = params.url; tab.loaderId = randomUUID();
          tab.entries.splice(++tab.currentIndex,Infinity,{ id:tab.currentIndex,url:params.url }); return {};
        }
        if (method === 'Page.getNavigationHistory') return tab;
        if (method === 'Page.navigateToHistoryEntry') { tab.currentIndex = params.entryId; tab.url = tab.entries[tab.currentIndex].url; tab.loaderId = randomUUID(); return {}; }
        if (method === 'Page.createIsolatedWorld') {
          const id = ++contextIndex;
          const document = { querySelector:(selector:string) => selector === 'article' ? { innerText:'Article content' } : undefined,body:{ innerText:'All content' },elementFromPoint:() => fields.get(String(id)) };
          contexts.set(id,vm.createContext({ document,HTMLSelectElement:class {},HTMLInputElement:Input,HTMLTextAreaElement:class {},Event,location:{ origin:new URL(tab.url).origin },fetch:downloadFetch,AbortController,Blob,FileReader:Reader,URL }));
          return { executionContextId:id };
        }
        if (method === 'DOM.resolveNode') {
          const objectId = String(params.executionContextId);
          fields.set(objectId,new Input(contexts.get(params.executionContextId)!.document));
          return { object:{ objectId } };
        }
        if (method === 'Runtime.callFunctionOn') {
          const context = contexts.get(params.executionContextId ?? Number(params.objectId))!;
          const fn = vm.runInContext('(' + params.functionDeclaration + ')',context);
          return { result:{ value:fn.apply(fields.get(params.objectId),params.arguments.map((arg:any) => arg.value)) } };
        }
        if (method === 'Runtime.evaluate') {
          try {
            const evaluation = vm.runInContext(params.expression,contexts.get(params.contextId)!);
            if (evaluationTimeout && params.awaitPromise) { void Promise.resolve(evaluation).catch(() => undefined); return { exceptionDetails:{ text:'Runtime evaluation timed out' } }; }
            return { result:{ value:await evaluation } };
          }
          catch (error) { return { exceptionDetails:{ text:error instanceof Error ? error.message : String(error) } }; }
        }
        if (method === 'Input.insertText' && target.tabId === holdTab) { held?.(); await new Promise<void>(resolve => { release = resolve; }); }
        return {};
      },
    },
  };
  const source = readFileSync(new URL('../browser-extension/worker.js',import.meta.url),'utf8').replace(/^import[^\n]*\n/gm,'');
  vm.runInNewContext(source,{ browserIdentity,pageAction,computerAction,clearDiagnostics,diagnosticAction,diagnosticEvent,directCommand,navigator:{ userAgentData:{ brands:[{ brand:'Google Chrome' }] } },chrome,crypto:{ randomUUID },URL,setTimeout,clearTimeout,originOf,permitsNavigation,permittedCdpMethod,keyDescription,console });
  const command = (payload:any,revision = 'one') => {
    const id = randomUUID(); const result = new Promise<any>(resolve => replies.set(id,resolve));
    incoming.emit({ type:'command',id,revision,payload }); return result;
  };
  const policy = (origin:string) => ({ revision:'one',sites:[],allowedOrigins:[origin],defaultBrowsing:'ask',fullCdp:false,siteTools:true });
  const holdSetup = (method:string) => {
    let arrived!:()=>void; let release!:()=>void;
    const held = new Promise<void>(resolve => { arrived = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    setupGate = { method,arrived,wait }; return { held,release };
  };
  return { command,policy,tabs,fields,holdSetup,debuggerAttached,attachCalls,
    activated:chrome.tabs.onActivated,
    updated:(tabId:number) => chrome.tabs.onUpdated.emit(tabId,{},tabs.get(tabId)),
    timeoutDownloads:()=>{ evaluationTimeout = true; },abortedDownloads:()=>abortedDownloads,viewport:(value:typeof cssViewport)=>{ cssViewport = value; },nativeEvent:(source:any,method:string,params:any)=>debuggerEvents.emit(source,method,params),controls:(value:any)=>incoming.emit(value),reconnect:()=>chrome.action.onClicked.emit(),effects,commands,hold:(tabId:number)=>{ holdTab = tabId; return heldPromise; },release:()=>release?.() };
}

test('actual worker download path never follows a denied redirect and only saves materialized data URLs',async () => {
  let blockedRequests = 0;
  const blockedServer = createServer((_request,response) => { blockedRequests++; response.end('secret'); });
  await new Promise<void>(resolve => blockedServer.listen(0,'127.0.0.1',resolve));
  const blockedOrigin = `http://127.0.0.1:${(blockedServer.address() as {port:number}).port}`;
  const server = createServer((request,response) => {
    if (request.url === '/redirect') { response.writeHead(302,{ location:blockedOrigin+'/private' }); response.end(); }
    else { response.writeHead(200,{ 'content-type':'text/plain' }); response.end('approved'); }
  });
  await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
  const address = server.address() as { port:number }; const origin = `http://127.0.0.1:${address.port}`;
  try {
    const w = worker();
    const policy = { ...w.policy(origin),sites:[{ origin:blockedOrigin,browsing:'deny',downloads:'deny' }] };
    const navigation = await w.command({ action:'navigate',sessionId:'one',url:origin+'/page',expectedOrigin:origin,policy });
    assert.ok(navigation.result);
    const rejected = await w.command({ action:'download',sessionId:'one',url:origin+'/redirect',expectedOrigin:origin,policy });
    assert.ok(rejected.error); assert.equal(blockedRequests,0); assert.equal(w.effects.length,0);
    const saved = await w.command({ action:'download',sessionId:'one',url:origin+'/file',expectedOrigin:origin,policy });
    assert.equal(saved.result.downloadId,71);
    assert.equal(w.effects.length,1); assert.match(w.effects[0].url,/^data:text\/plain;base64,/); assert.equal(w.effects[0].saveAs,true);
  } finally { server.closeAllConnections(); blockedServer.closeAllConnections(); await Promise.all([new Promise<void>(resolve => server.close(()=>resolve())),new Promise<void>(resolve => blockedServer.close(()=>resolve()))]); }
});

test('the fixed extension identity matches its shipped public manifest key',() => {
  const manifest = JSON.parse(readFileSync(new URL('../browser-extension/manifest.json',import.meta.url),'utf8'));
  const id = createHash('sha256').update(Buffer.from(manifest.key,'base64')).digest('hex').slice(0,32).split('').map(value => String.fromCharCode(97+parseInt(value,16))).join('');
  assert.equal(id,'nciganheacfkdbpdfdnjnjdkcabfbkmg');
  assert.equal(manifest.externally_connectable,undefined);
});

test('canceling one session does not invalidate an active operation owned by another session',async () => {
  const w = worker(); const origin = 'https://example.test';
  const a = await w.command({ action:'navigate',sessionId:'one',url:origin,expectedOrigin:origin,policy:w.policy(origin) });
  const b = await w.command({ action:'navigate',sessionId:'two',url:origin,expectedOrigin:origin,policy:w.policy(origin) });
  assert.ok(a.result); assert.ok(b.result);
  const held = w.hold(b.result.tabId);
  const active = w.command({ action:'type',sessionId:'two',text:'hello',expectedOrigin:origin,policy:w.policy(origin) });
  await held;
  w.controls({ type:'cancel',sessionId:'one' });
  w.release();
  assert.equal((await active).result.ok,true);
});

test('reconnect ignores old native-port listeners and does not duplicate input effects',async () => {
  const w = worker(); const origin = 'https://example.test';
  await w.command({ action:'navigate',sessionId:'one',url:origin,expectedOrigin:origin,policy:w.policy(origin) });
  w.reconnect(); await new Promise(resolve => setImmediate(resolve));
  const result = await w.command({ action:'click',sessionId:'one',x:4,y:5,expectedOrigin:origin,policy:w.policy(origin) });
  assert.equal(result.result.ok,true);
  assert.equal(w.commands.filter(command => command.method === 'Input.dispatchMouseEvent' && command.params.type === 'mousePressed').length,1);
});

test('screenshots report CSS viewport and scroll origins, and changed geometry blocks subsequent clicks',async () => {
  const w = worker(); const origin = 'https://example.test';
  const policy = w.policy(origin);
  await w.command({ action:'navigate',sessionId:'one',url:origin,expectedOrigin:origin,policy });
  w.viewport({ clientWidth:400,clientHeight:300,offsetX:10,offsetY:20,pageX:100,pageY:200,scale:1 });
  const capture = await w.command({ action:'screenshot',sessionId:'one',expectedOrigin:origin,policy });
  assert.equal(capture.result.viewport.width,400); assert.equal(capture.result.viewport.height,300);
  assert.equal(capture.result.viewport.offsetX,10); assert.equal(capture.result.viewport.pageY,200);
  const clip = w.commands.find(command => command.method === 'Page.captureScreenshot').params.clip;
  assert.equal(clip.x,100); assert.equal(clip.y,200); assert.equal(clip.width,400); assert.equal(clip.height,300);
  w.viewport({ clientWidth:401,clientHeight:300,offsetX:10,offsetY:20,pageX:100,pageY:200,scale:1 });
  const changed = await w.command({ action:'click',sessionId:'one',x:20,y:30,expectedOrigin:origin,policy });
  assert.match(changed.error,/viewport changed/);
  assert.equal(w.commands.filter(command => command.method === 'Input.dispatchMouseEvent').length,0);
});

test('Fetch guards block unapproved documents, opaque Other requests and ordinary attachment responses',async () => {
  const w = worker(); const origin = 'https://example.test';
  const navigation = await w.command({ action:'navigate',sessionId:'one',url:origin,expectedOrigin:origin,policy:w.policy(origin) });
  const source = { tabId:navigation.result.tabId };
  const paused = (params:any) => { w.nativeEvent(source,'Fetch.requestPaused',{ requestId:'request',request:{ url:origin+'/file' },...params }); return w.commands.at(-1).method; };
  assert.equal(paused({ resourceType:'Other' }),'Fetch.failRequest');
  assert.equal(paused({ resourceType:'Document',request:{ url:'https://private.test/' } }),'Fetch.failRequest');
  assert.equal(paused({ resourceType:'Document',responseStatusCode:200,responseHeaders:[{ name:'Content-Disposition',value:'attachment; filename=file.txt' },{ name:'Content-Type',value:'text/plain' }] }),'Fetch.failRequest');
  assert.equal(paused({ resourceType:'Fetch',responseStatusCode:200,responseHeaders:[{ name:'Content-Disposition',value:'attachment' }] }),'Fetch.failRequest');
  assert.equal(paused({ resourceType:'Document',responseStatusCode:200,responseHeaders:[{ name:'Content-Type',value:'text/html' }] }),'Fetch.continueResponse');
});

test('explicitly authorized same-origin attachment fetch can complete its bounded download',async () => {
  let arrived:(response:any)=>void = () => undefined;
  const pending = new Promise<any>(resolve => { arrived = resolve; });
  const server = createServer((_request,response) => arrived(response));
  await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
  const origin = `http://127.0.0.1:${(server.address() as {port:number}).port}`;
  try {
    const w = worker(); const policy = w.policy(origin);
    const navigation = await w.command({ action:'navigate',sessionId:'one',url:origin,expectedOrigin:origin,policy });
    const download = w.command({ action:'download',sessionId:'one',url:origin+'/attachment',expectedOrigin:origin,policy });
    const response = await pending;
    w.nativeEvent({ tabId:navigation.result.tabId },'Fetch.requestPaused',{ requestId:'download',request:{ url:origin+'/attachment' },resourceType:'Fetch',responseStatusCode:200,responseHeaders:[{ name:'Content-Disposition',value:'attachment; filename=allowed.txt' }] });
    assert.equal(w.commands.at(-1).method,'Fetch.continueResponse');
    response.writeHead(200,{ 'content-type':'text/plain','content-disposition':'attachment; filename=allowed.txt' }); response.end('approved');
    assert.equal((await download).result.downloadId,71);
    assert.match(w.effects[0].url,/^data:/);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(()=>resolve())); }
});


for (const stage of ['attach','Page.enable','Fetch.enable','Target.setAutoAttach']) {
  test(`revocation during ${stage} removes the stale attachment`,async () => {
    const w = worker(); const origin = 'https://example.test';
    const gate = w.holdSetup(stage);
    const cancelled = w.command({ action:'navigate',sessionId:'one',url:origin,expectedOrigin:origin,policy:w.policy(origin) });
    await gate.held;
    w.controls({ type:'revoke',revision:'two' });
    gate.release();
    assert.match((await cancelled).error,/cancelled|permissions changed/);
    assert.equal(w.debuggerAttached.has(1),false);
  });

  test(`revocation during ${stage} cleans late attachment before a new operation on the same tab`,async () => {
    const w = worker(); const origin = 'https://example.test'; const policy = w.policy(origin);
    const gate = w.holdSetup(stage);
    const cancelled = w.command({ action:'navigate',sessionId:'one',url:origin,expectedOrigin:origin,policy });
    await gate.held;
    w.controls({ type:'cancel',sessionId:'one' });
    const resumed = w.command({ action:'navigate',sessionId:'one',tabId:1,url:origin,expectedOrigin:origin,policy });
    gate.release();
    assert.match((await cancelled).error,/cancelled|permissions changed/);
    assert.ok((await resumed).result);
    assert.equal(w.debuggerAttached.has(1),true);
    assert.equal(w.attachCalls.length,2);
    w.controls({ type:'revoke',revision:'two' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(w.debuggerAttached.has(1),false);
  });
}

test('child targets recursively guard descendants before resuming execution',async () => {
  const w = worker(); const origin = 'https://example.test';
  const navigation = await w.command({ action:'navigate',sessionId:'one',url:origin,expectedOrigin:origin,policy:w.policy(origin) });
  const tabId = navigation.result.tabId;
  w.nativeEvent({ tabId },'Target.attachedToTarget',{ sessionId:'child',targetInfo:{ targetId:'child-target' } });
  await new Promise(resolve => setImmediate(resolve));
  const child = w.commands.filter(command => command.target.sessionId === 'child');
  assert.deepEqual(child.map(command => command.method),['Fetch.enable','Target.setAutoAttach','Runtime.runIfWaitingForDebugger']);
  assert.equal(child[1].params.waitForDebuggerOnStart,true);
  w.nativeEvent({ tabId,sessionId:'child' },'Target.attachedToTarget',{ sessionId:'grandchild',targetInfo:{ targetId:'grandchild-target' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(w.commands.filter(command => command.target.sessionId === 'grandchild').map(command => command.method),['Fetch.enable','Target.setAutoAttach','Runtime.runIfWaitingForDebugger']);
});


test('a timed-out download aborts its page fetch before revocation loses the controller',async () => {
  const w = worker(); const origin = 'https://example.test'; const policy = w.policy(origin);
  await w.command({ action:'navigate',sessionId:'one',url:origin,expectedOrigin:origin,policy });
  w.timeoutDownloads();
  const timedOut = await w.command({ action:'download',sessionId:'one',url:origin+'/slow',expectedOrigin:origin,policy });
  assert.match(timedOut.error,/timed out/);
  assert.equal(w.abortedDownloads(),1);
  w.controls({ type:'revoke',revision:'two' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(w.debuggerAttached.has(1),false);
});


test('a new operation waits for revocation teardown before reattaching the same tab',async () => {
  const w = worker(); const origin = 'https://example.test'; const policy = w.policy(origin);
  await w.command({ action:'navigate',sessionId:'one',url:origin,expectedOrigin:origin,policy });
  const gate = w.holdSetup('detach');
  w.controls({ type:'cancel',sessionId:'one' });
  await gate.held;
  const resumed = w.command({ action:'navigate',sessionId:'one',tabId:1,url:origin+'/resumed',expectedOrigin:origin,policy });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(w.attachCalls.length,1);
  assert.equal(w.commands.filter(command => command.method === 'Page.navigate').length,1);
  gate.release();
  assert.ok((await resumed).result);
  assert.equal(w.attachCalls.length,2);
  assert.equal(w.debuggerAttached.has(1),true);
});

test('Chrome tab calls keep empty and approved tabs inside the owning session group', async () => {
  const w = worker();
  const sessionId = 'one';
  const create = () => w.command({ action:'tabs_create_mcp', sessionId, url:'https://not-requested.example' });
  const a = await create(); const b = await create();
  assert.equal(a.result.url,'about:blank');
  assert.equal(b.result.tabId,2);
  assert.equal(w.tabs.get(1).groupId,w.tabs.get(2).groupId);
  assert.equal((await w.command({ action:'tabs', sessionId:'two' })).result.tabs.length,0);
  const close = { action:'tabs_close_mcp', expectedOrigin:'about:blank', sessionId, tabId:1 };
  assert.match((await w.command({ ...close, sessionId:'two' })).error,/session-owned/);
  w.tabs.get(1).pendingUrl = 'https://changed.test/';
  assert.match((await w.command(close)).error,/no longer empty/);
  delete w.tabs.get(1).pendingUrl;
  assert.equal((await w.command(close)).result.tabId,1);
  assert.equal(w.tabs.has(1),false);
  const origin = 'https://example.test';
  const policy = w.policy(origin);
  await w.command({ action:'navigate', url:origin, tabId:2, sessionId, expectedOrigin:origin, policy });
  assert.match((await w.command({ ...close, tabId:2 })).error,/no longer empty/);
  assert.equal((await w.command({ ...close, tabId:2, expectedOrigin:origin, policy })).result.tabId,2);
  const c = await create();
  assert.equal(w.tabs.get(c.result.tabId).groupId,3,'group is recreated after the last tab closes');
  w.tabs.get(c.result.tabId).groupId = 999;
  assert.equal((await w.command({ action:'tabs', sessionId })).result.tabs.length,0);
  assert.match((await w.command({ ...close, tabId:c.result.tabId })).error,/no longer in the session group/);
  w.updated(c.result.tabId);
  await new Promise(resolve => setImmediate(resolve));
  w.tabs.get(c.result.tabId).groupId = 3;
  assert.equal((await w.command({ action:'tabs', sessionId })).result.tabs.length,0,'returning a transferred tab does not restore access');
});

test('a new session tab is visible as soon as creation resolves, even with a delayed blank commit', async () => {
  const w = worker();
  const sessionId = 'new-tab';
  const gate = w.holdSetup('create');
  const create = w.command({ action:'tabs_create_mcp',sessionId });
  await gate.held;
  const tab = w.tabs.get(1);
  tab.url = '';
  tab.pendingUrl = 'about:blank';
  gate.release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await w.command({ action:'tabs',sessionId })).result.tabs.length,0);
  tab.url = 'about:blank';
  delete tab.pendingUrl;
  const { result } = await create;
  const listed = (await w.command({ action:'tabs',sessionId })).result.tabs;
  assert.equal(listed.length,1);
  assert.equal(listed[0].id,result.tabId);
  assert.equal(listed[0].url,'about:blank');
});

test('creation never adopts or closes a new tab that has begun navigating elsewhere', async () => {
  const w = worker();
  const sessionId = 'changed-tab';
  const gate = w.holdSetup('create');
  const pending = w.command({ action:'tabs_create_mcp',sessionId });
  await gate.held;
  w.tabs.get(1).pendingUrl = 'https://example.test/';
  gate.release();
  assert.match((await pending).error,/no longer empty/);
  assert.ok(w.tabs.has(1));
  assert.equal((await w.command({ action:'tabs',sessionId })).result.tabs.length,0);
});

test('creation leaves a tab moved, activated or pinned before grouping alone', async () => {
  for (const change of [{ groupId:99 },{ windowId:2 },{ active:true },{ pinned:true }]) {
    const w = worker();
    const sessionId = 'moved';
    const gate = w.holdSetup('create');
    const pending = w.command({ action:'tabs_create_mcp',sessionId });
    await gate.held;
    Object.assign(w.tabs.get(1),change);
    gate.release();
    assert.match((await pending).error,/no longer/);
    assert.equal(w.tabs.get(1).groupId,change.groupId ?? -1);
    assert.equal((await w.command({ action:'tabs',sessionId })).result.tabs.length,0);
    assert.equal(w.activated.listeners.length,0);
  }
});

test('a pending blank is cleaned on cancellation but never after a user takeover', async () => {
  for (const action of ['cancel','activate','pin','move','cancel-then-navigate']) {
    const w = worker();
    const sessionId = 'delayed';
    const gate = w.holdSetup('create');
    const pending = w.command({ action:'tabs_create_mcp',sessionId });
    await gate.held;
    const tab = w.tabs.get(1);
    tab.url = '';
    tab.pendingUrl = 'about:blank';
    gate.release();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(tab.groupId,1);
    if (action.startsWith('cancel')) {
      // The first cleanup read sees an uncommitted tab. Only the next
      // snapshot can distinguish the blank from a user navigation.
      const cleanup = w.holdSetup('get');
      w.controls({ type:'cancel',sessionId });
      await cleanup.held;
      cleanup.release();
    }
    if (action === 'activate') w.activated.emit({ tabId:1 });
    if (action === 'pin') tab.pinned = true;
    if (action === 'move') tab.groupId = 99;
    tab.url = action === 'cancel-then-navigate' ? 'https://example.test/' : 'about:blank';
    delete tab.pendingUrl;
    assert.match((await pending).error,action.startsWith('cancel') ? /cancelled/ : /no longer/);
    assert.equal(w.tabs.has(1),action !== 'cancel');
    assert.equal((await w.command({ action:'tabs',sessionId })).result.tabs.length,0);
    assert.equal(w.activated.listeners.length,0);
  }
});

test('cancelled tab creation cleans only the untouched blank tab', async () => {
  for (const userOpenedPage of [false,true]) {
    const w = worker();
    const gate = w.holdSetup('create');
    const pending = w.command({ action:'tabs_create_mcp',sessionId:'tab-start' });
    await gate.held;
    w.controls({ type:'cancel',sessionId:'tab-start' });
    if (userOpenedPage) w.tabs.get(1).pendingUrl = 'https://example.test/';
    gate.release();
    assert.match((await pending).error,/cancelled/);
    assert.equal(w.tabs.has(1),userOpenedPage);
    assert.equal((await w.command({ action:'tabs',sessionId:'tab-start' })).result.tabs.length,0);
  }
});

test('history navigation uses an explicit owned tab and a currently approved destination', async () => {
  const w = worker();
  const origin = 'https://example.test';
  const first = 'https://first.test';
  const sessionId = 'history';
  const visit = (url:string) => w.command({ action:'navigate', url, sessionId, expectedOrigin:url, policy:w.policy(url) });
  await visit(first);
  await visit(origin);
  const back = { action:'navigate', sessionId, url:'back', expectedOrigin:origin, policy:w.policy(origin) };
  assert.match((await w.command(back)).error,/Tab ID/);
  assert.match((await w.command({ ...back, tabId:1 })).error,/approved history/);
  const both = { ...back.policy, allowedOrigins:[first,origin] };
  assert.equal((await w.command({ ...back, tabId:1, policy:both })).result.url,first);
  assert.equal((await w.command({ ...back, tabId:1, policy:both, url:'forward', expectedOrigin:first })).result.url,origin);
  assert.match((await w.command({ ...back,tabId:1,force:true })).error,/discard/);
  assert.deepEqual(w.commands.filter(c => c.method === 'Page.navigateToHistoryEntry').map(c => c.params.entryId),[0,1]);
});

test('page reads expose bounded top-frame references and edited controls receive only data', async () => {
  const w = worker();
  const origin = 'https://example.test';
  const policy = w.policy(origin);
  const base = { sessionId:'page', expectedOrigin:origin, policy };
  await w.command({ ...base, action:'navigate', url:origin });
  const page = (action:string,input:Record<string,unknown> = {}) => w.command({ ...base, tabId:1, action, ...input });
  const tree = (await page('read_page',{ filter:'interactive' })).result.text;
  assert.match(tree,/Account name/);
  assert.doesNotMatch(tree,/Other frame|RootWebArea/);
  const ref = tree.match(/textbox "Account name" \[(ref_\d+)\]/)[1];
  const found = (await page('find',{ query:'account input' })).result.text;
  assert.equal(found,tree.trim().split('\n')[0]);
  assert.match((await page('read_page',{ ref_id:ref })).result.text,/Account name/);
  assert.match((await page('read_page',{ max_chars:10 })).result.text,/Truncated/);
  assert.equal((await page('get_page_text')).result.text,'Article content');
  assert.match((await page('get_page_text',{ max_chars:5 })).result.text,/^Artic\n\[Truncated/);
  const value = '"); throw Error("must not execute"); //';
  assert.equal((await page('form_input',{ ref,value })).result.ok,true);
  const field = [...w.fields.values()].at(-1);
  assert.equal(field.value,value);
  assert.deepEqual(field.events,['input','change']);
  const calls = w.commands.filter(c => c.method === 'Runtime.callFunctionOn');
  assert.ok(calls.every(c => !c.params.functionDeclaration.includes(value)));
  assert.equal((await page('computer',{ operation:'scroll_to',ref })).result.ok,true);
  assert.equal((await page('computer',{ operation:'left_click',ref })).result.ok,true);
  const clicked = w.commands.find(c => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed');
  assert.deepEqual([clicked.params.x, clicked.params.y],[30,30]);
  w.tabs.get(1).loaderId = randomUUID();
  assert.match((await page('form_input',{ ref,value })).error,/stale element/);
  assert.match((await page('read_page',{ ref_id:ref })).error,/stale element/);
});

test('computer actions use CSS coordinates independent of screenshot scale and handle balanced input', async () => {
  const w = worker();
  const origin = 'https://example.test';
  const base = { sessionId:'pointer', expectedOrigin:origin, policy:w.policy(origin) };
  await w.command({ ...base, action:'navigate', url:origin });
  const act = (operation:string,input:Record<string,unknown> = {}) => w.command({ ...base, tabId:1, action:'computer', operation, ...input });
  w.viewport({ clientWidth:800,clientHeight:600,offsetX:10,offsetY:20,pageX:100,pageY:200,scale:1 });
  const shot = (await act('screenshot',{ scale:0.5 })).result;
  assert.equal(shot.viewport.width,800);
  const zoom = (await act('zoom',{ region:[20,30,100,150],scale:0.8 })).result;
  assert.equal(zoom.viewport.width,80);
  const clips = w.commands.filter(c => c.method === 'Page.captureScreenshot').map(c => c.params.clip);
  assert.deepEqual(clips[1],{ x:110,y:210,width:80,height:120,scale:0.8 });
  assert.match((await act('zoom',{ region:[0,0,1,1] })).error,/inside/);
  assert.match((await act('screenshot',{ save_to_disk:true })).error,/not available/);
  assert.match((await act('wait',{ duration:11 })).error,/10 seconds/);
  assert.equal((await act('wait',{ duration:0 })).result.ok,true);
  const coordinate = [40,50];
  assert.match((await act('left_click',{ coordinate,modifiers:'cmd' })).error,/Modifier/);
  assert.match((await act('left_click',{ coordinate:[900,40] })).error,/outside/);
  for (const operation of ['left_click','right_click','double_click','triple_click','hover']) {
    assert.equal((await act(operation,{ coordinate })).result.ok,true);
  }
  assert.equal((await act('left_click_drag',{ coordinate,start_coordinate:[10,20] })).result.ok,true);
  assert.equal((await act('scroll',{ coordinate,scroll_direction:'up' })).result.ok,true);
  const mouse = w.commands.filter(c => c.method === 'Input.dispatchMouseEvent').map(c => c.params);
  assert.equal(mouse.filter(c => c.type === 'mousePressed').length,8);
  assert.equal(mouse.filter(c => c.type === 'mouseReleased').length,8);
  assert.equal(mouse.at(-1).deltaY,-300);
  assert.equal(mouse.find(c => c.buttons === 1).x,40);
  assert.match((await act('key',{ text:'Return cmd+v' })).error,/Clipboard/);
  assert.equal(w.commands.filter(c => c.method === 'Input.dispatchKeyEvent').length,0);
  assert.equal((await act('key',{ text:'Tab Return',repeat:2 })).result.ok,true);
  assert.equal(w.commands.filter(c => c.method === 'Input.dispatchKeyEvent').length,8);
  assert.equal((await act('type',{ text:'hello' })).result.ok,true);
  assert.equal(w.commands.filter(c => c.method === 'Input.insertText').length,1);
});

test('computer never repeats a key after cancellation and still sends the matching key release', async () => {
  const w = worker();
  const origin = 'https://example.test';
  const base = { sessionId:'keys', expectedOrigin:origin, policy:w.policy(origin) };
  await w.command({ ...base, action:'navigate', url:origin });
  const gate = w.holdSetup('Input.dispatchKeyEvent');
  const pending = w.command({ ...base,tabId:1,action:'computer',operation:'key',text:'Enter',repeat:5 });
  await gate.held;
  w.controls({ type:'cancel',sessionId:'keys' });
  gate.release();
  assert.match((await pending).error,/cancelled/);
  assert.deepEqual(w.commands.filter(c => c.method === 'Input.dispatchKeyEvent').map(c => c.params.type),['keyDown','keyUp']);
});

test('diagnostics are scoped to the approved tab and discarded on navigation and cancellation', async () => {
  const w = worker(); const origin = 'https://example.test';
  const base = { sessionId:'diagnostics',expectedOrigin:origin,policy:{ ...w.policy(origin),fullCdp:true } };
  const navigate = () => w.command({ ...base,action:'navigate',url:origin });
  await navigate();
  const read = () => w.command({ ...base,tabId:1,action:'read_network_requests' });
  const event = (source:any) => w.nativeEvent(source,'Network.requestWillBeSent',{
    frameId:'frame',loaderId:w.tabs.get(1).loaderId,documentURL:origin,request:{ method:'GET',url:origin + '/page' },
  });
  assert.match((await read()).result.text,/Started observing/);
  event({ tabId:1,sessionId:'child' });
  assert.doesNotMatch((await read()).result.text,/\/page/);
  event({ tabId:1 });
  assert.match((await read()).result.text,/\/page/);
  await navigate();
  assert.equal(w.commands.filter(command => command.method === 'Network.disable').length, 1);
  assert.match((await read()).result.text,/Started observing/);
  w.controls({ type:'cancel',sessionId:base.sessionId });
  assert.match((await read()).result.text,/Started observing/);
  const denied = await w.command({ ...base,tabId:1,action:'resize_window',width:800,height:600,policy:w.policy(origin) });
  assert.match(denied.error,/Full CDP/);
});

test('internal preview is bounded, origin checked and does not replace the last action viewport', async () => {
  const w = worker(); const origin = 'https://example.test';
  const policy = w.policy(origin);
  const input = { sessionId:'one',expectedOrigin:origin };
  const nav = await w.command({ ...input,action:'navigate',url:origin,policy });
  const preview = { ...input,action:'preview',tabId:nav.result.tabId };
  assert.ok((await w.command({ ...preview,sessionId:'other' })).error);
  assert.ok((await w.command({ ...preview,expectedOrigin:'https://other.test' })).error);
  await w.command({ ...input,action:'screenshot',policy });
  w.viewport({ clientWidth:1440,clientHeight:900,offsetX:0,offsetY:0,pageX:0,pageY:0,scale:1 });
  assert.equal((await w.command(preview)).result.jpeg,'controlled-image');
  const capture = w.commands.filter(c => c.method === 'Page.captureScreenshot').at(-1)!.params;
  assert.equal(capture.format,'jpeg');
  assert.equal(capture.clip.scale,0.5);
  assert.match((await w.command({ ...input,action:'click',x:20,y:20,policy })).error,/viewport changed/);
});

test('preview rejects document replacement during capture and never adds pointer input to a click', async () => {
  const w = worker(), origin = 'https://example.test';
  const input = { sessionId:'one', expectedOrigin:origin, policy:w.policy(origin) };
  const nav = await w.command({ ...input, action:'navigate', url:origin });
  const tabId = nav.result.tabId;
  assert.ok((await w.command({ ...input, action:'click', tabId, x:50, y:70 })).result.ok);
  assert.deepEqual(w.commands.filter(c => c.method === 'Input.dispatchMouseEvent').map(c => c.params.type),
    ['mousePressed', 'mouseReleased']);
  const preview = { ...input, action:'preview', tabId };
  const frame = (await w.command(preview)).result;
  assert.equal(frame.x, 0.05);
  assert.equal(frame.y, 0.1);
  const gate = w.holdSetup('Page.captureScreenshot');
  const pending = w.command(preview);
  await gate.held;
  w.tabs.get(tabId).loaderId = randomUUID();
  gate.release();
  assert.match((await pending).error, /document changed/);
});
