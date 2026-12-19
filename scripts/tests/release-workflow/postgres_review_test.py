#!/usr/bin/env python3
"""Check the Local App stdio tool against a real fixture PostgreSQL instance."""

import argparse
import json
import os
import secrets
import subprocess
import tempfile
from pathlib import Path

from workflow import psql


def run(database):
    record_id = 7
    partition, initial_revision = psql(database, "SELECT region,review_revision FROM orders WHERE id=7")[0]
    operation = secrets.token_hex(16)
    note = "local-app-" + operation
    args = {"operation": operation, "record": f"order_{record_id}", "revision": int(initial_revision),
            "actor": "fixture_editor", "partition": partition,
            "changes": {"review_note": note, "review_status": "accepted"}}
    with tempfile.TemporaryDirectory(prefix="lxqa-local-app") as root:
        path = Path(root) / "fixture.json"
        path.touch(mode=0o600)
        postgres = {**database["postgres"], "port": database["oraclePort"], "psql": "psql"}
        path.write_text(json.dumps({**database, "origin": database["origin"],
                                    "partitions": [partition], "postgres": postgres}))
        tool = Path(__file__).parent / "local-app" / "tools.py"
        with subprocess.Popen(["python3", str(tool)], text=True, env={**os.environ, "LOCAL_APP_DATA_DIR": root},
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE) as server:
            next_id = 0

            def call(method, params):
                nonlocal next_id
                next_id += 1
                request = {"jsonrpc": "2.0", "id": next_id, "method": method, "params": params}
                server.stdin.write(json.dumps(request) + "\n")
                server.stdin.flush()
                line = server.stdout.readline()
                assert line, "fixture MCP server exited before replying"
                value = json.loads(line)
                assert value["id"] == next_id and "error" not in value
                return value["result"]

            def apply(**change):
                result = call("tools/call", {"name": "apply_review", "arguments": {**args, **change}})
                return result["structuredContent"]["status"]

            call("initialize", {"protocolVersion": "2024-11-05"})
            catalog = call("tools/list", {})["tools"]
            writer = next(tool for tool in catalog if tool["name"] == "apply_review")
            assert writer["_meta"]["io.localapps/visualizationAction"] is True
            assert apply(changes={"total": "0"}) == "rejected"
            assert apply(partition="wrong") == "rejected"
            assert apply() == apply() == "applied"
            assert apply(changes={"review_note": "different"}) == "conflict"
            assert apply(operation=secrets.token_hex(16)) == "conflict"
            server.stdin.close()
        assert server.returncode == 0

    result = psql(database, "SELECT review_status,review_note,review_revision FROM orders WHERE id=7")
    assert result == [["accepted", note, str(int(initial_revision) + 1)]]
    receipts = psql(database, f"SELECT count(*) FROM order_review_receipts WHERE operation='{operation}'")
    assert receipts == [["1"]]
    return {"status": "PASS", "operation": operation, "revision": result[0][-1], "receipts": 1,
            "replay": "same result", "different payload": "conflict", "stale revision": "conflict"}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--database", type=Path, required=True)
    args = parser.parse_args()
    if args.database.stat().st_mode & 0o077:
        parser.error("expected owner-only QA configuration")
    config = json.loads(args.database.read_text())
    if config.get("oracleAddress") != "127.0.0.1" or not config.get("origin", "").startswith("https://lx-release-qa-"):
        parser.error("expected the isolated PostgreSQL tunnel")
    print(json.dumps(run(config)))


if __name__ == "__main__":
    main()
