const { app, BrowserWindow, ipcMain } = require('electron');
const { join } = require('node:path');
const { mkdtempSync } = require('node:fs');
const { ImChannels } = require('./host.cjs');
const root = mkdtempSync(join(__dirname, 'sandbox-'));
app.setPath('userData', root);
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-background-networking');
let port;
let chat;
let opened;
const service = new ImChannels({
  openLocal: async (url) => {
    if (url !== 'http://127.0.0.1:' + port + '/') throw Error('unexpected destination');
    chat = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
    opened = chat.loadURL(url);
    await opened;
  },
  root,
  account: () => 'simulation',
  vault: { isEncryptionAvailable: () => false },
  bun: process.env.IM_TEST_BUN,
  entry: join(__dirname, 'resources/bin/channels/main.mjs'),
  cli: join(__dirname, 'resources/bin/lingxi-cli'),
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
app
  .whenReady()
  .then(async () => {
    const win = new BrowserWindow({
      width: 670,
      height: 800,
      show: false,
      webPreferences: { sandbox: true, contextIsolation: true, preload: join(__dirname, 'preload.cjs') },
    });
    ipcMain.handle('lingxi:im:command', (e, cmd) => {
      if (e.sender !== win.webContents || (cmd.id && cmd.id !== 'fakechat')) throw Error('simulation only');
      return service.execute(cmd);
    });
    win.webContents.session.webRequest.onBeforeRequest((d, cb) =>
      cb({
        cancel:
          !d.url.startsWith('file:') &&
          !d.url.startsWith('ws://127.0.0.1:') &&
          !d.url.startsWith('http://127.0.0.1:'),
      }),
    );
    await win.loadFile(join(__dirname, 'test.html'));
    const js = (code) => win.webContents.executeJavaScript(code);
    const wait = async (code) => {
      for (let i = 0; i < 85; i++) {
        if (await js(code)) return;
        await sleep(100);
      }
      throw Error(code + ' ' + (await js('document.body.innerText')));
    };
    const click = async (regex) => {
      const expr =
        'Array.from(document.querySelectorAll("button")).find(b=>!b.disabled&&/' +
        regex +
        '/.test(b.textContent))';
      await wait('!!(' + expr + ')');
      await js('(' + expr + ').click()');
    };
    const status = (regex) =>
      wait('/' + regex + '/.test(document.querySelector("[role=status]").textContent)');
    await wait('document.querySelectorAll("option").length===17');
    for (let i = 1; i <= 17; i++) {
      await js(
        'var el=document.querySelector("select");el.selectedIndex=' +
          i +
          '%17;el.dispatchEvent(new Event("change",{bubbles:true}))',
      );
      await sleep(35);
      if (!(await js('document.querySelectorAll("input").length>0'))) throw Error('missing field');
    }
    console.log('17 selectors rendered');
    port = 34000 + (process.pid % 10000);
    await js(
      'var p=document.querySelector("input");Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(p,"' +
        port +
        '");p.dispatchEvent(new Event("input",{bubbles:true}))',
    );
    await click('保存|Save');
    const openDisabled = () =>
      js(
        'Array.from(document.querySelectorAll("button")).find(b=>/打开本地聊天|Open local chat/.test(b.textContent))?.disabled',
      );
    if (!(await openDisabled())) throw Error('Open available before start');
    await click('启动|Start');
    await status('运行中|Running');
    console.log('started');
    await click('打开本地聊天|Open local chat');
    for (let i = 0; i < 50 && !opened; i++) await sleep(50);
    if (!opened) throw Error('Chat not opened');
    await opened;
    console.log('Settings opened verified local chat');
    const chatJS = (code) => chat.webContents.executeJavaScript(code);
    await sleep(350);
    await chatJS('window.answers=[];ws.addEventListener("message",e=>answers.push(JSON.parse(e.data)));true');
    const send = async (id) => chatJS('ws.send(JSON.stringify({text:"hello",id:"' + id + '"}))');
    await send(1);
    await sleep(500);
    if (await chatJS('answers.length!==1')) throw Error('missing reply');
    await click('暂停|Pause');
    await wait('/恢复|Resume/.test(document.body.innerText)');
    await send(2);
    await sleep(350);
    if (await chatJS('answers.length!==1')) throw Error('pause ignored');
    await click('恢复|Resume');
    await wait('/暂停|Pause/.test(document.body.innerText)');
    await send(3);
    await sleep(500);
    if (await chatJS('answers.length!==2')) throw Error('resume failed');
    await click('重置|Reset');
    await wait('!Array.from(document.querySelectorAll(\"button\")).some(b=>/重置|Reset/.test(b.innerText))');
    await click('停止|Stop');
    await status('已停止|Stopped');
    if (!(await openDisabled())) throw Error('Open available after stop');
    await click('移除|Remove');
    await click('确认|Confirm');
    await wait(
      'document.querySelector("button").disabled===false && document.querySelector("input").value==="8787"',
    );
    console.log('pass: save start reply pause resume reset stop remove');
    await service.dispose();
    app.exit(0);
  })
  .catch(async (e) => {
    console.error(e);
    await service.dispose();
    app.exit(1);
  });
