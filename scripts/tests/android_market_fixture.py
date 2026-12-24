"""Run the pinned native Market fixture on loopback for the Android regression suite."""

from contextlib import contextmanager
from pathlib import Path
import base64
import json
import os
import ssl
import subprocess
import tempfile
import time
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
REVISION = "7457a7dd587ea8dec49e0c8b026b5748060ac4c0"
PORT = 8797
ORIGIN = f"https://127.0.0.1:{PORT}"


@contextmanager
def market_server(checkout):
    with tempfile.TemporaryDirectory(prefix="android-market-") as directory:
        base = Path(directory)
        market = base / "local-app-market"
        market.mkdir()
        # Export tracked sources only. Never copy local credentials or edit the checkout.
        archive = base / "source.tar"
        subprocess.run(["git", "-C", checkout, "archive", "-o", archive, REVISION], check=True)
        subprocess.run(["tar", "-xf", archive, "-C", market], check=True)
        app = base / "lingxi-app"
        app.mkdir()
        (app / "fixtures").symlink_to(ROOT / "fixtures", target_is_directory=True)
        env = {"PATH": os.environ["PATH"], "HOME": directory, "LOCAL_APP_NATIVE_FIXTURE": "1"}
        subprocess.run(["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"],
                       cwd=market, env=dict(env, npm_config_cache=str(Path.home() / ".npm")), timeout=420, check=True)
        key, cert = base / "key.pem", base / "cert.pem"
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                        "-days", "1", "-subj", "/CN=127.0.0.1", "-addext",
                        "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert],
                       check=True, stderr=subprocess.PIPE)
        env.update(LOCAL_APP_FIXTURE_KEY=str(key), LOCAL_APP_FIXTURE_CERT=str(cert),
                   LOCAL_APP_FIXTURE_PORT=str(PORT))
        server = subprocess.Popen(["node", "--import", "tsx", "test/native/device-server.ts"],
                                  cwd=market, env=env)
        try:
            tls = ssl.create_default_context(cafile=str(cert))
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}),
                                                  urllib.request.HTTPSHandler(context=tls))
            deadline = time.monotonic() + 45
            while server.poll() is None and time.monotonic() < deadline:
                try:
                    with opener.open(ORIGIN + "/__test/state", timeout=2) as response:
                        if json.load(response).get("appId"):
                            break
                except urllib.error.URLError:
                    pass
                time.sleep(0.25)
            else:
                raise RuntimeError("Market did not become ready on the pinned TLS endpoint")
            yield cert, opener
        finally:
            server.terminate()
            try:
                server.wait(timeout=5)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()


@contextmanager
def android_market(checkout):
    socket = f"tcp:{PORT}"
    with market_server(checkout) as (cert, _):
        der = ssl.PEM_cert_to_DER_cert(cert.read_text())
        encoded = base64.urlsafe_b64encode(der).decode("ascii").rstrip("=")
        subprocess.run(["adb", "-e", "reverse", "--no-rebind", socket, socket], check=True)
        try:
            yield {"localAppMarketRoot": ORIGIN, "localAppMarketCa": encoded}
        finally:
            subprocess.run(["adb", "-e", "reverse", "--remove", socket], check=True)
