"""A reachable, untrusted HTTPS endpoint for the paired AVD Git regression."""

from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import ssl
import subprocess
import tempfile
import threading

from android_emulator_transport import emulator_reverse


class GitEndpoint(BaseHTTPRequestHandler):
    timeout = 5

    def handle(self):
        try:
            super().handle()
        except ssl.SSLError:
            # A client rejecting the self-signed certificate can send a TLS alert.
            pass

    def do_GET(self):
        # If TLS verification regresses, an HTTP error must not look like a
        # certificate rejection to GitToolTest.
        self.send_response(404)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, *_):
        pass


@contextmanager
def bad_cert_server():
    with tempfile.TemporaryDirectory() as directory:
        cert = Path(directory) / "server.pem"
        key = Path(directory) / "server.key"
        subprocess.run([
            "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
            "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
            "-addext", "basicConstraints=critical,CA:FALSE", "-keyout", key, "-out", cert,
        ], check=True, capture_output=True, timeout=30)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cert, key)
        with ThreadingHTTPServer(("127.0.0.1", 0), GitEndpoint) as server:
            # Leave the handshake to a bounded worker so a stalled connection
            # cannot prevent shutdown of the listening thread.
            server.socket = context.wrap_socket(
                server.socket, server_side=True, do_handshake_on_connect=False)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                yield server.server_port, cert
            finally:
                server.shutdown()
                thread.join()


@contextmanager
def android_bad_cert():
    with bad_cert_server() as (port, _):
        socket = f"tcp:{port}"
        with emulator_reverse(socket, socket):
            yield {"gitBadCertUrl": f"https://127.0.0.1:{port}/any.git"}
