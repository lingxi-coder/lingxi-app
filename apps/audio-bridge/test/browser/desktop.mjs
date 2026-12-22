// Disposable macOS integration package. No production sign-in, helper launch,
// service credentials, microphone, OS privacy changes or profile reuse.
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, cpSync, renameSync } from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { buildSync, electron } from './environment.mjs';
import { createAsarArchive } from '../../../electron/scripts/package-support.mjs';

export async function runDesktop({ url, ticket, pin, cert }) {
  assert.equal(process.env.LINGXI_TEST_LIVEKIT, '1');
  assert.match(url, /^wss:\/\/127\.0\.0\.1:\d+\/voice$/);
  const root = mkdtempSync(join(tmpdir(), 'lk-desktop-'));
  const stage = join(root, 'stage'),
    app = join(root, 'LiveKitLab.app'),
    res = join(app, 'Contents/Resources');
  let child;
  try {
    mkdirSync(stage);
    cpSync(join(electron, 'out'), join(stage, 'out'), { recursive: true });
    writeFileSync(
      join(stage, 'package.json'),
      JSON.stringify({ name: 'voice-lab', version: '1.0.0', main: 'main.cjs' }),
    );
    writeFileSync(join(root, 'local.pem'), cert);
    const { outputFiles } = buildSync({
      absWorkingDir: electron,
      platform: 'node',
      target: 'node22',
      format: 'cjs',
      external: ['electron', 'bufferutil', 'utf-8-validate'],
      bundle: true,
      write: false,
      stdin: {
        resolveDir: electron,
        contents: `
        import {app,BrowserWindow} from 'electron';
        import {installTeamsIpc} from './src/main/teams/ipc.ts';
        import {reviewRoomSpeech} from './src/main/teams/roomReview.ts';
        import {join} from 'node:path';
        import {setTimeout as delay} from 'node:timers/promises';
        import {strict as assert} from 'node:assert';
        app.setPath('userData',process.env.HOME);
        app.disableHardwareAcceleration();
        app.dock?.hide();
        const nothing=()=>{},subscribe=()=>nothing;
        const address=${JSON.stringify(url)};
        let issued=false;
        const service={
          onChanged:subscribe,onMessageSnapshot:subscribe,onRosterSnapshot:subscribe,onMessagesChanged:subscribe,
          releaseMessageWatches:nothing,releaseRosterWatches:nothing,close:nothing,
          voiceSession:uid=>()=>uid==='Desktop',
          voiceSeat:async(uid,request)=>{
            assert.equal(uid,'Desktop');
            if(request.action==='capabilities')return {rooms:true};
            assert(!issued&&request.action==='joinRoom');issued=true;
            return {url:address,ticket:${JSON.stringify(ticket)}};
          },
        };
        app.whenReady().then(async()=>{
          assert(app.isPackaged,'not packaged');
          const win=new BrowserWindow({show:false,webPreferences:{sandbox:true,contextIsolation:true,backgroundThrottling:false,preload:join(__dirname,'out/preload/index.cjs')}});
          const dispose=installTeamsIpc(service,()=>[win]);
          const origin='https://'+new URL(address).host;
          win.webContents.session.setPermissionRequestHandler((_wc,_permission,reply)=>reply(false));
          win.webContents.session.webRequest.onBeforeRequest((d,cb)=>cb({cancel:!['https:','wss:'].includes(new URL(d.url).protocol)||new URL(d.url).hostname!=='127.0.0.1'}));
          try{
            await win.loadURL(origin+'/');
            const info=await win.webContents.executeJavaScript('window.runUI()');
            assert(issued&&info.tracks.length>0&&info.tracks.every(s=>s==='ended'),'release');
            assert(info.received>8&&info.energy>0.01,'no audio');
            const abort=new AbortController();
            let settled=false;
            const decision=reviewRoomSpeech(win,'Simulated Bot','Synthetic approval check',abort.signal).finally(()=>settled=true);
            await delay(450);
            assert(!settled,'review did not stay open');
            abort.abort();
            assert.equal(await decision,false);
            console.log('PACKAGED_LIVEKIT '+JSON.stringify(info));
          }finally{dispose();win.destroy();}
        }).then(()=>app.exit(0)).catch(err=>{console.error('LAB_ERROR',err.name,String(err.message).slice(0,145));app.exit(1)});
      `,
      },
    });
    writeFileSync(join(stage, 'main.cjs'), outputFiles[0].contents);
    execFileSync('/bin/cp', ['-cR', join(electron, 'node_modules/electron/dist/Electron.app'), app]);
    rmSync(join(res, 'default_app.asar'), { force: true });
    await createAsarArchive(stage, join(res, 'app.asar'));
    const executable = join(app, 'Contents/MacOS/LiveKitLab');
    renameSync(join(app, 'Contents/MacOS/Electron'), executable);
    for (const [key, value] of Object.entries({
      CFBundleIdentifier: 'invalid.lingxi.lklab',
      CFBundleExecutable: 'LiveKitLab',
      CFBundleName: 'LiveKitLab',
    }))
      execFileSync('/usr/bin/plutil', ['-replace', key, '-string', value, join(app, 'Contents/Info.plist')]);
    child = spawn(
      executable,
      [
        '--disable-background-networking',
        '--disable-sync',
        '--disable-extensions',
        '--mute-audio',
        '--no-proxy-server',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        '--ignore-certificate-errors-spki-list=' + pin,
        '--autoplay-policy=no-user-gesture-required',
        '--use-fake-device-for-media-stream',
        '--user-data-dir=' + root,
      ],
      {
        env: {
          PATH: process.env.PATH,
          HOME: root,
          TMPDIR: root,
          CFFIXED_USER_HOME: root,
          NODE_EXTRA_CA_CERTS: join(root, 'local.pem'),
        },
        timeout: 35000,
      },
    );
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => {
      const line = String(chunk)
        .split('\n')
        .find((s) => s.startsWith('LAB_ERROR'));
      if (line) console.warn(line.replace(/eyJ[\w.-]+/g, '[removed]'));
    });
    const [code] = await once(child, 'exit');
    assert.equal(code, 0);
    const result = output.split('\n').find((s) => s.startsWith('PACKAGED_LIVEKIT '));
    assert(result);
    console.log(result);
  } finally {
    if (child && child.exitCode == null && !child.signalCode) child.kill();
    rmSync(root, { recursive: true, force: true });
  }
}
