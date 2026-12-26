const { app, BrowserWindow, ipcMain } = require('electron');
const { join } = require('node:path');
const { mkdtempSync, writeFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { ImChannels } = require('../src/main/imChannels');
const { runSettingsFixture } = require('../test/fixtures/settings-screen-process.mjs');
const root = mkdtempSync(join(__dirname, 'sandbox-'));
app.setPath('userData', root);
app.dock?.hide();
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
runSettingsFixture(app, async () => {
  await app.whenReady();
  const win = new BrowserWindow({
    width: 670,
    height: 800,
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false, preload: join(__dirname, 'preload.cjs') },
  });
  try {
    let listRequests = 0;
    ipcMain.handle('lingxi:im:command', (e, cmd) => {
      if (e.sender !== win.webContents || (cmd.id && cmd.id !== 'fakechat')) throw Error('simulation only');
      if (cmd.action === 'list') listRequests++;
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
    const wait = async (code, execute = js) => {
      for (let i = 0; i < 85; i++) {
        if (await execute(code)) return;
        await sleep(100);
      }
      throw Error(code + ' ' + (await execute('document.body.innerText')));
    };
    const click = async (regex) => {
      const expr =
        'Array.from((document.querySelector(".im-modal[open]") || document).querySelectorAll("button")).find(b=>!b.disabled&&/' +
        regex +
        '/.test(b.textContent))';
      await wait('!!(' + expr + ')');
      await js('(' + expr + ').click()');
    };
    const status = (regex) =>
      wait('/' + regex + '/.test(document.querySelector(".im-modal [role=status]")?.textContent)');
    const openSaved = async () => {
      await wait('!document.querySelector("dialog[open]") && !!document.querySelector("[data-channel=fakechat]")');
      if (await js('!!document.querySelector("input")')) throw Error('Editor leaked into list');
      await js('document.querySelector("[data-channel=fakechat]").click()');
      await wait('!!document.querySelector(".im-editor")');
    };
    await wait('!!document.querySelector(".im-page-header")');
    await js('window.dispatchEvent(new Event("focus"))');
    await sleep(1350);
    if (listRequests !== 0) throw Error('Hidden Connect page polled');
    await js('Object.defineProperty(document, "hidden", {configurable:true,value:false}); document.dispatchEvent(new Event("visibilitychange"))');
    await wait('!!document.querySelector(".im-add")');
    if (await js('!!document.querySelector(".im-editor")')) throw Error('Unexpected initial editor');
    await click('Add connection');
    await wait('document.querySelectorAll(".im-picker [data-channel]").length===17');
    const ids = await js('[...document.querySelectorAll(".im-picker [data-channel]")].map(item=>item.dataset.channel)');
    const edit = (name, value) => js(`(() => {
      const input = document.querySelector('input[name="${name}"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(String(value))});
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    for (const id of [...ids.filter(id => id !== 'fakechat'), 'fakechat']) {
      await js('document.querySelector(".im-picker [data-channel=' + id + ']").click()');
      await wait(`(() => {
        const inputs = [...document.querySelectorAll(".im-editor input")];
        return inputs.length > 0 && inputs.every(input => {
          const label = input.labels[0]?.textContent;
          return label && !label.startsWith("connect_");
        });
      })()`);
      if (id === 'telegram') {
        await edit('ALLOW', '@nickname');
        await edit('BOT_TOKEN', 'test-only');
        await wait('document.querySelector("input[name=ALLOW]").ariaInvalid==="true" && document.querySelector("button[type=submit]").disabled');
        await edit('ALLOW', '123');
        await wait('!document.querySelector("button[type=submit]").disabled');
        await edit('BOT_TOKEN', '');
        await edit('ALLOW', '');
      }
      if (id !== 'fakechat') {
        await js('document.querySelector(".im-modal header button:first-child").click()');
        await wait('!!document.querySelector(".im-picker")');
      }
    }
    console.log('17 channels opened from Add connection');
    const editPort = (value) => edit('PORT', value);
    await editPort('80');
    await wait('document.querySelector("input").ariaInvalid==="true" && document.querySelector("button[type=submit]").disabled && !document.querySelector("code")');
    port = 34000 + (process.pid % 10000);
    await editPort(port);
    await wait('document.querySelector("code")?.textContent==="http://127.0.0.1:' + port + '/"');
    await click('保存|Save');
    await openSaved();
    const openVisible = () => js('Array.from(document.querySelectorAll("button")).some(b=>/打开本地聊天|Open local chat/.test(b.textContent))');
    await status('已停止|Stopped');
    if (await openVisible()) throw Error('Open visible before start');
    await editPort(port + 1);
    // A concurrent window saves while this one has a dirty draft.
    const other = (await service.execute({ action: 'list' })).find(row => row.id === 'fakechat');
    await service.execute({ action: 'save', scope: other.scope, revision: other.revision,
      id: other.id, values: { PORT: String(port) } });
    await wait('document.querySelector(".im-editor > [role=alert]")?.textContent.includes("another window") && document.querySelector("button[type=submit]").disabled');
    if (await js('!!document.querySelector(".im-sessions")')) throw Error('Conflicting editor exposed replacement sessions');
    await wait('document.querySelector("input").value==="' + (port + 1) + '"');
    await click('Cancel');
    await wait('!!document.querySelector("dialog[open][role=alertdialog]")');
    await click('Continue editing');
    await wait('document.querySelector("input").value==="' + (port + 1) + '"');
    await click('取消|Cancel');
    await click('Discard and leave');
    await openSaved();
    await wait('document.querySelector("input").value==="' + port + '"');
    await click('启动|Start');
    await status('运行中|Running');
    console.log('started');
    await click('打开本地聊天|Open local chat');
    for (let i = 0; i < 50 && !opened; i++) await sleep(50);
    if (!opened) throw Error('Chat not opened');
    await opened;
    console.log('Settings opened verified local chat');
    const chatJS = (code) => chat.webContents.executeJavaScript(code);
    await wait('ws.readyState === WebSocket.OPEN', chatJS);
    await chatJS('window.answers=[];ws.addEventListener("message",e=>answers.push(JSON.parse(e.data)));true');
    const send = async (id) => chatJS('ws.send(JSON.stringify({text:"hello",id:"' + id + '"}))');
    await send(1);
    await wait('answers[0]?.replyTo === "1"', chatJS);
    await click('暂停|Pause');
    await wait('/恢复|Resume/.test(document.body.innerText)');
    await send(2);
    await sleep(350);
    if (await chatJS('answers.length!==1')) throw Error('pause ignored');
    await click('恢复|Resume');
    await wait('Array.from(document.querySelectorAll("button")).some(b=>!b.disabled && /暂停|Pause/.test(b.textContent))');
    await send(3);
    await wait('answers[1]?.replyTo === "3"', chatJS);
    await wait('/2 replies/.test(document.querySelector(".im-session p")?.textContent)');
    const replyIds = await chatJS('answers.map(answer => answer.replyTo)');
    const bounded = await chatJS(`(() => {
      const url = URL.createObjectURL(new Blob(['local']))
      let released = false
      const revoke = URL.revokeObjectURL
      URL.revokeObjectURL = value => { if (value === url) released = true; revoke(value) }
      add({id:'upload', from:'user', text:'caption', file:{url, name:'demo'}})
      for (let i = 0; i < 512; i++) add({ id:'fixture' + i, from:'assistant', text:'reply' })
      URL.revokeObjectURL = revoke
      return textOnly && released && !msgs.has('upload') && msgs.size === 512 && log.children.length === 512
    })()`);
    if (!bounded) throw Error('Fakechat preview retention');
    await chatJS('input.value="x".repeat(16001); form.requestSubmit()');
    await wait('input.value.length===16001 && statusText.textContent.includes("16,000")', chatJS);
    await chatJS('ws.close()');
    await wait('send.disabled && statusText.textContent.includes("Disconnected")', chatJS);
    await chatJS('input.value="unsent"; form.requestSubmit()');
    await wait('input.value==="unsent"', chatJS);
    await click('重置|Reset');
    await wait('!Array.from(document.querySelectorAll(\"button\")).some(b=>/重置|Reset/.test(b.innerText))');
    await click('停止|Stop');
    await status('已停止|Stopped');
    if (await openVisible()) throw Error('Open visible after stop');
    await click('移除|Remove');
    await wait('!!document.querySelector(".im-remove-dialog[open]")');
    await click('取消|Cancel');
    await wait('!document.querySelector(".im-remove-dialog[open]") && document.querySelector("input").value==="' + port + '"');
    await click('移除|Remove');
    await click('确认|Confirm');
    await wait('!!document.querySelector(".im-welcome .im-add") && !document.querySelector("dialog[open]")');
    await click('Add connection');
    await wait('!!document.querySelector("[data-channel=fakechat]")');
    await js('document.querySelector("[data-channel=fakechat]").click()');
    await wait('document.querySelector("input")?.value==="8787"');
    await click('Cancel');
    await wait('!document.querySelector("dialog[open]")');
    const account = createHash('sha256').update('simulation').digest('hex');
    writeFileSync(join(root, account, 'fakechat.json'), '{');
    await openSaved();
    await wait('!document.querySelector("input") && document.querySelector(".im-detail")?.textContent.includes("damaged")');
    await click('Remove');
    await click('Confirm removal');
    await wait('!!document.querySelector(".im-welcome .im-add") && !document.querySelector("dialog[open]")');
    return { channelCount: ids.length, replyIds };
  } finally {
    ipcMain.removeHandler('lingxi:im:command');
    if (chat && !chat.isDestroyed()) chat.destroy();
    if (!win.isDestroyed()) win.destroy();
    await service.dispose();
  }
});
