#!/usr/bin/env python3
"""Probe the deployed candidate through product APIs and independent SQL evidence."""

import argparse
import base64
import hashlib
import json
import os
import re
import secrets
import subprocess
import tempfile
import time
from decimal import Decimal
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request

from providers import Gateway, NoRedirect, Refusal, build_opener, sources


class Product:
    def __init__(self, config):
        self.origin = config["origin"]
        if not re.fullmatch(r"https://lx-release-qa-[0-9a-f]{7,12}\.web\.app", self.origin):
            raise ValueError("Expected the isolated Release QA origin")
        self.tokens = config["tokens"]
        self.opener = build_opener(NoRedirect())

    def send(self, actor, route, body):
        request = Request(self.origin + "/v1/teams" + route, json.dumps(body).encode(), {
            "Content-Type": "application/json", "Authorization": "Bearer " + self.tokens[actor],
        })
        try:
            with self.opener.open(request, timeout=30) as response:
                return json.load(response)
        except HTTPError as exc:
            try:
                value = json.loads(exc.read(8192))["error"]
                code = value if isinstance(value, str) else value["code"]
            except (ValueError, KeyError, TypeError):
                code = "UNEXPECTED_HTTP_ERROR"
            if not isinstance(code, str) or not re.fullmatch(r"[A-Za-z0-9_]{1,60}", code):
                code = "UNEXPECTED_HTTP_ERROR"
            raise Refusal(body["action"], exc.code, code) from None

    def card(self, actor, card, action, **fields):
        return self.send(actor, "/visualizations", {
            "action": action, **card, "generation": 1, **fields,
        })

    def command(self, actor, team, conversation, action, **fields):
        return self.send(actor, "/messages", {
            "schemaVersion": 1, "commandId": secrets.token_hex(16), "teamId": team,
            "generation": 1, "action": action, "payload": {"conversationId": conversation, **fields},
        })


def psql(config, query):
    with tempfile.TemporaryDirectory(prefix="lxoracle") as directory:
        work = Path(directory)
        ca = work / "qa-ca.pem"
        ca.write_text(config["ca"])
        pgpass = work / "pgpass"
        credentials = config["postgres"]
        pgpass.touch(mode=0o600)
        host = config["host"]
        port = int(config.get("oraclePort", 5432))
        pgpass.write_text(f'{host}:{port}:lingxi_qa:{credentials["user"]}:{credentials["secret"]}\n')
        env = {**os.environ, "PGHOST": host, "PGPORT": str(port), "PGDATABASE": "lingxi_qa", "PGUSER": credentials["user"],
               "PGSSLMODE": "verify-full", "PGPASSFILE": str(pgpass), "PGSSLROOTCERT": str(ca), "PGCONNECT_TIMEOUT": "8"}
        if config.get("oracleAddress"):
            env["PGHOSTADDR"] = config["oracleAddress"]
        result = subprocess.run(["psql", "-XAt", "-v", "ON_ERROR_STOP=1", "-c", query], env=env,
                                text=True, capture_output=True, timeout=25)
        if result.returncode:
            raise RuntimeError("Independent SQL oracle failed")
        return [row.split("|") for row in result.stdout.splitlines()]


def fetch_artifact(product, actor, card):
    opened = product.card(actor, card, "open")
    chunks = []
    for number, digest in enumerate(opened["package"]["parts"]):
        response = product.card(actor, card, "readPart", index=number)
        data = base64.b64decode(response["data"], validate=True)
        assert hashlib.sha256(data).hexdigest() == digest
        chunks.append(data)
    return b"".join(chunks), opened["bindings"]


def decide(product, card, alias, actor, record, changes, operation):
    def call(payload, op=None):
        return product.card(actor, card, "data", alias=alias, request=payload,
                            **({"operation": op} if op else {}))
    snapshot = call({"action": "read", "record": record})
    before = snapshot["data"]["records"][0]
    request = {"action": "patch", "record": record, "changes": changes, "partition": before["partition"],
               "expectedRevision": before["reference"]["revision"], "schemaVersion": snapshot["schemaVersion"]}
    return call(request, operation), lambda: call(request, operation)


