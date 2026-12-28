"""Prepare the stock browser only on the disposable Actions regression AVD."""

from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
import subprocess
import sys
import threading

from android_emulator_transport import InterruptedEmulator

CHROME = "com.android.chrome"
FLAGS = "/data/local/tmp/chrome-command-line"


@contextmanager
def browser_fixture():
    if os.environ.get("GITHUB_ACTIONS") != "true":
        yield
        return

    def shell(*args):
        return subprocess.check_output(["adb", "-e", "shell", *args], text=True, timeout=30).strip()

    if shell("getprop", "ro.kernel.qemu") != "1":
        raise RuntimeError("Browser fixture requires an emulator")
    if not shell("pm", "path", CHROME).startswith("package:"):
        raise RuntimeError("The API 35 fixture requires Chrome")
    # This AVD is freshly created. Never replace an existing device configuration.
    if shell(f"if [ -e {FLAGS} ]; then echo present; fi") or shell("settings", "get", "global", "debug_app") not in ("", "null"):
        raise RuntimeError("Unexpected existing browser or debug configuration")
    shell("am", "force-stop", CHROME)
    try:
        shell(f"echo 'chrome --disable-fre --no-first-run --no-default-browser-check --force-renderer-accessibility' > {FLAGS}")
        shell("am", "set-debug-app", "--persistent", CHROME)
        # Chrome can report a ready DOM behind its notification onboarding.
        # On this fresh API 35 AVD avoid the overlay and keep camera access
        # denied so Chrome opens DocumentsUI for the real file selection.
        shell("pm", "grant", CHROME, "android.permission.POST_NOTIFICATIONS")
        shell("pm", "revoke", CHROME, "android.permission.CAMERA")
        shell("pm", "set-permission-flags", CHROME, "android.permission.CAMERA", "user-set", "user-fixed")
        probe_browser(shell)
        yield
    finally:
        original = sys.exc_info()[1]
        try:
            shell("am", "force-stop", CHROME)
            shell("am", "clear-debug-app")
            shell("pm", "clear-permission-flags", CHROME, "android.permission.CAMERA", "user-set", "user-fixed")
            shell("pm", "revoke", CHROME, "android.permission.POST_NOTIFICATIONS")
            shell("rm", "-f", FLAGS)
        except (subprocess.SubprocessError, OSError):
            if original is None:
                raise
            if isinstance(original, InterruptedEmulator):
                original.cleanup_failed = True
            print("Android browser cleanup failed after a suite error", file=sys.stderr)


def probe_browser(shell):
    # Verify real page execution before starting the long instrumentation run.
    ready = threading.Event()

    class Page(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/ready":
                ready.set()
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.end_headers()
            if self.path == "/":
                self.wfile.write(b"<script>fetch('/ready')</script>")

        def log_message(self, *_args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Page) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        socket = f"tcp:{server.server_port}"
        reverse = ["adb", "-e", "reverse"]
        try:
            subprocess.run([*reverse, "--no-rebind", socket, socket], timeout=30, check=True)
            try:
                shell("am", "start", "-W", "-a", "android.intent.action.VIEW",
                      "-d", f"http://127.0.0.1:{server.server_port}/", "-p", CHROME)
                if not ready.wait(45):
                    raise RuntimeError("Chrome did not execute the loopback page on the fresh AVD")
                shell("input", "keyevent", "KEYCODE_HOME")
            finally:
                subprocess.run([*reverse, "--remove", socket], timeout=30, check=True)
        finally:
            server.shutdown()
            thread.join()
