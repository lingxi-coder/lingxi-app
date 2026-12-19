import hashlib
import json
import unittest
from http.client import HTTPConnection

from android_skill_fixture import MARKER, MODEL, observe, skill_server

TOKEN = "SKILL_NONCE_" + "A" * 32


def request():
    return {
        "model": MODEL,
        "messages": [{"role": "system", "content": TOKEN}, {"role": "user", "content": MARKER}],
        "tools": [],
    }


class SkillFixtureTests(unittest.TestCase):
    def test_rejects_unlisted_and_user_nonces(self):
        body = request()
        body["messages"][0]["content"] += " SKILL_NONCE_" + "B" * 32
        row, call = observe(body)
        self.assertEqual(len(row["skillNonceSha256s"]), 2)
        self.assertIsNone(call)
        body = request()
        body["messages"][1]["content"] += " " + TOKEN
        row, call = observe(body)
        self.assertTrue(row["userMessageContainsSkillNonce"])
        self.assertIsNone(call)

    def test_plain_chat_rejects_structured_output_and_missing_instructions(self):
        body = request()
        body["tools"] = [{"type": "function", "function": {"name": "StructuredOutput"}}]
        self.assertIsNone(observe(body)[1])
        body = request()
        body["messages"].pop(0)
        self.assertIsNone(observe(body)[1])

    def test_loopback_stream_and_receipt(self):
        with skill_server(delay=0) as port:
            client = HTTPConnection("127.0.0.1", port, timeout=5)
            self.addCleanup(client.close)
            client.request("POST", "/v1/chat/completions", json.dumps(dict(request(), stream=True)))
            response = client.getresponse()
            self.assertEqual(response.status, 200)
            parts = response.read().decode().splitlines()
            delta = json.loads(parts[0].removeprefix("data: "))["choices"][0]["delta"]
            self.assertEqual(delta["content"], TOKEN)
            self.assertNotIn("tool_calls", delta)
            self.assertIn("data: [DONE]", parts)
            client.request("GET", "/__fixture/state")
            raw = client.getresponse().read()
            self.assertNotIn(TOKEN.encode(), raw)
            row, = json.loads(raw)["requests"]
            self.assertEqual(row["status"], 200)
            self.assertEqual(row["skillNonceSha256"], hashlib.sha256(TOKEN.encode()).hexdigest())
