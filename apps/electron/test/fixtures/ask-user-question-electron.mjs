import { app, BrowserWindow } from 'electron';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { writeFileSync } from 'node:fs';

app.setPath('userData', process.env.LINGXI_TEST_USER_DATA);
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 784, height: 520 });
  const run = expression => win.webContents.executeJavaScript(expression);
  const wait = async expression => {
    for (let i = 0; i < 120; i++) {
      if (await run(expression)) return;
      await delay(25);
    }
    throw new Error(expression + ' failed: ' + await run('document.body.innerText'));
  };
  await win.loadURL(process.argv.find(value => value.startsWith('http://')));
  await wait('document.querySelector(".ask-dialog-mic") !== null');
  win.webContents.focus();
  await run(`window.mic = document.querySelector('.ask-dialog-mic');
    window.reply = document.querySelector('.ask-dialog-composer-input');
    window.send = document.querySelector('.desktop-dialog-action--primary');
    reply.focus()`);
  if (process.env.LINGXI_QUESTION_PREVIEW) {
    await delay(200);
    const height = await run('Math.ceil(document.querySelector("section").getBoundingClientRect().bottom) + 10');
    writeFileSync(process.env.LINGXI_QUESTION_PREVIEW, (await win.webContents.capturePage({ x: 0, y: 22, width: 784, height: height - 22 })).toPNG());
  }
  assert.equal(await run('send.disabled'), true);
  await run('document.querySelector("#toggle-ready").click()');
  await wait('!document.querySelector(".ask-dialog-mic") && !reply.hidden');
  await run('document.querySelector("#toggle-ready").click()');
  await wait('document.querySelector(".ask-dialog-mic") !== null');
  await run('window.mic = document.querySelector(".ask-dialog-mic"); mic.click()');
  await wait('events.length === 2 && !mic.disabled && listenerCount() === 1');
  await run(`window.wave = document.querySelector('.ask-dialog-composer canvas');
    window.initial = wave.toDataURL();
    emitLevel(0.1)`);
  await wait('wave.clientWidth > 100 && wave.toDataURL() !== initial && reply.hidden && send.disabled');
  await run('document.querySelector("#toggle-ready").click()');
  await delay(50);
  assert.equal(await run('mic.isConnected && !mic.disabled && wave.isConnected'), true);
  await run('mic.click()');
  await wait('reply.value === "dictated answer" && !send.disabled && !reply.hidden && !wave.isConnected && !listenerCount()');
  assert.equal(await run('document.querySelector("output").textContent'), '');
  await wait('!document.querySelector(".ask-dialog-mic")');
  await run('document.querySelector("#toggle-ready").click()');
  await wait('!!document.querySelector(".ask-dialog-mic")');
  await run('window.mic = document.querySelector(".ask-dialog-mic"); send.click()');
  await wait('document.querySelector("output").textContent.includes("dictated answer")');
  await run('mic.click()');
  await wait('events.length === 6 && listenerCount() === 1');
  await run('document.querySelector("#replace").click()');
  await wait('events.length === 8 && !reply.value && send.disabled && !listenerCount() && !reply.hidden');
  const events = await run('window.events');
  for (const offset of [0, 4]) {
    const id = events[offset].split(':')[1];
    assert.deepEqual(events.slice(offset, offset + 4), ['retain', 'listen', offset ? 'cancel' : 'finish', 'release'].map(name => name + ':' + id));
  }
  win.setContentSize(360, 520);
  await delay(100);
  assert.equal(await run('reply.clientWidth > 100 && send.getBoundingClientRect().right < innerWidth'), true);
  app.exit(0);
}).catch(error => {
  console.error(error);
  app.exit(1);
});
