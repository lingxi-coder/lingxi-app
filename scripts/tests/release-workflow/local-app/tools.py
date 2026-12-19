"""Local App fixture for the release workflow. Config and credentials live in app data."""

import json
import os
import re
import ssl
import subprocess
import sys
import tempfile
from decimal import Decimal
from pathlib import Path
from urllib.request import HTTPRedirectHandler, Request, build_opener, HTTPSHandler
from xml.etree import ElementTree

SOURCE = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml"
FIELDS = ("review_status", "review_note")
ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
TOOLS = [
    {"name": "order_report", "description": "Read the current authorized orders and the reference source for a report.",
     "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False}},
    {"name": "apply_review", "description": "Apply a confirmed order review from a LingXi channel.",
     "_meta": {"com.lingxi/visualizationAction": True},
     "inputSchema": {
         "type": "object", "additionalProperties": False,
         "required": ["operation", "record", "partition", "revision", "actor", "changes"],
         "properties": {
             **{key: {"type": "string"} for key in ("operation", "record", "partition", "actor")},
             "revision": {"type": "integer", "minimum": 1},
             "changes": {"type": "object", "additionalProperties": False, "minProperties": 1,
                         "properties": {field: {"type": "string"} for field in FIELDS}},
         },
     }},
]


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def config():
    target = Path(os.environ["LOCAL_APP_DATA_DIR"]) / "fixture.json"
    if target.stat().st_mode & 0o077:
        raise ValueError("Fixture config must be owner-only")
    value = json.loads(target.read_text())
    if not re.fullmatch(r"https://lx-release-qa-[0-9a-f]{7,12}\.web\.app", value["origin"]):
        raise ValueError("This fixture requires its isolated release environment")
    return value


def request(url, body=None, token=None):
    headers = {"Content-Type": "application/json"} if body else {}
    if token:
        headers["Authorization"] = "Bearer " + token
    opener = build_opener(NoRedirect(), HTTPSHandler(context=ssl.create_default_context()))
    req = Request(url, json.dumps(body).encode() if body else None, headers)
    with opener.open(req, timeout=8) as response:
        content = response.read(512 * 1024 + 1)
        if not content or len(content) > 512 * 1024:
            raise ValueError("Response outside fixture size budget")
        return content


def report(settings):
    groups, after, seen = {}, None, set()
    for _ in range(12):
        page = json.loads(request(settings["origin"] + "/v1/teams/datasets", {
            "protocol": 5, "dataset": settings["dataset"], **({"via": settings["via"]} if settings.get("via") else {}),
            "command": {"action": "queryLive", "query": {
                "select": ["id", "region", "total", "review_status"], "limit": 30, "orderBy": [{"field": "id"}],
                **({"after": after} if after else {}),
            }},
        }, settings["readToken"]))
        for row in page["rows"]:
            if row["id"] in seen:
                raise ValueError("Repeated order")
            seen.add(row["id"])
            group = groups.setdefault(row["region"], {"count": 0, "total": Decimal(0), "reviewed": 0})
            group["count"] += 1
            group["total"] += Decimal(row["total"])
            group["reviewed"] += int(row["review_status"] == "accepted")
        if not page["truncated"]:
            break
        after = page["after"]
    else:
        raise ValueError("Order pagination exceeded fixture budget")
    source = {"url": SOURCE, "status": "unavailable"}
    try:
        if settings.get("referenceFixture") is not None:
            xml = settings["referenceFixture"]
        else:
            xml = request(SOURCE)
        document = ElementTree.fromstring(xml)
        dated = next(item for item in document.iter() if "time" in item.attrib)
        usd = next(item.get("rate") for item in dated if item.get("currency") == "USD")
        source = {"url": SOURCE, "status": "available", "date": dated.get("time"), "USD_per_EUR": usd}
    except (OSError, ValueError, ElementTree.ParseError, StopIteration):
        pass
    return {"groups": [{"region": key, **group, "total": format(group["total"], ".2f")}
                       for key, group in sorted(groups.items())], "reference": source}


def apply_review(settings, action):
    op, record, actor = action["operation"], action["record"], action["actor"]
    revision, partition, changes = action["revision"], action["partition"], action["changes"]
    if not ID.fullmatch(op) or not re.fullmatch(r"order_[1-9][0-9]{0,7}", record) or not ID.fullmatch(actor):
        return {"status": "rejected"}
    if type(revision) is not int or revision < 1 or partition not in settings["partitions"]:
        return {"status": "rejected"}
    if not changes or any(key not in FIELDS or not isinstance(value, str) or len(value) > 160 for key, value in changes.items()):
        return {"status": "rejected"}

    def literal(text):
        return "'" + text.replace("'", "''") + "'"

    pg = settings["postgres"]
    with tempfile.TemporaryDirectory(prefix="lxreview") as directory:
        password = Path(directory) / "pgpass"
        password.touch(mode=0o600)
        password.write_text(f'{settings["host"]}:{pg["port"]}:lingxi_qa:{pg["writerUser"]}:{pg["writerSecret"]}\n')
        ca = Path(directory) / "ca.pem"
        ca.write_text(settings["ca"])
        env = {**os.environ, "PGHOST": settings["host"], "PGPORT": str(pg["port"]), "PGDATABASE": "lingxi_qa",
               "PGUSER": pg["writerUser"], "PGPASSFILE": str(password), "PGSSLMODE": "verify-full",
               "PGSSLROOTCERT": str(ca), "PGCONNECT_TIMEOUT": "6"}
        if settings.get("oracleAddress"):
            env["PGHOSTADDR"] = settings["oracleAddress"]
        args = [literal(op), str(int(record.split("_")[1])), literal(actor), literal(partition),
                str(revision), literal(json.dumps(changes))]
        statement = "SET LOCAL standard_conforming_strings=on;\nSELECT apply_order_review(" + ", ".join(args) + ");\n"
        output = subprocess.run([pg["psql"], "-XqAt", "-1", "-v", "ON_ERROR_STOP=1"], input=statement, env=env,
                                text=True, capture_output=True, timeout=8)
        status = output.stdout.strip()
        if output.returncode or status not in ("applied", "rejected", "conflict"):
            raise OSError("Review transaction outcome unknown")
        return {"status": status}


def serve():
    for line in sys.stdin:
        request_ = json.loads(line)
        if "id" not in request_:
            continue
        base = {"jsonrpc": "2.0", "id": request_["id"]}
        try:
            method = request_["method"]
            if method == "initialize":
                result = {"protocolVersion": request_["params"]["protocolVersion"], "capabilities": {"tools": {}},
                          "serverInfo": {"name": "qa-orders", "version": "1"}}
            elif method == "tools/list":
                result = {"tools": TOOLS}
            elif method == "tools/call":
                call = request_["params"]
                if call["name"] == "order_report":
                    value = report(config())
                elif call["name"] == "apply_review":
                    value = apply_review(config(), call["arguments"])
                else:
                    raise ValueError("Unsupported tool")
                result = {"content": [{"type": "text", "text": json.dumps(value)}], "structuredContent": value}
            elif method == "ping":
                result = {}
            else:
                raise ValueError("Unsupported method")
            response = {**base, "result": result}
        except Exception:
            response = {**base, "error": {"code": -32603, "message": "Fixture tool did not complete"}}
        print(json.dumps(response), flush=True)


if __name__ == "__main__":
    serve()
