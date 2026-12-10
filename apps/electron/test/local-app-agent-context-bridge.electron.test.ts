import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { LOCAL_APP_SDK } from '../src/preload/localAppSdk.ts';
import { CH_LOCAL_APP_NATIVE } from '../src/shared/localAppNative.ts';
import { parseManifest } from '../src/main/local-apps/manifest.ts';

test('Electron 43 guest preload carries AG-UI files and gates voice input on user activation', async t => {
  if (process.platform !== 'darwin') { t.skip('the isolated Electron 43 smoke runs on macOS'); return; }
  const testDirectory = dirname(fileURLToPath(import.meta.url));
  const electronBinary = join(testDirectory, '../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
  try { await fs.access(electronBinary); } catch { t.skip('Electron dev binary is unavailable'); return; }
  const appDirectory = await fs.mkdtemp(join(tmpdir(), 'lingxi-electron-file-bridge-'));
  t.after(() => fs.rm(appDirectory, { recursive: true, force: true }));
  await fs.writeFile(join(appDirectory, 'package.json'), JSON.stringify({ name: 'local-app-file-bridge-smoke', version: '1.0.0', main: 'main.cjs' }));
  await build({ entryPoints: [join(testDirectory, '../src/preload/localApp.ts')], bundle: true, platform: 'node',
    format: 'cjs', external: ['electron'], outfile: join(appDirectory, 'preload.cjs') });
  const example = join(testDirectory, '../../../fixtures/local-apps/v2/voice-agent');
  const manifest = parseManifest(JSON.parse(await fs.readFile(join(example, 'lingxi-app.json'), 'utf8')));
  assert.deepEqual(manifest.capabilities?.toSorted(), ['agent', 'microphone']);
  const html = await fs.readFile(join(example, 'index.html'), 'utf8');
  await fs.writeFile(join(appDirectory, 'voice.html'), html.replace('<head>', () => `<head><script>${LOCAL_APP_SDK}</script>`));
  await fs.copyFile(join(example, 'app.mjs'), join(appDirectory, 'app.mjs'));
  await fs.writeFile(join(appDirectory, 'index.html'), `<!doctype html><html><head></head><body><script>${LOCAL_APP_SDK}</script><script>
    window.localAppTest = (async () => {
      const denied = await localApp.agent.voice.listen().then(() => 'unexpected', error => error.code);
      if (denied !== 'user_gesture_required') throw new Error('Unprompted listen was admitted');
      if (typeof localApp.agent.voice.openRealtime !== 'function' || localApp.agent.voice.record) throw new Error('Wrong voice API');
      const [file] = await localApp.files.pick({ multiple: false, accept: '.txt' });
      const part = await localApp.agent.file(file);
      part.id = 'file-part-one';
      const started = await localApp.agent.tasks.start({ threadId: 'electron-thread', runId: 'electron-run',
        messages: [{ id: 'user-one', role: 'user', content: [part] }] });
      return { isFile: file instanceof File, fileBytes: Array.from(new Uint8Array(await file.arrayBuffer())),
        contentType: part.type, sourceType: part.source.type, runId: started.runId };
    })();
  </script></body></html>`);
  await fs.writeFile(join(appDirectory, 'main.cjs'), `
    const { app, BrowserWindow, ipcMain } = require('electron');
    const path = require('node:path');
    app.setPath('userData', path.join(__dirname, 'profile'));
    app.setPath('sessionData', path.join(__dirname, 'session'));
    app.commandLine.appendSwitch('disable-gpu');
    const voiceCalls = [];
    ipcMain.handle(${JSON.stringify(CH_LOCAL_APP_NATIVE)}, (_event, { method, args }) => {
      if (method === 'files.pick') return { files: [{ name: 'picked.txt', mediaType: 'text/plain', size: 3, lastModified: 7,
        bytes: new Uint8Array([4, 5, 6]).buffer }] };
      if (method === 'agent.voice.capabilities') return { ok: true, value: { listen: true, speak: true, realtime: true } };
      if (method.startsWith('agent.voice.')) {
        voiceCalls.push([method, args]);
        return method === 'agent.voice.listen' ? { ok: true, value: { text: '春天' } } : { ok: true };
      }
      if (method === 'agent.tasks.events') {
        const { threadId, runId } = global.__submitted;
        return { sequence: 5, events: [
          { type: 'RUN_STARTED', threadId, runId, protocolVersion: '1.0' },
          { type: 'TEXT_MESSAGE_START', messageId: 'reply', role: 'assistant' },
          { type: 'TEXT_MESSAGE_CONTENT', messageId: 'reply', delta: Array.isArray(global.__submitted.messages[0].content)
            ? '两个三声连在一起，「小」要往上扬。跟我读，小草。' : '春天到了，小草发芽了。' },
          { type: 'TEXT_MESSAGE_END', messageId: 'reply' },
          { type: 'RUN_FINISHED', threadId, runId, outcome: { type: 'success' } },
        ] };
      }
      if (method !== 'agent.tasks.start') throw new Error('Unexpected guest request');
      const input = args.input;
      const part = input.messages?.[0]?.content?.[0];
      global.__submitted = input;
      global.__fileWasSentDirectly = typeof File !== 'undefined' && part instanceof File;
      return { runId: input.runId, isArrayBuffer: part?.source?.value instanceof ArrayBuffer,
        dataSource: part?.source, partType: part?.type, fileWasSentDirectly: global.__fileWasSentDirectly };
    });
    app.whenReady().then(async () => {
      const window = new BrowserWindow({ show: false, webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true } });
      await window.loadFile(path.join(__dirname, 'index.html'));
      try {
        const result = await window.webContents.executeJavaScript('window.localAppTest');
        const submitted = global.__submitted;
        const part = submitted?.messages?.[0]?.content?.[0];
        const verified = result.isFile && JSON.stringify(result.fileBytes) === '[4,5,6]' && result.runId === 'electron-run'
          && result.contentType === 'document' && result.sourceType === 'data'
          && submitted?.protocolVersion === '1.0'
          && part?.source?.value === 'BAUG' && part?.source?.mimeType === 'text/plain'
          && part?.metadata?.['com.lingxi.localApp']?.filename === 'picked.txt'
          && part?.source?.value instanceof ArrayBuffer === false
          && !global.__fileWasSentDirectly;
        await window.loadFile(path.join(__dirname, 'voice.html'));
        const run = (source, gesture = false) => window.webContents.executeJavaScript(source, gesture);
        const waitFor = async source => {
          for (let i = 0; i < 150; i++) {
            if (await run(source)) return;
            await new Promise(resolve => setTimeout(resolve, 20));
          }
          throw new Error(source + ' did not complete: ' + await run("document.getElementById('status').textContent"));
        };
        if (await run("!!document.getElementById('record')")) throw new Error('Obsolete recording control');
        await waitFor("!document.getElementById('listen').disabled");
        await run("document.getElementById('listen').click()", true);
        await waitFor("document.getElementById('draft').value === '春天'");
        if (submitted !== global.__submitted || voiceCalls.length !== 1) throw new Error('Dictation auto-submitted');
        await run("document.getElementById('draft').value += '怎么造句？'; document.getElementById('send').click()", true);
        await waitFor("document.getElementById('answer').textContent === '春天到了，小草发芽了。'");
        if (global.__submitted.messages[0].content !== '春天怎么造句？' || voiceCalls.length !== 1) throw new Error('Wrong reviewed text or autoplay');
        await run("document.getElementById('speak').click()", true);
        await waitFor("document.getElementById('status').textContent === '朗读完成。'");
        if (voiceCalls.length !== 2 || voiceCalls[0][0] !== 'agent.voice.listen' || voiceCalls[0][1].language !== 'zh-CN'
          || voiceCalls[1][0] !== 'agent.voice.speak' || voiceCalls[1][1].text !== '春天到了，小草发芽了。' || voiceCalls[1][1].rate !== 0.9) {
          throw new Error('Wrong voice IPC payload ' + JSON.stringify(voiceCalls));
        }
        if (process.env.LINGXI_TEST_ARTIFACT_DIR) {
          await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
          const screenshot = await window.webContents.capturePage();
          require('node:fs').writeFileSync(path.join(process.env.LINGXI_TEST_ARTIFACT_DIR, 'voice-example.png'), screenshot.toPNG());
        }
        console.log('RESULT:' + JSON.stringify({ verified, result, contentPart: part,
          sourceValueWasArrayBuffer: part?.source?.value instanceof ArrayBuffer, fileWasSentDirectly: global.__fileWasSentDirectly }));
        app.exit(verified ? 0 : 1);
      } catch (error) { console.error('SMOKE_ERROR:' + (error?.stack || error)); app.exit(1); }
    });
  `);
  const child = spawn(electronBinary, [appDirectory], {
    cwd: appDirectory,
    env: { ...process.env, NODE_PATH: join(testDirectory, '../node_modules') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  let exitSignal: NodeJS.Signals | null = null;
  const exitCode = await new Promise<number>((resolve, reject) => {
    const timeout = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`Electron file bridge smoke timed out\n${stdout}\n${stderr}`)); }, 30_000);
    child.once('error', error => { clearTimeout(timeout); reject(error); });
    child.once('close', (code, signal) => { clearTimeout(timeout); exitSignal = signal; resolve(code ?? -1); });
  });
  assert.equal(exitCode, 0, `signal=${exitSignal}\n${stdout}\n${stderr}`);
  const resultLine = stdout.split('\n').find(line => line.startsWith('RESULT:'));
  assert.ok(resultLine, `${stdout}\n${stderr}`);
  assert.deepEqual(JSON.parse(resultLine.slice('RESULT:'.length)), {
    verified: true,
    result: { isFile: true, fileBytes: [4, 5, 6], contentType: 'document', sourceType: 'data', runId: 'electron-run' },
    contentPart: { type: 'document', id: 'file-part-one', source: { type: 'data', value: 'BAUG', mimeType: 'text/plain' },
      metadata: { 'com.lingxi.localApp': { version: 1, filename: 'picked.txt' } } },
    sourceValueWasArrayBuffer: false,
    fileWasSentDirectly: false,
  });
});
