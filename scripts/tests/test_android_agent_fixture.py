import base64
import json
from pathlib import Path
import threading
import unittest
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer

from android_agent_fixture import agent_reply, McpHandler, PHOTO_PROMPT
from android_skill_fixture import MODEL, skill_server


def payload(text, tools=(), result=None):
    messages = [{"role": "user", "content": text}]
    if result is not None:
        messages.append({"role": "tool", "content": result})
    return {"messages": messages, "tools": [{"type": "function", "function": {"name": t}} for t in tools]}


class AgentTests(unittest.TestCase):
    def test_photo_requires_the_approved_jpeg_in_the_current_user_turn(self):
        image = Path(__file__).resolve().parents[2] / "fixtures/local-apps/v2/agent/public-apple.jpg"
        original = image.read_bytes()
        url = "data:image/jpeg;base64," + base64.b64encode(original).decode()
        # An otherwise identical JPEG with a changed metadata byte is not approved.
        changed = original.replace(b"NIKON", b"nIKON", 1)
        self.assertNotEqual(original, changed)
        changed_url = "data:image/jpeg;base64," + base64.b64encode(changed).decode()
        text = {"type": "text", "text": PHOTO_PROMPT + " Use the result tool; no business tools."}
        label = {"type": "text", "text": "Attachment: acceptance-photo.jpg (image/jpeg)"}
        jpeg = {"type": "image_url", "image_url": {"url": url}}
        schema = {"type": "object", "$id": "urn:lingxi:local-app-agent-result",
                  "properties": {"food": {"type": "string"}, "detail": {"type": "string"}},
                  "required": ["food", "detail"], "additionalProperties": False}

        def request(*images):
            body = payload([text, label, *images], ["StructuredOutput"])
            body["tool_choice"] = {"type": "function", "function": {"name": "StructuredOutput"}}
            body["tools"][0]["function"]["parameters"] = {
                "type": "object", "properties": {"result": schema},
                "required": ["result"], "additionalProperties": False,
            }
            return body

        self.assertIsNone(agent_reply(dict(request(jpeg), tools=[])))
        self.assertIsNone(agent_reply(dict(request(jpeg), tool_choice="auto")))
        flat = request(jpeg)
        flat["tools"][0]["function"]["parameters"] = schema
        self.assertIsNone(agent_reply(flat))
        for value in (changed_url, "https://example.invalid/photo.jpg", url.replace("jpeg", "png"),
                      "data:image/jpeg;base64,!", "data:image/jpeg;base64,AA=="):
            wrong = {"type": "image_url", "image_url": {"url": value}}
            self.assertIsNone(agent_reply(request(wrong)))
        self.assertIsNone(agent_reply(request(jpeg, jpeg)))
        body = request(jpeg)
        body["messages"].append({"role": "user", "content": [text]})
        self.assertIsNone(agent_reply(body))
        body["messages"].pop()
        with skill_server(delay=0) as port:
            conn = HTTPConnection("127.0.0.1", port, timeout=5)
            self.addCleanup(conn.close)
            for stream in (False, True):
                conn.request("POST", "/v1/chat/completions", json.dumps(dict(body, model=MODEL, stream=stream)))
                response = conn.getresponse()
                self.assertEqual(response.status, 200)
                raw = response.read().decode()
                chunks = ([json.loads(line[6:]) for line in raw.splitlines()
                           if line.startswith("data: {")] if stream else [json.loads(raw)])
                message = chunks[0]["choices"][0]["delta" if stream else "message"]
                call, = message["tool_calls"]
                self.assertEqual(call["function"]["name"], "StructuredOutput")
                arguments = json.loads(call["function"]["arguments"])
                self.assertEqual(arguments, {"result": {"food": "apple", "detail": "round fruit"}})
                self.assertGreater(chunks[-1]["usage"]["completion_tokens"], 0)

    def test_chat_history_is_the_only_source_of_the_answer(self):
        marker = "ANDROID_CHAT_CONTEXT_abc123456789"
        data = payload(f"Remember this marker for my next message: {marker}")
        self.assertEqual(agent_reply(data), "context-seed")
        second = payload("What exact marker did I ask you to remember?")
        self.assertIsNone(agent_reply(second))
        second["messages"][:0] = data["messages"]
        self.assertEqual(agent_reply(second), marker)

    def test_question_requires_a_tool_result(self):
        names = ["AskUserQuestion", "StructuredOutput"]
        question = "Choose acceptance fruit"
        self.assertEqual(agent_reply(payload(question, names))["function"]["name"], names[0])
        self.assertIsNone(agent_reply(payload(question, names, "APPLE PEAR")))
        result = {"questions": [{"options": ["APPLE", "PEAR"]}], "answers": {question: "PEAR"}}
        reply = agent_reply(payload(question, names, json.dumps(result)))
        self.assertEqual(json.loads(reply["function"]["arguments"]), {"answer": "PEAR"})

    def test_mcp_roundtrip_and_rejection(self):
        with ThreadingHTTPServer(("127.0.0.1", 0), McpHandler) as server:
            server.nonce = "mcp_" + "9" * 32
            worker = threading.Thread(target=server.serve_forever, daemon=True)
            worker.start()
            try:
                def post(method, params):
                    conn = HTTPConnection("127.0.0.1", server.server_port, timeout=4)
                    try:
                        conn.request("POST", "/mcp", json.dumps({"id": 1, "method": method, "params": params}))
                        response = conn.getresponse()
                        return response.status, response.read()
                    finally:
                        conn.close()
                self.assertEqual(post("initialize", {"protocolVersion": "2025-03-26"})[0], 200)
                names = [t["name"] for t in json.loads(post("tools/list", {})[1])["result"]["tools"]]
                self.assertEqual(post("tools/call", {"name": names[1]})[0], 400)
                prompt = "Call the authorized acceptance_nonce tool"
                tools = ["mcp__test__" + names[0], "StructuredOutput"]
                self.assertEqual(agent_reply(payload(prompt, tools))["function"]["name"], tools[0])
                result = json.loads(post("tools/call", {"name": names[0]})[1])["result"]
                reply = agent_reply(payload(prompt, tools, result))
                self.assertEqual(json.loads(reply["function"]["arguments"]), {"nonce": server.nonce})
            finally:
                server.shutdown()
                worker.join()
