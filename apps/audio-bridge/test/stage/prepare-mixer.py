"""Provision the PCM worker in a disposable ARM64 AVD. No install or root."""
import hashlib
import os
from pathlib import Path
import re
import shlex
import struct
import subprocess
import tempfile


def frame(value):
    return struct.pack('<h', value) * 960


def main():
    source = Path(os.environ['ROOM_GUEST_BINARY']).resolve(strict=True)
    if source.name != 'lingxi-room-pcm':
        raise ValueError('Expected the project PCM binary for aarch64-linux-android')
    home = Path(os.environ['ROOM_GUEST_HOME']).resolve(strict=True)
    if not (home / '.android/avd/LingXiMixer19.ini').is_file():
        raise ValueError('Missing dedicated guest home')
    env = dict(HOME=str(home), ANDROID_USER_HOME=str(home / '.android'),
               ADB_SERVER_SOCKET='tcp:127.0.0.1:25109', ADB_MDNS_AUTO_CONNECT='0')
    adb = [str(Path(os.environ['ROOM_ADB']).resolve(strict=True)), '-P', '25109', '-s', 'emulator-5588']

    def run(*args):
        return subprocess.check_output([*adb, *args], env=env, timeout=12, text=True).strip()

    if (run('emu', 'avd', 'name').splitlines()[0] != 'LingXiMixer19' or
            run('shell', 'getprop', 'ro.kernel.qemu') != '1' or
            run('shell', 'getprop', 'sys.boot_completed') != '1' or
            run('shell', 'uname', '-m') != 'aarch64'):
        raise ValueError('Expected the booted test ARM64 emulator')
    folder = run('shell', 'mktemp', '-d', '/data/local/tmp/voice.XXXXXXXX')
    if not re.fullmatch(r'/data/local/tmp/voice\.[A-Za-z0-9]{8}', folder):
        raise ValueError('Unexpected temporary directory')
    target = folder + '/pcm'
    run('push', str(source), target)
    run('shell', 'chmod', '0700', target)
    digest = hashlib.sha256(source.read_bytes()).hexdigest()
    if run('shell', 'sha256sum', target).split()[0] != digest:
        raise ValueError('Wrong mixer in guest')
    # The service starts this process with an empty environment. Recheck the
    # VM and the deployed artifact each time a room opens, before sending PCM.
    root = Path(tempfile.mkdtemp(prefix='mixer-', dir=os.environ['ROOM_ARTIFACTS'])).resolve()
    wrapper = root / 'run'
    exports = ' '.join(key + '=' + shlex.quote(value) for key, value in env.items())
    wrapper.write_text(f"""#!/bin/sh
set -eu
export {exports}
device() {{ {shlex.join(adb)} "$@" </dev/null; }}
test "$(device emu avd name | /usr/bin/head -1 | /usr/bin/tr -d '\\r')" = LingXiMixer19
test "$(device shell getprop ro.kernel.qemu | /usr/bin/tr -d '\\r')" = 1
test "$(device shell sha256sum {target} | /usr/bin/cut -d' ' -f1)" = {digest}
exec {shlex.join(adb)} shell -T {target}
""")
    wrapper.chmod(0o700)
    packet = bytes([2]) + frame(300) + frame(-100) + frame(10)
    result = subprocess.run([wrapper], env={}, input=packet, stdout=subprocess.PIPE, check=True, timeout=10)
    if result.stdout != frame(-90) + frame(310):
        raise RuntimeError(f'Mix-minus probe failed ({len(result.stdout)} bytes)')
    print(wrapper)


if __name__ == '__main__':
    main()
