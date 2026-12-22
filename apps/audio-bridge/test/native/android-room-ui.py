"""Only drive the named, disposable local AVD through a dedicated adb server."""
import os, subprocess, sys, time, re
from pathlib import Path
from xml.etree import ElementTree as ET
home = Path(os.environ['ANDROID_USER_HOME'])
os.environ.update(HOME=str(home.parent), ANDROID_EMULATOR_HOME=str(home), ANDROID_SDK_HOME=str(home.parent),ANDROID_AVD_HOME=str(home/'avd'))
adb=[os.environ['ROOM_ADB'],'-P','25107','-s','emulator-5590']
def run(*args):
    return subprocess.check_output(adb+list(args),timeout=12)
if run('emu','avd','name').splitlines()[0]!=b'LingXiVoice10':
    raise RuntimeError("Not the room test emulator")
# Route the isolated host WSS stream through the guest's own network
# namespace. adb never sees plaintext. The host port is assigned atomically.
if sys.argv[1] in ('relay-open', 'relay-close'):
    number = int(sys.argv[2])
    if not 1024 <= number <= 65535:
        raise ValueError('Invalid dedicated port')
    endpoint = 'tcp:' + str(number)
    guest = 'tcp:28747'
    if sys.argv[1] == 'relay-open':
        run('reverse', '--no-rebind', guest, endpoint)
        try:
            local = int(run('forward', '--no-rebind', 'tcp:0', guest))
            print(local)
        except Exception:
            run('reverse', '--remove', guest)
            raise
    else:
        mapping = ('emulator-5590 ' + endpoint + ' ' + guest).encode()
        if mapping not in run('forward', '--list').splitlines():
            raise RuntimeError('Relay port is no longer owned by this fixture')
        run('forward', '--remove', endpoint)
        run('reverse', '--remove', guest)
    sys.exit()
pkg='com.lingxi.code.roomsim'
if sys.argv[1]=='start':
    run('reverse','tcp:28746','tcp:28746')
    run('shell','am','start','-S','-W','-n',pkg+'/com.lingxi.code.teams.RoomFixtureActivity')
    sys.exit()
if sys.argv[1] == 'capture-room':
    # Capture only the dedicated app, after verifying the foreground room.
    run('shell', 'uiautomator', 'dump', '/data/local/tmp/room-ui.xml')
    tree = ET.fromstring(run('exec-out', 'cat', '/data/local/tmp/room-ui.xml'))
    labels = [n.get('text') or '' for n in tree.iter('node') if n.get('package') == pkg]
    if 'Hang up' not in labels or 'Revoke listening' not in labels:
        raise RuntimeError("Missing approved room in the fixture")
    png = run('exec-out', 'screencap', '-p')
    if not png.startswith(b'\x89PNG'):
        raise RuntimeError('Invalid simulator image')
    with (Path(os.environ['TMPDIR']) / 'android.png').open('xb') as out:
        out.write(png)
    sys.exit()
if sys.argv[1]=='evidence':
    pid = run('shell','pidof',pkg).strip().decode()
    if not pid.isdigit(): raise RuntimeError('Fixture is not running')
    print(run('logcat','-d','--pid='+pid,'-s','RoomSimulator:I').decode()[-800:])
    sys.exit()
for action in sys.argv[1:]:
    deadline=time.monotonic()+32
    while True:
        run('shell','uiautomator','dump','/data/local/tmp/room-ui.xml')
        root=ET.fromstring(run('exec-out','cat','/data/local/tmp/room-ui.xml'))
        visible=[n for n in root.iter('node') if n.get('package')==pkg]
        label=lambda n:n.get('text') or n.get('content-desc') or ''
        hits=[n for n in visible if label(n)==action]
        if hits:
            x,y,r,b=map(int,re.findall(r'\d+',hits[0].get('bounds')))
            if action!='Call ended':
                run('shell','input','tap',str((x+r)//2),str((y+b)//2))
            print('Android',action,flush=True)
            break
        if time.monotonic()>=deadline:raise RuntimeError((action,[label(n) for n in visible if label(n)]))
        time.sleep(.2)
