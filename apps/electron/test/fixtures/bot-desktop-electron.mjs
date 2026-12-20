// The only IPC is an allowlisted request to the in-memory simulation in the parent.
import { app, BrowserWindow, ipcMain, session } from 'electron';
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
const dir = process.env.LINGXI_DESKTOP_SIM;
app.setPath('userData', dir);
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('use-mock-keychain');
app.commandLine.appendSwitch('password-store', 'basic');
app.dock?.hide();
let serial = 0;
const pending = new Map();
createInterface({ input: process.stdin }).on('line', line => {
  const { id, value, error, token, view } = JSON.parse(line);
  if (token) {win.webContents.send('state',{token,view});return;}
  const waiter = pending.get(id);
  pending.delete(id);
  if (error) waiter.reject(new Error(error)); else waiter.resolve(value);
});
ipcMain.handle('simulation', (_, command) => new Promise((resolve, reject) => {
  const id = ++serial;
  pending.set(id, { resolve, reject });
  process.stdout.write('SIM ' + JSON.stringify({ id, command }) + '\n');
}));
let win;
async function runSimulation() {
await app.whenReady();
session.defaultSession.setPermissionRequestHandler((_, __, callback) => callback(false));
session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
  (_, callback) => callback({ cancel: true }));
win = new BrowserWindow({ show:false, width:620, height:680, webPreferences: {
  preload:join(dir, 'mock.cjs'), sandbox:true, contextIsolation:true, nodeIntegration:false, backgroundThrottling:false,
} });
async function capture(name) {
  if (!process.env.LINGXI_DESKTOP_SNAPSHOT) return;
  await delay(100);
  writeFileSync(join(process.env.LINGXI_DESKTOP_SNAPSHOT, name + '.png'),(await win.webContents.capturePage()).toPNG());
}
const run = async code => {
  let timer;
  try {
    return await Promise.race([win.webContents.executeJavaScript(code),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Fixture did not respond to ' + code)), 6000); })]);
  } finally { clearTimeout(timer); }
};
const wait = async query => {
  for (let attempt = 0; attempt < 240; attempt++) {
    if (await run('Boolean(' + query + ')')) return;
    await delay(50);
  }
  throw new Error('Timeout: ' + query + '\n' + await run('document.body.innerText'));
};
const click = async query => {
  await wait(query);
  await run('(' + query + ').click()');
};
const element = selector => 'document.querySelector(' + JSON.stringify(selector) + ')';
const row = name => `[...document.querySelectorAll(".bd-row")].find(n=>n.querySelector("strong")?.innerText===${JSON.stringify(name)})`;
const action = (name, label) => `[...(${row(name)}?.querySelectorAll("button:enabled") ?? [])].find(b=>b.innerText===${JSON.stringify(label)})`;
async function request(id, task, operate) {
  if (id !== 'local') id=id.padEnd(22,'0');
  await wait(`document.querySelector('option[value="${id}"]')`);
  await run(`{const s=document.querySelector('select');s.value='${id}';s.dispatchEvent(new Event('change',{bubbles:true}));}`);
  await wait('document.querySelector("input:enabled")');
  assert.equal(await run('document.querySelector(".bd-modes button").getAttribute("aria-pressed")'), 'true');
  if (operate) await click(element('.bd-modes button:last-child'));
  await run(`{const i=document.querySelector("input"); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,${JSON.stringify(task)});i.dispatchEvent(new Event('input',{bubbles:true}));}`);
  await click(element('.bd-primary:enabled'));
}
try {
  console.error('Simulation window ready');
  await win.loadFile(join(dir,'fixture.html'));
  for (const name of ['本机','Studio','Laptop']) {
    await click(action(name, '授权'));
    await wait(row(name) + '?.innerText.includes("已授权")');
  }
  await capture('settings');
  console.error('Simulation switching view');
  await click(element('#switch'));
  await click(element('button[aria-expanded]'));
  await request('local','观察模拟窗口',false);
  await wait(row('本机') + '?.innerText.includes("已拦截")');
  await click(action('本机','停止'));
  await wait(row('本机') + '?.innerText.includes("已停止")');
  await request('local','模拟回执丢失',false);
  await wait(row('本机') + '?.innerText.includes("处理中")');
  await click(action('本机','停止'));
  await wait(row('本机') + '?.innerText.includes("停止未确认")');
  // Let the 8s start timeout fire after the four bounded cancel attempts.
  await delay(1250);
  assert.ok(await run(row('本机') + '?.innerText.includes("停止未确认")'));
  await capture('unconfirmed');
  await click(action('本机','重试停止'));
  await wait(row('本机') + '?.innerText.includes("已停止")');
  await request('studio','点击模拟按钮',true);
  await wait(row('Studio') + '?.innerText.includes("回合结束")');
  await request('laptop','模拟待确认',true);
  await wait(row('Laptop') + '?.innerText.includes("等待授权")');
  await capture('approval');
  console.error('Simulation stopping pending action');
  await click(action('Laptop','停止'));
  await wait(row('Laptop') + '?.innerText.includes("已停止")');
  console.error('Simulation switching view');
  await click(element('#switch'));
  for (const name of ['Studio','Laptop','本机']) {
    console.error('Simulation revoking',name);
    await click(action(name,'撤销'));
    await wait(row(name) + '?.innerText.includes("未授权")');
  }
  assert.equal(await run('document.querySelector(".bot-desktop").scrollWidth > document.querySelector(".bot-desktop").clientWidth'), false);
  console.error('Simulation complete');
  process.stdout.write('PASS\n');
  app.exit(0);
} catch (error) {
  console.error(error);
  app.exit(1);
}
}
void runSimulation().catch(error => { console.error(error); app.exit(1); });
