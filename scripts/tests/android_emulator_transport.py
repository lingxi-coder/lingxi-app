"""Detect an interrupted disposable AVD without retrying assertion failures."""

from contextlib import contextmanager
import os
import re
import subprocess
import sys


class InterruptedEmulator(RuntimeError):
    def __init__(self, case):
        super().__init__(f"Android emulator disconnected during {case}")
        self.case = case
        self.lost_forward = False
        self.cleanup_failed = False

    def request_replay(self):
        # Only the first run can request a fresh AVD. The failed step still
        # exits nonzero, and the workflow requires a successful second run.
        if (self.lost_forward and not self.cleanup_failed and os.getenv("GITHUB_ACTIONS") == "true"
                and not os.getenv("ANDROID_REQUIRED_REPLAY") and os.getenv("GITHUB_ENV")):
            with open(os.environ["GITHUB_ENV"], "a", encoding="utf-8") as env:
                print(f"ANDROID_REQUIRED_REPLAY={self.case}", file=env)


@contextmanager
def emulator_reverse(socket, target):
    """Release only our mapping. Preserve the suite failure during teardown."""
    adb = ["adb", "-e", "reverse"]
    subprocess.run([*adb, "--no-rebind", socket, target], check=True, timeout=30)
    try:
        yield
    finally:
        original = sys.exc_info()[1]
        try:
            subprocess.run([*adb, "--remove", socket], check=True, timeout=30,
                           stderr=subprocess.PIPE, text=True)
        except (subprocess.SubprocessError, OSError) as exc:
            if original is None:
                raise
            if isinstance(original, InterruptedEmulator):
                if (isinstance(exc, subprocess.CalledProcessError)
                        and (exc.stderr or "").strip() == f"adb: error: listener '{socket}' not found"):
                    original.lost_forward = True
                else:
                    original.cleanup_failed = True
            print("Android fixture reverse cleanup failed after a suite error", file=sys.stderr)


def run_paired_gradle(command, cwd):
    """Observe only this Gradle process, excluding ADB startup chatter."""
    offline = False
    with subprocess.Popen(command, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                          text=True, errors="replace") as process:
        for line in process.stdout:
            print(line, end="", flush=True)
            if re.fullmatch(r"Error Output: adb: device (?:offline|'emulator-[0-9]+' not found)", line.strip()):
                offline = True
    result = subprocess.CompletedProcess(command, process.returncode)
    result.device_offline = offline
    return result


def interrupted_case(cases, assumption, namespace):
    failures = [(case, detail) for case in cases for detail in case
                if detail.tag == "error" or (detail.tag == "failure" and not assumption(detail))]
    if len(failures) != 1:
        return None
    case, detail = failures[0]
    # UTP may leave an empty failure for the unfinished test. Never retry
    # exceptions, assertion messages, stack traces or unidentified cases.
    if case.find("skipped") is not None or detail.tag != "failure" or detail.get("type", "") not in ("", "failure"):
        return None
    if any(value.strip() for value in (detail.text or "", detail.get("message", ""))) or len(detail):
        return None
    name = f"{case.get('classname', '')}#{case.get('name', '')}"
    if re.fullmatch(re.escape(namespace) + r"[A-Za-z0-9_.$]{1,160}#[A-Za-z_][A-Za-z0-9_]{0,127}", name):
        return name
    return None
