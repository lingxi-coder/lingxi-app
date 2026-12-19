import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { APP_NAME, artifactPaths, packageRoot, readJson, repoRoot } from './package-support.mjs';

const WebSocket = createRequire(join(repoRoot, 'packages/bridge-client/package.json'))('ws');
export async function runPackagedImSmoke({
  connectToDebugger,
  evaluate,
  reserveLoopbackPort,
  waitFor,
  waitForPackagedAppExit,
}) {
  const { appPath } = artifactPaths(
    packageRoot,
    readJson(join(packageRoot, 'package.json')),
    process.env.LINGXI_PACKAGE_OUTPUT_ROOT,
  );
  const resources = join(appPath, 'Contents/Resources');
  assert.equal(readJson(join(resources, 'credential-broker/broker-manifest.json')).channel, 'development');
  const renderer = pathToFileURL(join(resources, 'app.asar/out/renderer/index.html')).href + '?im-offline';
  const root = mkdtempSync('/tmp/lxim-qa-');
  const env = {
    HOME: root,
    CFFIXED_USER_HOME: root,
    TMPDIR: root,
    PATH: join(resources, 'bin') + ':/usr/bin:/bin',
    __CFPREFERENCES_AVOID_DAEMON: '1',
  };
  const port = await reserveLoopbackPort();
  const notes = [];
  async function launch(phase) {
    const debug = await reserveLoopbackPort();
    const child = spawn(
      join(appPath, 'Contents/MacOS', APP_NAME),
      [
        '--lingxi-host-diagnostics',
        '--lingxi-im-offline-smoke',
        '--disable-background-networking',
        '--user-data-dir=' + join(root, 'profile'),
        '--remote-debugging-port=' + debug,
      ],
      { env, cwd: root, stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let log = '';
    child.stderr.on('data', (data) => {
      log = (log + data).slice(-1800);
    });
    let page, browser, ws;
    try {
      ({ page, browser } = await connectToDebugger(debug, renderer));
      const js = (expression) => evaluate(page, expression, 12000);
      const until = (expression, label) => waitFor(() => js(expression), { label, timeoutMs: 15000 });
      const click = async (pattern) => {
        const button =
          'Array.from(document.querySelectorAll("button")).find(b=>!b.disabled&&/' +
          pattern +
          '/.test(b.textContent))';
        await until('!!(' + button + ')', pattern);
        await js('(' + button + ').click()');
      };
      const state = '(await window.lingxi.imChannels({action:"list"})).find(c=>c.id==="fakechat")';
      const check = (predicate, label) =>
        until('(async()=>{const r=' + state + ';return ' + predicate + '})()', label);
      await until('document.querySelectorAll("option").length===17', '17 channel settings');
      if (phase === 1) {
        await js(
          'var input=document.querySelector("input");Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(input,"' +
            port +
            '");input.dispatchEvent(new Event("input",{bubbles:true}))',
        );
        await click('保存|Save');
      }
      const start = async () => {
        await click('启动|Start');
        await check('r.status==="running" && r.values.PORT==="' + port + '"', 'fakechat running');
        ws = new WebSocket('ws://127.0.0.1:' + port + '/ws', { origin: 'http://127.0.0.1:' + port });
        await once(ws, 'open', { signal: AbortSignal.timeout(5000) });
      };
      const stop = async () => {
        ws.close();
        await click('停止|Stop');
        await check('r.status==="stopped"', 'stop');
      };
      const send = (id) => ws.send(JSON.stringify({ id, text: 'local-' + id }));
      const echo = async (id, resumed) => {
        const response = once(ws, 'message', { signal: AbortSignal.timeout(5000) });
        send(id);
        const message = JSON.parse(String((await response)[0]));
        assert.equal(message.text, (resumed ? '[模拟 · 续接] ' : '[模拟] ') + 'local-' + id);
        assert.equal(message.replyTo, id);
      };
      await start();
      if (phase === 1) {
        await echo('first', false);
        await click('暂停|Pause');
        await check('r.sessions[0]?.paused===true', 'pause acknowledged');
        await stop();
        await start();
        await check('r.sessions[0]?.paused && r.sessions[0]?.count===1', 'pause after channel restart');
        notes.push('Signed settings, reply, pause and channel restart passed');
      } else {
        await check('r.sessions[0]?.paused && r.sessions[0]?.count===1', 'pause after app restart');
        let unexpected = false;
        ws.once('message', () => {
          unexpected = true;
        });
        send('blocked');
        await delay(500);
        assert.equal(unexpected, false);
        await click('恢复|Resume');
        await check('r.sessions[0]?.paused===false', 'resume');
        await echo('continued', true);
        await check('r.sessions[0]?.count===2', 'continued binding');
        await click('重置|Reset');
        await check('r.sessions.length===0', 'reset acknowledged');
        await stop();
        await start();
        await echo('fresh', false);
        await stop();
        await click('移除|Remove');
        await click('确认|Confirm');
        await check('!r.revision', 'removed');
        notes.push(
          'Application relaunch, paused message suppression, binding resume, reset, restart and removal passed',
        );
      }
      ws.close();
      await waitForPackagedAppExit(child, async () => {
        try {
          await browser.send('Browser.close');
        } catch {}
      });
    } catch (error) {
      console.error(log);
      throw error;
    } finally {
      ws?.terminate();
      await page?.close();
      await browser?.close();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await once(child, 'exit', { signal: AbortSignal.timeout(8000) });
      }
    }
  }
  try {
    const cli = execFileSync(join(resources, 'bin/lingxi-cli'), ['im', '--help'], {
      env,
      cwd: root,
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.match(cli, /fakechat/);
    await launch(1);
    await launch(2);
    return { appPath, notes };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
