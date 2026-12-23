import { app, BrowserWindow } from 'electron';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
app.setPath('userData', process.env.LINGXI_TEST_USER_DATA);
app.commandLine.appendSwitch('disable-gpu');
async function main() {
  await app.whenReady();
  const window = new BrowserWindow({ show: false, width: 1024, height: 900, webPreferences: { sandbox: true, backgroundThrottling: false } });
  try {
    window.webContents.on('console-message', event => { if (event.level === 'error') process.stderr.write(`renderer: ${event.message}\n`); });
    await window.loadURL(process.argv.find(value => value.startsWith('http://')));
    const js = source => window.webContents.executeJavaScript(source);
    const deadline = Date.now() + 10000;
    while (!await js('window.accountDesign?.ready()')) { if (Date.now() > deadline) throw new Error('Fixture not ready'); await new Promise(resolve => setTimeout(resolve, 20)); }
    if (process.env.LINGXI_DESIGN_SCREENSHOTS) {
      const { writeFile } = await import('node:fs/promises');
      const directory = process.env.LINGXI_DESIGN_SCREENSHOTS; await mkdir(directory, { recursive: true });
      const capture = async name => { await new Promise(resolve => setTimeout(resolve, 100)); await writeFile(join(directory, `${name}.png`), (await window.webContents.capturePage()).toPNG()); };
      await capture('accounts-light'); await js('window.accountDesign.show(true)'); await capture('accounts-dark');
      window.setSize(660, 900); await capture('accounts-narrow'); window.setSize(1024, 900);
      await js('window.accountDesign.show(false)'); await js('window.accountDesign.open()'); await capture('add-account');
      await js("document.querySelector('.pa-account-dialog[open] form footer button[type=button]').click()");
      await js('window.accountDesign.show(false, true)'); await capture('providers');
      await js('window.accountDesign.show(true, true)');
      window.setSize(545, 900); await capture('providers-narrow-dark'); window.setSize(1024, 900);
      await js('window.accountDesign.show(false)');
    }
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    const drag = async (from, to, selector = "button.pa-rank") => {
      const [start, end] = await js(`[${from}, ${to}].map(i => {
        const rect = document.querySelectorAll('${selector}')[i].getBoundingClientRect();
        return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
      })`);
      const input = (type, y) => window.webContents.sendInputEvent({ type, x: start.x, y, button: 'left', clickCount: 1 });
      input('mouseDown', start.y);
      for (let step = 1; step <= 12; step++) {
        input('mouseMove', Math.round(start.y + (end.y - start.y) * step / 12));
        await delay(20);
      }
      input('mouseUp', end.y);
      await delay(350);
    };
    const first = () => js("document.querySelector('.pa-name').value");
    await js('window.accountDesign.running(true)');
    await js('window.accountDesign.holdRefresh()');
    await drag(0, 1, '.pa-account-icon');
    if (await first() !== '备用 API') throw new Error('Old priority shown while saving');
    await js('window.accountDesign.finishReorder()');
    await delay(80);
    await js('window.accountDesign.releaseRefresh()');
    await delay(80);
    if (await first() !== '备用 API') throw new Error('Dragging down did not update priority');
    await drag(1, 0, '.pa-meta');
    await js('window.accountDesign.finishReorder()');
    await js('window.accountDesign.running(false)');
    if (await first() !== '日常使用') throw new Error('Dragging up did not restore priority');
    await js("document.querySelector('button.pa-rank').focus()");
    for (const keyCode of ['Space', 'Down', 'Space']) {
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode });
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode });
      await delay(250);
    }
    if (await first() !== '备用 API') throw new Error('Keyboard reorder failed');
    await js('window.accountDesign.run()');
    await drag(2, 0);
    const names = await js("Array.from(document.querySelectorAll('.pa-name'), input => input.value)");
    if (names.join('|') !== 'OpenAI|备用 API|日常使用') throw new Error('Multi-row drag changed intervening priorities: ' + names);
    const result = await js('window.accountDesign.testActions()');
    if (process.env.LINGXI_DESIGN_SCREENSHOTS) {
      const { writeFile } = await import('node:fs/promises');
      await writeFile(join(process.env.LINGXI_DESIGN_SCREENSHOTS, 'first-account.png'), (await window.webContents.capturePage()).toPNG());
    }
    await new Promise(resolve => process.stdout.write(`${JSON.stringify(result)}\n`, resolve));
  } finally { window.destroy(); }
}
main().then(() => app.exit(0), error => { process.stderr.write(`${error.stack}\n`); app.exit(1); });
