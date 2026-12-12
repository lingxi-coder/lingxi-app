#!/usr/bin/env python3
"""Deterministic loopback Messages provider for the native Goal lifecycle tests."""

import argparse
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import gzip
import json
import re
import threading


class GoalOracle(BaseHTTPRequestHandler):
    counts = Counter()
    lock = threading.Lock()
    clear_started = threading.Event()
    clear_finished = threading.Event()

    def do_GET(self):
        endpoint = self.path.partition("?")[0]
        if endpoint == "/fixture/ready":
            return self.reply({})
        if endpoint == "/fixture/clear-started":
            if self.clear_started.wait(timeout=30):
                return self.reply({})
            return self.send_error(504, "Goal kickoff did not reach the provider")
        if endpoint == "/v1/models":
            return self.reply({"data": [{"id": "claude-sonnet-4-6", "type": "model",
                                         "display_name": "Claude Sonnet 4.6"}], "has_more": False})
        self.send_error(404)

    def do_POST(self):
        endpoint = self.path.partition("?")[0]
        body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        if self.headers.get("Content-Encoding") == "gzip":
            body = gzip.decompress(body)
        if endpoint == "/fixture/clear-finished":
            self.clear_finished.set()
            return self.reply({})
        request = json.loads(body)
        if endpoint == "/v1/messages/count_tokens":
            return self.reply({"input_tokens": 100})
        if endpoint != "/v1/messages":
            return self.send_error(404)

        blocks = request["messages"][-1]["content"]
        text = blocks if isinstance(blocks, str) else "\n".join(
            block.get("text", "") for block in blocks
        )
        evaluation = re.search(r"Condition: (mobile-goal-[a-z]+).*?\n\nARGUMENTS: ({[^\n]*})",
                               text, flags=re.DOTALL)
        if evaluation:
            condition, arguments = evaluation.groups()
            key = (json.loads(arguments)["session_id"], condition)
            with self.lock:
                self.counts[key] += 1
                count = self.counts[key]
            print(f"evaluate {condition} {count}", flush=True)
            if condition == "mobile-goal-impossible":
                output = {"ok": False, "impossible": True, "reason": "Fixture is impossible."}
            elif condition == "mobile-goal-achieved" and count >= 2:
                output = {"ok": True, "reason": "Fixture is verified."}
            else:
                output = {"ok": False, "reason": "Fixture is still pending."}
            return self.message(request, json.dumps(output))

        print("main", flush=True)
        if "mobile-goal-clear" in text:
            self.clear_started.set()
            if not self.clear_finished.wait(timeout=60):
                return self.send_error(504, "Goal clear did not release the provider")
        self.message(request, "Fixture progress.")

    def message(self, request, text):
        model = request["model"]
        message = {
            "id": "msg_mobile_goal_fixture", "model": model, "type": "message",
            "role": "assistant", "content": [{"type": "text", "text": text}],
            "usage": {"input_tokens": 4, "output_tokens": 5},
            "stop_reason": "end_turn", "stop_sequence": None,
        }
        if not request.get("stream"):
            return self.reply(message)
        events = [
            ("message_start", {"message": {**message, "content": [], "stop_reason": None}}),
            ("content_block_start", {"index": 0, "content_block": {"type": "text", "text": ""}}),
            ("content_block_delta", {"index": 0, "delta": {"type": "text_delta", "text": text}}),
            ("content_block_stop", {"index": 0}),
            ("message_delta", {"delta": {"stop_reason": "end_turn", "stop_sequence": None},
                               "usage": {"output_tokens": 5}}),
            ("message_stop", {}),
        ]
        body = "".join(f"event: {event}\ndata: {json.dumps(dict(payload, type=event))}\n\n"
                       for event, payload in events).encode()
        self.write(body, "text/event-stream")

    def reply(self, payload):
        self.write(json.dumps(payload).encode(), "application/json")

    def write(self, body, content_type):
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=18453)
    options = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", options.port), GoalOracle) as server:
        print(server.server_port, flush=True)
        server.serve_forever()
