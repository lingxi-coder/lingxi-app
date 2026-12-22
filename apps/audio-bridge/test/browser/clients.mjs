import { voiceHosting } from '../../hosting.mjs';
import { DesktopRoomMedia } from '../../../electron/src/main/teams/roomMedia.ts';
import { createRequire } from 'node:module';
const { WebSocket: NodeSocket } = createRequire(
  new URL('../../../../packages/bridge-client/package.json', import.meta.url),
)('ws');
import { chromium, chrome, electron, buildSync, source } from './environment.mjs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join as pathJoin } from 'node:path';

import assert from 'node:assert/strict';

assert.ok(
  process.env.LINGXI_TEST_MIXER?.startsWith('/'),
  'Set the absolute path of the local lingxi-room-pcm test build',
);
export async function clientHarness(port = 0, packaged, stage) {
  const assets = buildSync({
    absWorkingDir: electron,
    write: false,
    bundle: true,
    platform: 'browser',
    format: 'esm',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    tsconfig: 'tsconfig.web.json',
    outfile: 'room.js',
    entryPoints: ['../audio-bridge/test/browser/room.jsx'],
    nodePaths: [electron + 'node_modules'],
  }).outputFiles;
  const files = new Map(assets.map((item) => ['/' + item.path.split('/').at(-1), item.contents]));
  files.set('/direct-voice-worklet.js', source('packages/teams/direct-voice-worklet.js'));
  const { policy } = voiceHosting(JSON.parse(source('firebase.json')), 'wss://test.invalid/voice');
  const html =
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><div id="root"></div><link rel="stylesheet" href="/room.css"><script type="module" src="/room.js"></script>';
  if (stage) {
    const web = pathJoin(stage.directory, 'web');
    for (const [path, data] of files) writeFileSync(pathJoin(web, path), data);
    writeFileSync(pathJoin(web, 'index.html'), html);
  }
  const server = createServer((req, res) => {
    if (stage) {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.url?.endsWith('?Alice'))
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; connect-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; script-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'",
      );
    else {
      // The Web fixture rewrites the participant socket to this loopback
      // listener only. Retain all other Hosting response restrictions.
      res.setHeader(
        'Content-Security-Policy',
        policy.replace('wss://test.invalid', 'ws://127.0.0.1:' + server.address().port),
      );
    }
    const path = req.url?.split('?')[0];
    if (path === '/') return res.end(html);
    if (!files.has(path)) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.setHeader('Content-Type', path.endsWith('.css') ? 'text/css' : 'text/javascript');
    res.end(files.get(path));
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const origin = stage?.origin ?? 'http://127.0.0.1:' + server.address().port;
  const desktop = new DesktopRoomMedia((url) => {
    assert.equal(url, 'wss://test.invalid/voice');
    return new NodeSocket('ws://127.0.0.1:' + server.address().port + '/voice', {
      origin: 'https://desktop.lingxi.invalid',
    });
  });
  const browser = await chromium
    .launch({
      executablePath: chrome,
      headless: true,
      args: [
        '--mute-audio',
        '--disable-background-networking',
        '--disable-sync',
        '--no-first-run',
        '--disable-extensions',
        '--no-proxy-server',
        ...(stage
          ? [
              '--host-resolver-rules=MAP demo-lingxi-voice.web.app 127.0.0.1:' +
                stage.ports.web +
                ', MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
              '--ignore-certificate-errors-spki-list=' + stage.pin,
            ]
          : ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']),
      ],
    })
    .catch((error) => {
      desktop.clear();
      server.close();
      throw error;
    });
  const errors = [];
  const btn = (p, name) => p.getByRole('button', { name, exact: typeof name === 'string' });
  const click = (p, name) => btn(p, name).click();
  async function join(name, width) {
    const actual = name === 'Alice' && packaged;
    const p = actual
      ? await packaged.open(server.address().port)
      : await browser.newPage({ viewport: { width, height: 820 }, permissions: [], serviceWorkers: 'block' });
    p.setDefaultTimeout(8000);
    p.on('pageerror', (e) => errors.push(String(e)));
    if (!actual)
      await p.route('**/*', (r) => (new URL(r.request().url()).origin === origin ? r.continue() : r.abort()));
    if (name === 'Alice' && !actual) {
      await p.exposeFunction('joinDesktop', () =>
        desktop.issue(7, name, { ticket: 'A'.repeat(43), url: 'wss://test.invalid/voice' }, () => true),
      );
      await p.exposeFunction('callMedia', (cmd) => {
        if (typeof cmd.pcm === 'string') cmd.data = Uint8Array.from(Buffer.from(cmd.pcm, 'base64')).buffer;
        delete cmd.pcm;
        desktop.handle(7, name, cmd, (frame) => {
          // Playwright marshals arrays one number at a time. Transfer each
          // binary frame as one value so UI automation does not stall IPC.
          if (frame.data instanceof ArrayBuffer) {
            frame.pcm = Buffer.from(frame.data).toString('base64');
            delete frame.data;
          }
          void p.evaluate((frame) => window.dispatchFrame(frame), frame).catch((e) => errors.push(e.message));
        });
      });
    }
    if (stage && !actual) {
      const token = await stage.identity(name === 'MoveIOS' ? 'iOS' : name);
      await p.addInitScript((value) => {
        window.fixtureSession = value;
      }, token);
      const response = await p.goto(origin + '/teams?' + name);
      assert.equal(response.status(), 200);
      assert.ok(response.headers()['content-security-policy']?.includes('wss://' + stage.local('voice')));
      console.log('HOSTED_WEB', name);
    } else if (!actual) await p.goto(origin + '/?' + name);
    await click(p, 'Team call');
    assert.equal(await p.evaluate(() => !!simulation.track), false);
    await click(p, 'Join call');
    if (name.startsWith('Move')) await btn(p, 'Move call to this device').waitFor();
    else await btn(p, 'Mute').waitFor();
    return p;
  }

  return { server, origin, desktop, browser, errors, btn, click, join };
}
