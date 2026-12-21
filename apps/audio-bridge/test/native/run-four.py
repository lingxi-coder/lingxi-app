"""Coordinate the four disposable test clients. Never install or reset a device."""
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time


APP = Path(__file__).resolve().parents[4]


def simctl(*args):
    return subprocess.check_output(["xcrun", "simctl", *args], text=True, timeout=15).strip()


def stop(child):
    if child is not None and child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=10)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()


def main():
    uid = os.environ["ROOM_SIM_UDID"]
    sims = json.loads(simctl("list", "devices", "booted", "-j"))["devices"]
    if not any(device["udid"] == uid and device["name"] == "LingXiRoom10"
               and device["state"] == "Booted" for group in sims.values() for device in group):
        raise SystemExit("Expected the disposable LingXiRoom10 simulator")
    case = Path(os.environ["ROOM_XCTESTRUN"]).resolve(strict=True)
    if not case.match("RoomSimulator_iphonesimulator*.xctestrun"):
        raise SystemExit("Expected the isolated RoomSimulator build")
    if not re.fullmatch(r"127\.0\.0\.1:\d+", os.environ["FIRESTORE_EMULATOR_HOST"]):
        raise SystemExit("Local Firestore emulator required")
    results = Path(tempfile.mkdtemp(prefix="room-", dir=os.environ.get("ROOM_ARTIFACTS"))).resolve()
    print(results, flush=True)
    env = {key: os.environ[key] for key in (
        "PATH", "FIRESTORE_EMULATOR_HOST", "ROOM_ADB", "ANDROID_USER_HOME",
        "LINGXI_TEST_CHROME", "LINGXI_TEST_PLAYWRIGHT", "LINGXI_TEST_MIXER",
    )}
    if "ROOM_ELECTRON" in os.environ:
        env.update(ROOM_ELECTRON=os.environ["ROOM_ELECTRON"], ROOM_OPENSSL=os.environ["ROOM_OPENSSL"])
    env.update(HOME=str(results), TMPDIR=str(results), GCE_METADATA_HOST="127.0.0.1:9",
               GCLOUD_PROJECT="demo-lingxi-teams-t0", ADB_MDNS_AUTO_CONNECT="0",
               ANDROID_ADB_SERVER_PORT="25107", ADB_SERVER_SOCKET="tcp:127.0.0.1:25107")
    log = results / "four.log"
    start = time.time()
    room = test = None
    try:
        with log.open("w") as output, (results / "xc.log").open("w") as xc:
            room = subprocess.Popen([
                "node", "--import", "./packages/bridge-client/node_modules/tsx/dist/loader.mjs",
                "apps/audio-bridge/test/browser/four.mjs", "--native",
            ], cwd=APP, env=env, stdout=output, stderr=subprocess.STDOUT)
            deadline = time.monotonic() + 60
            while "START_IOS" not in log.read_text():
                if room.poll() is not None or time.monotonic() > deadline:
                    raise RuntimeError("Room startup failed")
                time.sleep(0.15)
            test = subprocess.Popen([
                "xcodebuild", "test-without-building", "-xctestrun", str(case),
                "-destination", "id=" + uid, "-parallel-testing-enabled", "NO",
                "-only-testing:LingxiCodeUITests/RoomSimulatorUITests/testTeamRoom",
                "-resultBundlePath", str(results / "room.xcresult"),
            ], cwd=APP, stdout=xc, stderr=subprocess.STDOUT)
            if room.wait(timeout=260) or "FOUR_OK" not in log.read_text() or test.wait(timeout=45):
                raise RuntimeError("Room interaction failed")
        data = Path(simctl("get_app_container", uid, "com.lingxi.code", "data"))
        heard = data / "tmp/room-mix"
        if heard.stat().st_mtime < start or heard.read_text() != "heard":
            raise RuntimeError("No new iOS mixed audio in this run")
        print("Four participants, fresh non-silent mix on both simulators, all seats released.")
    finally:
        stop(test)
        stop(room)


if __name__ == "__main__":
    main()