def wait_completed(product, team, channel, schedule, after, timeout=150):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        reply = product.command("editor", team, channel, "listChatSchedules", channelGeneration=1)
        entry = next((item for item in reply["schedules"] if item["id"] == schedule), {})
        last = entry.get("lastRun") or {}
        if last.get("scheduledFor", 0) > after and last.get("state") == "completed":
            return last
        time.sleep(2)
    raise TimeoutError("Scheduled Bot did not complete a new occurrence")


def verify_report(product, card, config):
    content, bindings = fetch_artifact(product, "editor", card)
    rows = psql(config, "SELECT region,count(*),sum(total)::text FROM orders GROUP BY region ORDER BY region")
    for region, count, total in rows:
        # The fixture supplies machine-readable data attributes along with the visible report content.
        assert f'data-region="{region}" data-count="{count}" data-total="{Decimal(total):.2f}"'.encode() in content
    assert b'data-source-date=' in content and b'https://www.ecb.europa.eu/' in content
    return {"regions": rows, "cardDigest": hashlib.sha256(content).hexdigest(), "aliases": [item["alias"] for item in bindings]}


def verify_writes(product, config):
    card, record, order_id = config["card"], config["record"], int(config["orderId"])
    database_alias, dataset_alias = config["databaseAlias"], config["datasetAlias"]
    before = psql(config, "SELECT review_revision FROM orders WHERE id=" + str(order_id))[0]
    note = "checked_" + secrets.token_hex(6)
    operation = secrets.token_hex(12)
    result, retry = decide(product, card, database_alias, "editor", record, {"review_status": "accepted", "review_note": note}, operation)
    job = result["operation"]
    assert re.fullmatch(r"[A-Za-z0-9_-]{43}", job)
    end = time.monotonic() + 40
    while result.get("status") == "pending" and time.monotonic() < end:
        time.sleep(0.4)
        result = retry()
    assert result["status"] == "applied" and result["operation"] == job
    assert retry() == result
    after = psql(config, "SELECT review_status,review_note,review_revision FROM orders WHERE id=" + str(order_id))[0]
    assert after == ["accepted", note, str(int(before[0]) + 1)]
    assert psql(config, f"SELECT count(*) FROM order_review_receipts WHERE operation='{job}'") == [["1"]]

    result, retry = decide(product, card, dataset_alias, "editor", record, {"review_note": note}, secrets.token_hex(12))
    assert retry() == result
    observed = product.card("owner", card, "data", alias=dataset_alias, request={"action": "read", "record": record})
    assert observed["data"]["records"][0]["value"]["review_note"] == note
    return {"postgresRevision": after[-1], "postgresOperation": job, "datasetReference": result["reference"]}


def expect_refusal(work, codes):
    try:
        work()
    except Refusal as error:
        assert error.status in (403, 409) and error.code in codes, str(error)
    else:
        raise AssertionError("a denied product operation succeeded")


def verify_permissions(product, config):
    card, record = config["card"], config["record"]
    alias = config["databaseAlias"]
    read = {"action": "read", "record": record}
    before = psql(config, "SELECT review_revision FROM orders WHERE id=" + str(int(config["orderId"])))
    expect_refusal(lambda: product.card("outside", card, "open"), {"DATA_ACCESS_REQUIRED"})
    expect_refusal(lambda: product.card("editor", {**card, "conversationId": "other_qa_channel"}, "open"),
                   {"DATA_ACCESS_REQUIRED"})
    request = product.card("editor", card, "data", alias=alias, request=read)
    assert request["access"] == "edit"
    value = request["data"]["records"][0]
    patch = {"action": "patch", "record": record, "partition": value["partition"],
             "expectedRevision": value["reference"]["revision"], "schemaVersion": request["schemaVersion"],
             "changes": {"review_status": "hold"}}
    attempt = lambda actor, spec: product.card(actor, card, "data", alias=alias, request=spec, operation=secrets.token_hex(12))
    assert product.card("reader", card, "data", alias=alias, request=read)["data"]["records"]
    expect_refusal(lambda: attempt("reader", patch), {"DATA_ACCESS_REQUIRED"})
    expect_refusal(lambda: attempt("editor", {**patch, "changes": {"total": "0"}}), {"DATA_ACCESS_REQUIRED"})
    expect_refusal(lambda: attempt("editor", {**patch, "partition": "other_partition"}), {"DATA_ACCESS_REQUIRED"})
    expect_refusal(lambda: attempt("editor", {**patch, "expectedRevision": value["reference"]["revision"]+1}), {"DATA_CONFLICT"})
    assert psql(config, "SELECT review_revision FROM orders WHERE id=" + str(int(config["orderId"]))) == before
    return {"outside": "denied", "crossChannel": "denied", "readOnly": "denied", "projection": "denied", "staleWrite": "conflict"}


