import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';
import { HeadlessPipe, executable } from '../src/main/headlessPipe.js';
import { SharedBrowser } from '../src/main/sharedBrowser.js';

test(
  'rendered panel maps scaled input, picks a node and sends feedback',
  { skip: process.env.LINGXI_PANEL_SMOKE !== '1' },
  async () => {
    const bundle = await build({
      stdin: {
        loader: 'tsx',
        resolveDir: process.cwd(),
        contents: `
      import { useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { Theme } from './src/renderer/theme/ThemeContext';
      import { tokens } from './src/renderer/theme/tokens';
      import { DesktopInboxToast } from './src/renderer/components/DesktopInboxToast';
      import './src/renderer/components/DesktopInboxPanel.css';
      import { BrowserPanel } from './src/renderer/components/BrowserPanel';
      let seq=0;
      const pending=new Map();
      window.reply=(id,result,error)=>{const p=pending.get(id);pending.delete(id);if(error)p.reject(error);else p.resolve(result)};
      window.lingxi={computerSettings:{panel:(_,cmd)=>new Promise((resolve,reject)=>{
        pending.set(++seq,{resolve,reject});window.requestPanel(JSON.stringify({id:seq,cmd}));
      })}};
      function Workspace(){
        const [expanded,expand]=useState(false);
        const [pending,request]=useState(false);
        const [notice,notify]=useState();
        window.notify=()=>notify({title:'Long title '.repeat(60),body:'Reply '.repeat(80),kind:'reply',recipient:'local'});
        const toast=<DesktopInboxToast compact uid="local" locale="en" notice={notice}
          onOpen={()=>{window.opened=true;notify()}} onDismiss={()=>notify()} onPresented={async()=>{}}/>;
        window.requestApproval=value=>{request(value);if(value)expand(false)};
        return <Theme.Provider value={tokens(true)}>
          <main style={{flex:1}} {...(expanded ? {inert:''} : {})}><button>Chat</button></main>
          <BrowserPanel session="ui" zh={true} expanded={expanded} needsChat={pending} onExpand={expand} notification={toast}
            feedback={async text=>window.feedback=text} />
        </Theme.Provider>
      }
      createRoot(document.body).render(<Workspace/>);
    `,
      },
      jsx: 'automatic',
      bundle: true,
      write: false,
      outdir: 'unused',
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    const site = createServer((_, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end(
        '<style>body{margin:80px;font:32px sans-serif}input{display:block;width:360px;height:48px;font:inherit}</style>Shipping address<input id="postal" placeholder="ZIP / Postal" oninput="document.querySelector(\'p\').textContent=this.value"><p></p>',
      );
    });
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + (site.address() as { port: number }).port;
    const chrome = executable('chrome');
    const ui = new HeadlessPipe(chrome);
    const browser = new SharedBrowser(chrome, (value) => new URL(value).origin === url);
    try {
      const { targetId } = await ui.send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await ui.send('Target.attachToTarget', { targetId, flatten: true });
      const send = (method: string, params = {}) => ui.send(method, params, sessionId);
      const evaluate = async (expression: string) => {
        const response = await send('Runtime.evaluate', { expression, returnByValue: true });
        if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception.description);
        return response.result.value;
      };
      ui.onEvent = (method, params) => {
        if (method !== 'Runtime.bindingCalled') return;
        const { id, cmd } = JSON.parse(params.payload);
        browser
          .serialize(() =>
            browser.panel(cmd, async (address) => {
              await browser.dispatch({ action: 'navigate', url: address });
            }),
          )
          .then(
            (state) => evaluate('reply(' + id + ',' + JSON.stringify(state) + ')'),
            (e) => evaluate('reply(' + id + ',null,' + JSON.stringify(e.message) + ')'),
          )
          .catch(() => {});
      };
      await send('Runtime.enable');
      await send('Runtime.addBinding', { name: 'requestPanel' });
      await send('Emulation.setDeviceMetricsOverride', { width: 1180, height: 850, deviceScaleFactor: 1, mobile: false });
      const css = bundle.outputFiles.find((f) => f.path.endsWith('.css'))!.text;
      await evaluate(
        'document.head.innerHTML=' +
          JSON.stringify(
            '<style>body{margin:0;display:flex;height:100vh;font:14px system-ui}body{position:relative}' + css + '</style>',
          ),
      );
      await evaluate(bundle.outputFiles.find((f) => f.path.endsWith('.js'))!.text);
      const wait = async (expression: string) => {
        for (let i = 0; i < 80; i++) {
          if (await evaluate(expression)) return;
          await delay(50);
        }
        assert.fail(expression + ' ' + (await evaluate('document.body.innerText')));
      };
      const button = (label: string) =>
        evaluate('[...document.querySelectorAll("button")].find(b=>b.textContent==="' + label + '").click()');
      await wait('document.querySelector("input:enabled")!==null');
      await evaluate('document.querySelector("input").focus()');
      await send('Input.insertText', { text: url });
      await evaluate('document.querySelector("form").requestSubmit()');
      await wait('!!document.querySelector("img")?.naturalWidth');
      await button('接管');
      await wait('!!document.querySelector(".lx-capture")');
      const expand = () => evaluate('document.querySelector(".lx-expand").click()');
      const ready = 'document.querySelector(".lx-capture")?.readOnly===false';
      const escape = async () => {
        for (const type of ['keyDown', 'keyUp'])
          await send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      };
      await wait(ready);
      const width = 'document.querySelector(".lx-viewport").getBoundingClientRect().width';
      const checkNotice = async (action: 'open' | 'dismiss') => {
        const geometry = `[...document.querySelectorAll('header > button, form, .lx-viewport')].map(b=>b.getBoundingClientRect().toJSON())`;
        // Simulate an origin longer than the available space in a narrow panel.
        await evaluate('document.querySelector(".lx-tabs button").style.width="150px"');
        const baseline = await evaluate(geometry);
        await evaluate('window.notify()');
        await wait('!!document.querySelector(".desktop-inbox-toast")');
        assert.deepEqual(await evaluate(geometry), baseline);
        const hit = await evaluate(`(()=>{
          const card=document.querySelector('.desktop-inbox-toast').getBoundingClientRect();
          const header=document.querySelector('header').getBoundingClientRect();
          if(card.left<header.left || card.right>header.right || card.bottom>header.bottom) return false;
          return [...document.querySelectorAll('header > button, .lx-tabs button, .desktop-inbox-toast button')].every(b=>{
            const r=b.getBoundingClientRect();
            return b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))
              && (b.parentElement.tagName!=='HEADER' || card.right<=r.left)
              && (!b.closest('.lx-tabs') || r.right<=card.left);
          });
        })()`);
        assert.equal(hit, true);
        await evaluate(`document.querySelector(".desktop-inbox-toast-${action}").click()`);
        await wait('!document.querySelector(".desktop-inbox-toast")');
        if (action === 'open') assert.equal(await evaluate('window.opened'), true);
      };
      await checkNotice('dismiss');
      const before = await evaluate(width);
      await expand();
      await wait('document.querySelector("main").inert && ' + ready);
      assert.ok((await evaluate(width)) > before);
      await checkNotice('open');
      assert.equal(
        await evaluate(
          'document.querySelector(".lx-browser-body").scrollHeight===document.querySelector(".lx-browser-body").clientHeight',
        ),
        true,
      );
      await evaluate('document.querySelector("main button").focus()');
      assert.equal(await evaluate('document.activeElement===document.querySelector("main button")'), false);
      const click = async () => {
        const point = await evaluate(
          '(()=>{const r=document.querySelector(".lx-capture").getBoundingClientRect();return {x:r.left+r.width*150/960,y:r.top+r.height*140/800}})()',
        );
        for (const type of ['mousePressed', 'mouseReleased'])
          await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
      };
      await click();
      await send('Input.insertText', { text: '94105' });
      await delay(250);
      await button('标注元素');
      await wait('document.querySelector(".lx-capture").readOnly');
      await evaluate('document.querySelector(".lx-capture").focus()');
      await escape();
      await wait('document.querySelector("main").inert && ' + ready);
      await escape();
      await wait('!document.querySelector("main").inert && ' + ready);
      assert.equal(await evaluate(width), before);
      await button('标注元素');
      await wait('document.querySelector(".lx-capture").readOnly');
      await click();
      await wait('!!document.querySelector(".lx-note")');
      assert.match(await evaluate('document.querySelector("code").innerText'), /#postal/);
      await send('Input.insertText', { text: 'Check Canadian postal codes' });
      await expand();
      await wait('document.querySelector("main").inert && ' + ready);
      await evaluate('window.requestApproval(true)');
      await wait('!document.querySelector("main").inert && document.querySelector(".lx-expand").disabled');
      await send('Emulation.setDeviceMetricsOverride', { width: 640, height: 768, deviceScaleFactor: 1, mobile: false });
      await wait('document.querySelector(".lx-browser").offsetWidth===0');
      await evaluate('window.requestApproval(false)');
      await wait('document.querySelector(".lx-browser").offsetWidth>0 && ' + ready);
      await checkNotice('dismiss');
      await send('Emulation.setDeviceMetricsOverride', { width: 360, height: 768, deviceScaleFactor: 1, mobile: false });
      await checkNotice('dismiss');
      assert.equal(await evaluate('document.querySelector(".lx-note textarea").value'), 'Check Canadian postal codes');
      await button('归还并发送给 AI');
      await wait('!!window.feedback');
      assert.match(await evaluate('window.feedback'), /Check Canadian postal codes/);
      const page = await browser.agent(() => browser.dispatch({ action: 'get_page_text', expectedOrigin: url }));
      assert.match(JSON.stringify(page), /94105/);
    } finally {
      browser.pipe.close();
      ui.close();
      site.closeAllConnections();
      site.close();
    }
  },
);
