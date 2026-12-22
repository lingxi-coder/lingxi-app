import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createServer } from 'node:tls';
import { createHash, X509Certificate } from 'node:crypto';
import { connect } from 'node:net';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

// Each service and app instance has a separate profile. No account, keychain,
// trust-store change, Firebase credential or physical microphone is needed.
export async function packagedClients(ingress, mobile, stage) {
  const executablePath = process.env.ROOM_ELECTRON;
  assert.ok(isAbsolute(executablePath) && executablePath.endsWith('/LingXi Room Test.app/Contents/MacOS/LingXi Code'));
  const { _electron } = await import(pathToFileURL(process.env.LINGXI_TEST_PLAYWRIGHT).href);
  const root = mkdtempSync(join(tmpdir(), 'packaged-'));
  console.log('Packaged test artifacts', root);
  const pem = join(root, 'test.crt'),
    privateKey = join(root, 'fixture.key');
  let key;
  try {
    execFileSync(
      process.env.ROOM_OPENSSL,
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=Loopback room fixture',
        '-addext',
        stage ? 'subjectAltName=IP:127.0.0.1,DNS:demo-lingxi-voice.web.app' : 'subjectAltName=IP:127.0.0.1',
        '-keyout',
        privateKey,
        '-out',
        pem,
      ],
      { stdio: 'pipe' },
    );
    key = readFileSync(privateKey);
  } finally {
    rmSync(privateKey, { force: true });
  }
  const cert = readFileSync(pem);
  let downlink;
  const sockets = new Set(),
    servers = [];
  async function proxy(port, path, listenPort = 0) {
    const proxy = createServer({ key, cert }, (tls) => {
      const target = connect(port, '127.0.0.1');
      if (path === '/bots') downlink = target;
      for (const socket of [target, tls]) {
        sockets.add(socket);
        socket.on('error', () => socket.destroy());
        socket.on('close', () => {
          sockets.delete(socket);
          target.destroy();
          tls.destroy();
        });
      }
      tls.pipe(target).pipe(tls);
    });
    servers.push(proxy);
    proxy.listen(listenPort, '127.0.0.1');
    await once(proxy, 'listening');
    return 'wss://127.0.0.1:' + proxy.address().port + path;
  }
  const env = (address, name) => {
    const home = mkdtempSync(join(root, name + '-'));
    writeFileSync(join(home, 'test.crt'), cert);
    return { PATH: process.env.PATH, HOME: home, TMPDIR: home, ROOM_UI_HOME: home, ROOM_ADDRESS: address };
  };
  let forwardedPort;
  async function closeTransport() {
    for (const socket of sockets) socket.destroy();
    for (const server of servers) server.close();
    key.fill(0);
    if (forwardedPort) await mobile('relay-close', forwardedPort);
  }
  try {
    if (stage) {
      stage.cert = cert;
      stage.pin = createHash('sha256')
        .update(new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' }))
        .digest('base64');
      await proxy(stage.rooms.roomPort, '/voice', stage.ports.voice);
      await proxy(stage.ports.hosting, '/web', stage.ports.web);
    }
    const endpoint = new URL(
      await proxy(stage ? stage.rooms.hostPort : ingress.address().port, '/bots', mobile ? 0 : stage?.ports.bots),
    );
    if (mobile) {
      const forwarded = (
        await mobile('relay-open', endpoint.port, ...(stage ? [String(stage.ports.bots)] : []))
      ).trim();
      assert.match(forwarded, /^\d+$/);
      endpoint.port = forwarded;
      forwardedPort = forwarded;
      console.log('HOST_WSS_VIA_EMULATOR');
    }
    const address = endpoint.href;
    const child = spawn(executablePath, [], { env: env(address, 'owner'), stdio: 'pipe' });
    child.on('error', (e) => console.error(e.message));
    const exited = new Promise((resolve) => {
      child.once('error', () => resolve(false));
      child.once('exit', (status, signal) => {
        console.log('Owner process ended', status, signal);
        resolve(status === 0 && signal === null);
      });
    });
    child.stdin.on('error', () => {});
    let duplicateClose = false;
    child.stderr.on('data', (data) => {
      if (data.toString().includes('CloseMessageBox called with nonexistent ID')) duplicateClose = true;
      console.error('Owner', data.toString().slice(0, 360));
    });
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (line.startsWith('ROOM_EVENT ')) child.emit('message', { type: line.slice(11) });
    });
    child.send = (msg) => child.stdin.write(JSON.stringify(msg) + '\n');
    let instance;
    return {
      child,
      address,
      stall() {
        assert.ok(downlink && !downlink.destroyed);
        const link = downlink;
        link.pause();
        console.log('RELAY_PAUSED');
        return new Promise((resolve) =>
          setTimeout(() => {
            link.resume();
            console.log('RELAY_RESUMED');
            resolve(link === downlink && !link.destroyed);
          }, 1800),
        );
      },
      disconnect() {
        assert.ok(downlink && !downlink.destroyed);
        downlink.destroy();
      },
      async open(port) {
        const endpoint = await proxy(port, '/voice');
        instance = await _electron.launch({
          executablePath,
          args: ['--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1'],
          env: env(endpoint, 'participant'),
          timeout: 20000,
        });
        const page = await instance.firstWindow({ timeout: 12000 });
        page.on('console', (event) => {
          if (event.type() === 'error') console.error('Packaged page', event.text().slice(0, 220));
        });
        await page.waitForLoadState('domcontentloaded');
        assert.ok(await instance.evaluate(({ app }) => app.isPackaged && app.getAppPath().endsWith('app.asar')));
        assert.equal(await page.evaluate(() => typeof window.lingxi?.teams?.roomMedia), 'function');
        assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
        assert.equal(
          await page.evaluate(async () => {
            try {
              await window.lingxi.teams.teamVoice('Alice', { action: 'hostRoom' });
              return false;
            } catch {
              return true;
            }
          }),
          true,
        );
        console.log('PACKAGED_IPC_OK');
        return page;
      },
      async close() {
        const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
        try {
          if (child.exitCode === null && child.signalCode === null) child.send({ action: 'stop' });
          if (instance) await instance.close().catch(() => instance.process().kill());
          assert.equal(await exited, true, 'Approval host did not exit cleanly');
        } finally {
          clearTimeout(timer);
          await closeTransport();
        }
        assert.equal(duplicateClose, false, 'Approval was closed more than once');
      },
    };
  } catch (error) {
    await closeTransport();
    throw error;
  }
}