def verify_schedule(product, config):
    result = config["schedule"]
    args = (product, result["teamId"], result["conversationId"], result["id"])
    first = wait_completed(*args, after=result["startedAfter"])
    second = wait_completed(*args, after=first["scheduledFor"])
    assert first["taskId"] != second["taskId"] and second["scheduledFor"] - first["scheduledFor"] >= 60_000
    return {"firstTask": first["taskId"], "secondTask": second["taskId"], "intervalMs": second["scheduledFor"] - first["scheduledFor"]}


def verify_live_report(config):
    """Exercise the deployed Provider connector and the Local App's real research request."""
    import importlib.util

    source = next(source for source in sources(config) if source.kind == "postgres")
    gateway = Gateway(config)
    provider, dataset = "report-qa-" + gateway.suffix, "report-orders-" + gateway.suffix
    call = gateway.call
    projection = ["id", "region", "total", "review_status"]
    call("registerProvider", mutate=True, provider=provider, name=provider, plane="cloud", kind=source.kind,
         connection=source.cloud, secret=source.secret)
    created = False
    try:
        schema = call("describeTable", provider=provider, namespace=source.namespace, table=source.table,
                      key=[source.key], columns=projection)["schema"]
        call("create", dataset=dataset, mutate=True, schema=schema,
             mode="live", backing={"kind": "table", "provider": provider, "namespace": source.namespace,
                                   "table": source.table, "key": [source.key], "partition": "region"})
        created = True
        script = Path(__file__).parent / "local-app" / "tools.py"
        spec = importlib.util.spec_from_file_location("orders_tool", script)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        settings = {"origin": gateway.origin, "dataset": dataset, "readToken": gateway.token}
        if "referenceFixture" in config:
            settings["referenceFixture"] = config["referenceFixture"]
        report = module.report(settings)
        expected = psql(config, "SELECT region,count(*),sum(total)::text,count(*) FILTER (WHERE review_status='accepted') FROM orders GROUP BY region ORDER BY region")
        assert [[g["region"], str(g["count"]), g["total"], str(g["reviewed"])] for g in report["groups"]] == expected
        assert report["reference"]["status"] == "available"
        assert re.fullmatch(r"\d{4}-\d{2}-\d{2}", report["reference"]["date"])
        assert Decimal(report["reference"]["USD_per_EUR"]).is_finite() and Decimal(report["reference"]["USD_per_EUR"]) > 0
        return report
    finally:
        if created:
            call("delete", dataset=dataset, mutate=True)
        call("removeProvider", mutate=True, provider=provider)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("case", choices=("live-report", "report-card", "schedule", "permissions", "writes"))
    args = parser.parse_args()
    if args.config.stat().st_mode & 0o077:
        parser.error("expected an owner-only QA configuration file")
    config = json.loads(args.config.read_text())
    if args.case == "live-report":
        result = verify_live_report(config)
    else:
        product = Product(config)
        cases = {"report-card": verify_report, "schedule": verify_schedule,
                 "permissions": verify_permissions, "writes": verify_writes}
        if args.case == "report-card":
            result = verify_report(product, config["card"], config)
        else:
            result = cases[args.case](product, config)
    print(json.dumps(result))


if __name__ == "__main__":
    main()
