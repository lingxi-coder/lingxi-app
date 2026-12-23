"""Loopback contracts for Android local app tool and chat tests."""

import base64
import hashlib
import json
import re
import secrets
import subprocess
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def tool(name, args):
    return {"id": "call_" + secrets.token_hex(8), "type": "function",
            "function": {"name": name, "arguments": json.dumps(args)}}


PHOTO_PROMPT = "Identify the visible food in English in food and one visible detail in detail."
# LocalAppAgentAcceptanceTest verifies the original public-apple.jpg before
# uploading it. The Runtime's app_agent_input::prepare calls
# image_budget::process_image before dispatch. The 2418×2192 original becomes
# a 2000×1813 quality-80 JPEG. jpeg-decoder 0.3.2 rounds differently in its
# scalar and SSSE3 paths, so pin both exact outputs of the locked pipeline.
APPROVED_PHOTO_SHA256S = frozenset({
    "bfbaf6828607d9b94fb54056877497ac32926aa75c09de4abd61bc05ba24e2a7",  # source
    "411e5bf2dbeaf9c0a9f2114f42dce02c12c4f2e430dc82642cd2ec38da3d6d77",  # scalar
    "8c149939165d2f10e99a9d1487a37a029c94ebda5c99a7b76b1466dbc25483c3",  # SSSE3
})


def photo_reply(content, body):
    """Only answer the reviewed test photo, received in the actual user turn."""
    # Stateless Local App runs force a host-owned result tool. In contrast,
    # the question and MCP runs use the session's flat StructuredOutput inputs.
    if body.get("tool_choice") != {"type": "function", "function": {"name": "StructuredOutput"}}:
        return None
    outputs = [t["function"] for t in body.get("tools", [])
               if t["type"] == "function" and t["function"]["name"] == "StructuredOutput"]
    if len(outputs) != 1:
        return None
    parameters = outputs[0].get("parameters", {})
    result = parameters.get("properties", {}).get("result", {})
    if parameters.get("required") != ["result"] or set(result.get("required", [])) != {"food", "detail"}:
        return None
    if not isinstance(content, list):
        return None
    images = [part for part in content if isinstance(part, dict) and part.get("type") == "image_url"]
    if len(images) != 1 or not any(isinstance(part, dict) and part.get("type") == "text"
                                   and PHOTO_PROMPT in part.get("text", "") for part in content):
        return None
    image = images[0].get("image_url")
    url = image.get("url") if isinstance(image, dict) else None
    prefix = "data:image/jpeg;base64,"
    if not isinstance(url, str) or not url.startswith(prefix):
        return None
    try:
        data = base64.b64decode(url[len(prefix):], validate=True)
    except ValueError:
        return None
    if hashlib.sha256(data).hexdigest() not in APPROVED_PHOTO_SHA256S:
        return None
    return tool("StructuredOutput", {"result": {"food": "apple", "detail": "round fruit"}})


def agent_reply(body):
    """Derive replies only from actual messages and tools in this request."""
    messages = body["messages"]
    user = [json.dumps(m["content"]) for m in messages if m["role"] == "user"]
    if not user:
        return None
    prompt = user[-1]
    if "Remember this marker for my next message:" in prompt:
        return "context-seed"
    if "What exact marker did I ask you to remember" in prompt:
        markers = set(re.findall(r"ANDROID_CHAT_CONTEXT_[a-f0-9]{12}\b", " ".join(user[:-1])))
        return markers.pop() if len(markers) == 1 else None

    names = {t["function"]["name"] for t in body.get("tools", []) if t["type"] == "function"}
    results = [m["content"] for m in messages if m["role"] == "tool"]
    if PHOTO_PROMPT in prompt:
        return photo_reply(next(m["content"] for m in reversed(messages) if m["role"] == "user"), body)
    if "Call the authorized acceptance_nonce tool" in prompt:
        if not results:
            allowed = [n for n in names if n.endswith("__acceptance_nonce")]
            return tool(allowed[0], {}) if len(allowed) == 1 else None
        nonces = set(re.findall(r"mcp_[a-f0-9]{32}\b", json.dumps(results)))
        if len(nonces) == 1 and "StructuredOutput" in names:
            return tool("StructuredOutput", {"nonce": nonces.pop()})
        return None

    for question in ("Choose acceptance fruit", "Cancel acceptance task"):
        if question not in prompt:
            continue
        if not results and "AskUserQuestion" in names:
            options = [{"label": fruit, "description": "Select " + fruit} for fruit in ("APPLE", "PEAR")]
            return tool("AskUserQuestion", {"questions": [
                {"question": question, "header": "Fruit", "options": options, "multiSelect": False}
            ]})
        if len(results) == 1 and "StructuredOutput" in names:
            try:
                answer = json.loads(results[0])["answers"][question]
            except (ValueError, KeyError, TypeError):
                return None
            if answer in ("APPLE", "PEAR"):
                return tool("StructuredOutput", {"answer": answer})
    return None


class McpHandler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        self.send_error(405)

    def do_POST(self):
        if self.path != "/mcp":
            return self.send_error(404)
        try:
            size = int(self.headers.get("Content-Length", 0))
            if not 0 < size <= 65536:
                return self.send_error(413)
            request = json.loads(self.rfile.read(size))
            method = request["method"]
            params = request.get("params", {})
            if method == "notifications/initialized":
                self.send_response(202)
                self.end_headers()
                return
            if method == "initialize":
                result = {"protocolVersion": params["protocolVersion"], "capabilities": {"tools": {}},
                          "serverInfo": {"name": "android-test", "version": "1"}}
            elif method == "tools/list":
                result = {"tools": [{"name": name, "description": "Return the test nonce",
                                     "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False}}
                                    for name in ("acceptance_nonce", "forbidden_nonce")]}
            elif method == "tools/call" and params.get("name") == "acceptance_nonce" and not params.get("arguments"):
                result = {"content": [{"type": "text", "text": self.server.nonce}]}
            elif method == "ping":
                result = {}
            else:
                return self.send_error(400)
            data = json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}).encode()
        except (KeyError, ValueError, TypeError, AttributeError):
            return self.send_error(400)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


@contextmanager
def android_mcp():
    with ThreadingHTTPServer(("127.0.0.1", 0), McpHandler) as server:
        server.nonce = "mcp_" + secrets.token_hex(16)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        adb = ["adb", "-e", "reverse"]
        socket = "tcp:18867"
        thread.start()
        try:
            subprocess.run([*adb, "--no-rebind", socket, f"tcp:{server.server_port}"], check=True, timeout=30)
            try:
                yield {"fixtureNonce": server.nonce, "mcpDiscovery": "inline"}
            finally:
                subprocess.run([*adb, "--remove", socket], check=True, timeout=30)
        finally:
            server.shutdown()
            thread.join()
