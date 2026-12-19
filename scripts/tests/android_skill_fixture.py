"""Loopback-only provider for the Android Skill background/wake contract."""

import hashlib
import json
import re
import subprocess
import threading
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


from android_agent_fixture import agent_reply

MARKER = "SKILL_BACKGROUND_WAKE_PROBE"
NONCE = re.compile(r"SKILL_NONCE_[0-9A-F]{32}\b")
MODEL = "lingxi-local-app-fixture"


def observe(body):
    messages = body["messages"]
    text = json.dumps(messages)
    tokens = sorted(set(NONCE.findall(text)))
    hashes = [hashlib.sha256(token.encode()).hexdigest() for token in tokens]
    user = any(m["role"] == "user" and NONCE.search(json.dumps(m.get("content"))) for m in messages)
    tools = [t["function"] for t in body.get("tools", []) if t.get("type") == "function"]
    outputs = [t for t in tools if t["name"] == "StructuredOutput"]
    row = {
        "marker": MARKER if MARKER in text else None,
        "skillNoncePresent": bool(tokens),
        "skillNonceSha256s": hashes,
        "skillNonceSha256": hashes[0] if len(tokens) == 1 else None,
        "userMessageContainsSkillNonce": user,
        "structuredOutputToolPresent": bool(outputs),
        "status": None,
    }
    if not row["marker"] or user or len(tokens) != 1 or len(outputs) != 1:
        return row, None
    props = outputs[0]["parameters"]["properties"]
    args = {"answer": tokens[0]}
    if set(props) != {"answer"}:
        return row, None
    return row, {"id": "call_skill", "type": "function",
                 "function": {"name": "StructuredOutput", "arguments": json.dumps(args)}}


class SkillHandler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def respond(self, status, payload, mime="application/json"):
        data = (payload if isinstance(payload, str) else json.dumps(payload)).encode()
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path != "/__fixture/state":
            return self.respond(404, {})
        with self.server.lock:
            rows = [dict(row, elapsedMs=int(1000 * (time.monotonic() - start)))
                    for start, row in self.server.rows]
        self.respond(200, {"requests": rows})

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            return self.respond(404, {})
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 2_000_000:
                return self.respond(413, {})
            body = json.loads(self.rfile.read(size))
            row, call = observe(body)
            if not row["marker"]:
                call = agent_reply(body)
        except (ValueError, KeyError, TypeError, AttributeError):
            return self.respond(400, {})
        with self.server.lock:
            self.server.rows.append((time.monotonic(), row))
        if not call or body.get("model") != MODEL:
            with self.server.lock:
                row["status"] = 422
            return self.respond(422, {})
        # The app observes a still-pending request at 22s before moving foreground.
        if row["marker"] and self.server.stop.wait(self.server.delay):
            return
        common = {"id": "chatcmpl-skill", "model": MODEL, "created": int(time.time())}
        is_text = isinstance(call, str)
        message = {"role": "assistant"}
        if is_text:
            message["content"] = call
        else:
            message["tool_calls"] = [dict(call, index=0) if body.get("stream") else call]
        reason = "stop" if is_text else "tool_calls"
        if body.get("stream"):
            def chunk(delta, finish=None):
                choice = {"index": 0, "delta": delta, "finish_reason": finish}
                return "data: " + json.dumps(dict(common, object="chat.completion.chunk", choices=[choice])) + "\n\n"
            data = chunk(message)
            self.respond(200, data + chunk({}, reason) + "data: [DONE]\n\n", "text/event-stream")
        else:
            choice = {"index": 0, "message": message, "finish_reason": reason}
            self.respond(200, dict(common, object="chat.completion", choices=[choice]))
        with self.server.lock:
            row["status"] = 200


@contextmanager
def skill_server(delay=35):
    with ThreadingHTTPServer(("127.0.0.1", 0), SkillHandler) as server:
        server.rows = []
        server.lock = threading.Lock()
        server.stop = threading.Event()
        server.delay = delay
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server.server_port
        finally:
            server.stop.set()
            server.shutdown()
            thread.join()


@contextmanager
def android_skill():
    with skill_server() as port:
        socket = f"tcp:{port}"
        adb = ["adb", "-e", "reverse"]
        subprocess.run([*adb, "--no-rebind", socket, socket], check=True, timeout=30)
        try:
            yield {"fixtureProviderUrl": f"http://127.0.0.1:{port}/v1",
                   "fixtureProviderKey": "local-loopback-only", "fixtureProviderModel": MODEL}
        finally:
            subprocess.run([*adb, "--remove", socket], check=True, timeout=30)
