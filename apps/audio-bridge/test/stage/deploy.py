"""Start a disposable Firebase test site and its only function, teamsApi."""
import json
import os
import select
import socketserver
import threading
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

APP = Path(__file__).resolve().parents[4]
PROJECT = 'demo-lingxi-voice'
LOCAL = '127.0.0.1'


def port():
    with socket.socket() as sock:
        sock.bind((LOCAL, 0))
        return sock.getsockname()[1]


def stage(root):
    # Publish only the isolated Web client. A normal release index can
    # initialize services belonging to the live application.
    (root / 'web').mkdir()
    (root / 'web/index.html').write_text('<!doctype html><title>LingXi isolated test site</title>')
    backend = root / 'backend'
    shutil.copytree(APP / 'apps/firebase/src', backend / 'src')
    (backend / 'node_modules').symlink_to((APP / 'apps/firebase/node_modules').resolve(strict=True))
    manifest = json.loads((APP / 'apps/firebase/package.json').read_text())
    manifest['main'] = 'entry.mjs'
    (backend / 'package.json').write_text(json.dumps(manifest))
    (backend / 'entry.mjs').write_text("export { teamsApi } from './src/index.mjs';\n")
    shutil.copyfile(APP / 'apps/firebase/catalog-policy.json', backend / 'catalog-policy.json')
    for name in ['firestore.default.rules', 'firestore.teams.indexes.json']:
        shutil.copyfile(APP / 'infra/firebase' / name, root / name)
    ports = {}
    for name in ['hub', 'logging', 'auth', 'firestore', 'hosting', 'functions', 'web', 'voice', 'bots']:
        candidate = port()
        while candidate in ports.values():
            candidate = port()
        ports[name] = candidate
    voice = f"wss://{LOCAL}:{ports['voice']}/voice"
    host = f"wss://{LOCAL}:{ports['bots']}/bots"
    (backend / '.env.local').write_text(f'LINGXI_TEAM_VOICE_URL={voice}\nLINGXI_TEAM_VOICE_HOST_URL={host}\n')
    config = json.loads(subprocess.check_output(
        ['node', 'apps/audio-bridge/hosting.mjs'], cwd=APP,
        env={'PATH': os.environ['PATH'], 'LINGXI_TEAM_VOICE_URL': voice}))
    site = config['hosting']
    site.pop('site', None)
    site['public'] = 'web'
    for rule in site['headers']:
        for header in rule['headers']:
            if header['key'] == 'Content-Security-Policy' and 'connect-src' in header['value']:
                # Restrict what voiceHosting generated. Never grant a missing
                # permission here or the test would mask a production CSP error.
                directives = header['value'].split(';')
                allowed = {"'self'", voice.removesuffix('/voice')}
                for i, directive in enumerate(directives):
                    if directive.strip().startswith('connect-src '):
                        sources = [s for s in directive.split()[1:] if s in allowed]
                        directives[i] = " connect-src " + (' '.join(sources) or "'none'")
                header['value'] = ';'.join(directives)
    site['rewrites'] = [r for r in site['rewrites'] if
                        r.get('function', {}).get('functionId') == 'teamsApi' or r.get('destination') == '/index.html']
    emulators = {name: {'host': LOCAL, 'port': ports[name]}
                 for name in ['hub', 'logging', 'auth', 'firestore', 'hosting', 'functions']}
    emulators['ui'] = {'enabled': False}
    cfg = {'emulators': emulators, 'hosting': site, 'functions': {'source': 'backend', 'runtime': 'nodejs22'},
           'firestore': {'rules': 'firestore.default.rules', 'indexes': 'firestore.teams.indexes.json'}}
    (root / 'firebase.json').write_text(json.dumps(cfg, indent=2))
    (root / 'ports.json').write_text(json.dumps(ports))
    return ports


# The CLI also routes its own Hosting rewrites through HTTP_PROXY.
# Permit exactly its local Functions port. Never tunnel to cloud services.
def function_proxy(port):
    class Tunnel(socketserver.StreamRequestHandler):
        def handle(self):
            self.connection.settimeout(5)
            request = self.rfile.readline(1024).split()
            if request[:2] != [b'CONNECT', f'127.0.0.1:{port}'.encode()]:
                self.wfile.write(b'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
                return
            for _ in range(64):
                if self.rfile.readline(4096) == b'\r\n':
                    break
            else:
                return
            try:
                with socket.create_connection((LOCAL, port), timeout=30) as target:
                    self.wfile.write(b'HTTP/1.1 200 Connection established\r\n\r\n')
                    self.connection.settimeout(30)
                    while True:
                        ready = select.select([self.connection, target], [], [], 60)[0]
                        if not ready:
                            return
                        for source in ready:
                            chunk = source.recv(65536)
                            if not chunk:
                                return
                            (target if source is self.connection else self.connection).sendall(chunk)
            except OSError:
                return
    proxy = socketserver.ThreadingTCPServer((LOCAL, 0), Tunnel)
    proxy.daemon_threads = True
    threading.Thread(target=proxy.serve_forever, daemon=True).start()
    return proxy


def main():
    root = Path(tempfile.mkdtemp(prefix='firebase-', dir=os.environ['ROOM_ARTIFACTS'])).resolve()
    print(root, flush=True)
    ports = stage(root)
    cache = root / 'cache'
    cache.mkdir()
    jar = Path(os.environ['ROOM_FIRESTORE_JAR']).resolve(strict=True)
    if jar.name != 'cloud-firestore-emulator-v1.22.0.jar' or not jar.is_file():
        raise ValueError('Expected the cached Firestore emulator 1.22.0')
    (cache / jar.name).symlink_to(jar)
    env = dict(PATH=os.environ['PATH'], HOME=str(root), TMPDIR=str(root),
               FIREBASE_EMULATORS_PATH=str(cache), FIREBASE_CLI_DISABLE_UPDATE_CHECK='true',
               GCE_METADATA_HOST='127.0.0.1:9', npm_config_offline='true', CI='1',
               HTTP_PROXY='http://127.0.0.1:9', HTTPS_PROXY='http://127.0.0.1:9',
               NO_PROXY='localhost,127.0.0.1')
    tunnel = function_proxy(ports['functions'])
    env['HTTP_PROXY'] = env['HTTPS_PROXY'] = f'http://127.0.0.1:{tunnel.server_address[1]}'
    log = root / 'startup.log'
    with log.open('w') as out:
        service = subprocess.Popen([os.environ['ROOM_FIREBASE'], 'emulators:start', '--project', PROJECT,
            '--only', 'auth,firestore,functions,hosting', '--non-interactive'],
            env=env, cwd=root, stdout=out, stderr=out, start_new_session=True)
    try:
        for _ in range(600):
            if service.poll() is not None:
                raise RuntimeError('Isolated Firebase process exited, see startup.log')
            if 'All emulators ready' in log.read_text():
                break
            time.sleep(.2)
        else:
            raise TimeoutError('Firebase startup timeout')
        print('Firebase stage ready', flush=True)
        run = {key: os.environ[key] for key in (
            'PATH', 'ROOM_ARTIFACTS', 'ROOM_ADB', 'ROOM_ELECTRON', 'ROOM_OPENSSL',
            'ROOM_SIM_UDID', 'ROOM_XCTESTRUN', 'ANDROID_USER_HOME', 'LINGXI_TEST_MIXER',
            'LINGXI_TEST_CHROME', 'LINGXI_TEST_PLAYWRIGHT',
        ) if key in os.environ}
        run.update(HOME=str(root), TMPDIR=str(root), ROOM_STAGE_DIR=str(root), GCLOUD_PROJECT=PROJECT,
                   GCE_METADATA_HOST='127.0.0.1:9', npm_config_offline='true',
                   FIRESTORE_EMULATOR_HOST=f"127.0.0.1:{ports['firestore']}",
                   FIREBASE_AUTH_EMULATOR_HOST=f"127.0.0.1:{ports['auth']}")
        if not sys.argv[1:]:
            raise ValueError('Expected a stage verification command')
        subprocess.run(['node', str(Path(__file__).with_name('check.mjs').resolve())],
                       cwd=APP, env=run, check=True, timeout=55)
        scenario = subprocess.Popen(sys.argv[1:], cwd=APP, env=run, start_new_session=True)
        try:
            sys.exit(scenario.wait(timeout=420))
        finally:
            # A failed browser or native launch may leave a child listening.
            try:
                os.killpg(scenario.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            scenario.wait(timeout=10)
    finally:
        if service.poll() is None:
            service.send_signal(signal.SIGINT)
            try:
                service.wait(20)
            except subprocess.TimeoutExpired:
                os.killpg(service.pid, signal.SIGTERM)
                service.wait(10)
        tunnel.shutdown()
        tunnel.server_close()
        for name in ['firebase-debug.log', 'firestore-debug.log', 'ui-debug.log']:
            (root / name).unlink(missing_ok=True)


if __name__ == '__main__':
    main()
