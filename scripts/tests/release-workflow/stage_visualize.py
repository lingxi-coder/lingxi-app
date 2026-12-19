#!/usr/bin/env python3
"""Publish a hashed report and check Dataset writes on the isolated Release gateway."""

import argparse
import base64
import hashlib
import html
import json
import os
import re
import secrets
import select
import subprocess
from tempfile import TemporaryDirectory
from contextlib import ExitStack
from decimal import Decimal
from pathlib import Path

from providers import Gateway
from stage_accounts import API, PROJECT, ROLES, send
from workflow import Product, decide, expect_refusal, fetch_artifact, psql, verify_writes


def token_config(accounts, origin):
    run = accounts["run"]
    if accounts["project"] != PROJECT or not re.fullmatch(r"[a-f0-9]{7,12}", run):
        raise ValueError("Expected the isolated Stage fixture identities")
    if origin != f"https://lx-release-qa-{run}.web.app":
        raise ValueError("Mismatched Stage origin")
    endpoint = API + "accounts:signInWithPassword?key=" + accounts["apiKey"]
    result = {}
    for role in ROLES:
        account = accounts["accounts"][role]
        assert account["uid"] == f"release_qa_{run}_{role}"
        reply = send(endpoint, {}, {key: account[key] for key in ("email", "password")} | {"returnSecureToken": True})
        assert reply["localId"] == account["uid"]
        result[role] = reply["idToken"]
    return {"run": run, "origin": origin, "tokens": result, "token": result["owner"],
            "uids": {role: accounts["accounts"][role]["uid"] for role in ROLES}}


def report_html(report):
    lines = []
    for row in report["groups"]:
        region = html.escape(row["region"], quote=True)
        assert re.fullmatch(r"[a-z]+", region)
        count, total = int(row["count"]), f"{Decimal(row['total']):.2f}"
        lines.append(f'<tr data-region="{region}" data-count="{count}" data-total="{total}">'
                     f"<th scope=\"row\">{region}</th><td>{count}</td><td>{total}</td></tr>")
    source = report["reference"]
    assert source["url"] == "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml"
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2}", source["date"])
    rate = str(Decimal(source["USD_per_EUR"]))
    table = "<table><thead><tr><th>Region</th><th>Orders</th><th>Total</th></tr></thead><tbody>"
    citation = f'<p data-source-date="{source["date"]}">ECB {rate} USD/EUR · {source["date"]} · {source["url"]}</p>'
    body = (Path(__file__).parent / "report.html").read_text()
    return table + "".join(lines) + "</tbody></table>" + citation + body


def publish(product, scope, content, bindings):
    data = content.encode()
    # These report fixtures fit in one part.
    assert 0 < len(data) < 128 * 1024
    digest = hashlib.sha256(data).hexdigest()
    audience = product.card("owner", scope, "audience")
    spec = {"operation": secrets.token_hex(16), "audienceDigest": audience["audienceDigest"],
            "package": {"title": "QA order review report", "htmlBytes": len(data), "assets": [], "parts": [digest]},
            "bindings": bindings}
    plan = product.card("owner", scope, "publish", stage="prepare", **spec)
    assert plan["status"] == "uploading" and plan["missing"] == [0]
    card = {**scope, "message": plan["message"], "version": plan["version"]}
    product.card("owner", card, "putPart", index=0, data=base64.b64encode(data).decode())
    published = product.card("owner", scope, "publish", stage="commit", **spec)
    assert published["status"] == "published" and published["messageId"] == card["message"]
    assert product.card("owner", scope, "publish", stage="commit", **spec) == published
    return card


def test(config, report, attempt):
    run, users = config["run"], config["uids"]
    team, channel, dataset = f"team_release_qa_{run}_{attempt}", f"chan_release_qa_{run}_{attempt}", f"orders_qa_{run}_{attempt}"
    scope = {"teamId": team, "conversationId": channel}
    product, datasets = Product(config), Gateway(config)
    owner = lambda action, **payload: product.send("owner", "", {"action": action, "teamId": team, **payload})
    schema = {"type": "object", "additionalProperties": False,
              "properties": {field: {"type": "string"} for field in ("review_status", "review_note")},
              "required": ["review_status", "review_note"]}
    operation = lambda: secrets.token_hex(16)
    record = "order_7"
    with ExitStack() as cleanup:
        owner("create", name="Release QA order report")
        cleanup.callback(owner, "delete")
        for role in ("editor", "reader"):
            invite = owner("invite", name=role, requestId=operation(), role="member", maxUses=1, ttlSeconds=3600)
            product.send(role, "", {"action": "join", "code": invite["code"], "requestId": operation()})
        product.send("owner", "/messages", {"action": "create", **scope, "generation": 1, "kind": "channel",
                    "title": "Order reports", "participantUids": [users[role] for role in ("owner", "editor", "reader")]})
        datasets.call("create", dataset=dataset, mutate=True, schema=schema)
        cleanup.callback(datasets.call, "delete", dataset=dataset, mutate=True)
        datasets.call("put", dataset=dataset, mutate=True, record=record, expectedRevision=0, schemaVersion=1,
                      partition="west", value={"review_status": "open", "review_note": ""})
        content = report_html(report)
        if config.get("database"):
            result = run_postgres_action(product, config, scope, dataset, content, cleanup)
            return {"status": "PASS", **result, "fieldRestricted": "denied", "revoked": "denied"}
        bindings = [{"kind": "share", "alias": alias, "dataset": dataset, "mode": mode}
                    for alias, mode in (("reviewDataset", "edit"), ("orderDatabase", "live"))]
        card = publish(product, scope, content, bindings)
        for role in ("owner", "editor", "reader"):
            data, bound = fetch_artifact(product, role, card)
            assert data == content.encode()
            assert {item["alias"]: item["mode"] for item in bound} == {"orderDatabase":"live", "reviewDataset":"edit"}
        expect_refusal(lambda: product.card("outside", card, "open"), {"DATA_ACCESS_REQUIRED"})
        expect_refusal(lambda: product.card("editor", {**card, "conversationId": "cross_qa_channel"}, "readPart", index=0),
                      {"DATA_ACCESS_REQUIRED"})
        expect_refusal(lambda: decide(product, card, "orderDatabase", "reader", record,
                                      {"review_note": "denied"}, operation()), {"DATA_ACCESS_REQUIRED"})
        changes = {"review_status": "accepted", "review_note": "Stage QA " + run}
        result, replay = decide(product, card, "reviewDataset", "editor", record, changes, operation())
        assert replay() == result
        actual = datasets.call("latest", dataset=dataset, record=record)
        assert actual["value"] == changes and actual["reference"]["revision"] == 2
        product.send("owner", "/messages", {"action":"mutate", "operation":"recall", **scope, "generation":1,
                     "channelGeneration":1, "channelMode":"chat", "changeId":operation(), "messageId":card["message"], "text":""})
        expect_refusal(lambda: product.card("editor", card, "open"), {"DATA_ACCESS_REQUIRED"})
        expect_refusal(replay, {"DATA_ACCESS_REQUIRED"})
        return {"status": "PASS", "reportDigest": hashlib.sha256(content.encode()).hexdigest(),
                "storedRevision": actual["reference"]["revision"], "writeReplay": "same result",
                "readOnly": "denied", "outside": "denied", "crossChannel": "denied", "recalled": "denied"}


def run_postgres_action(product, config, scope, stored, content, cleanup):
    """Run the Release Local App worker through the actual Stage action endpoints."""
    team, channel = scope["teamId"], scope["conversationId"]
    postgres = config["database"]["postgres"]
    assert config["database"]["oracleAddress"] == "127.0.0.1"
    base = Path(__file__).resolve().parents[3]
    electron = base / "apps" / "electron"
    token, owner = config["token"], config["uids"]["owner"]
    oracle = config["database"]
    partition, revision = psql(oracle, "SELECT region,review_revision FROM orders WHERE id=7")[0]
    gateway = Gateway(config)
    shadow = stored + "_db"
    schema = {"type": "object", "additionalProperties": False, "properties": {
        "review_status": {"type": "string"}, "review_note": {"type": "string"}, "review_revision": {"type": "integer"}},
        "required": ["review_status", "review_note", "review_revision"]}
    gateway.call("create", dataset=shadow, mutate=True, schema=schema)
    cleanup.callback(gateway.call, "delete", dataset=shadow, mutate=True)
    gateway.call("put", dataset=shadow, mutate=True, record="order_7", expectedRevision=0, schemaVersion=1,
                 partition=partition, value={"review_status": "open", "review_note": "", "review_revision": int(revision)})
    audience = product.card("owner", scope, "audience")
    shared = product.send("owner", "/datasets", {
        "action": "share", "dataset": shadow, "operation": secrets.token_hex(16), "generation": 1,
        "destination": {"team": team, "conversation": channel}, "channelMode": "chat", "channelGeneration": 1,
        "mode": "edit", "projection": {"partitions": [partition]},
        "readers": {config["uids"]["reader"]: {"fields": ["review_status"], "partitions": [partition]}},
        "audienceDigest": audience["audienceDigest"], "text": "Approved QA review fields",
    })
    assert shared["status"] == "published"
    work = Path(cleanup.enter_context(TemporaryDirectory(prefix="lxqa-action")))
    settings_path = work / "action.json"
    settings_path.touch(mode=0o600)
    settings_path.write_text(json.dumps({
        **scope, "origin": config["origin"], "token": token, "owner": owner,
        "oracleAddress": oracle["oracleAddress"], "host": oracle["host"], "ca": oracle["ca"], "partitions": [partition],
        "postgres": {"port": oracle["oraclePort"], "psql": "psql", **postgres},
    }))
    worker = cleanup.enter_context(subprocess.Popen(
        ["node", "--import", "../../packages/bridge-client/node_modules/tsx/dist/loader.mjs",
         "test/visualization-action-stage-worker.integration.ts", str(settings_path)], cwd=electron,
         stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
    ))
    def stop():
        worker.stdin.close()
        try:
            worker.wait(timeout=15)
        except subprocess.TimeoutExpired:
            worker.terminate()
            worker.wait(timeout=5)
    cleanup.callback(stop)
    if not select.select([worker.stdout], [], [], 25)[0]:
        raise TimeoutError("The Release Local App worker did not start")
    line = worker.stdout.readline()
    if not line:
        raise RuntimeError("The Release Local App worker exited")
    policy = {**json.loads(line), "dataset": shadow, "grant": shared["grant"], "alias": "orderDatabase",
              "fields": ["review_status", "review_note"], "revisionField": "review_revision"}
    assert policy["owner"] == owner and policy["teamId"] == team and policy["conversationId"] == channel

    def deploy(*update):
        subprocess.run(["gcloud", "run", "services", "update", f"lx-release-qa-{config['run']}-gateway",
                        "--project=" + PROJECT, "--region=us-central1", *update],
                       check=True, stdout=subprocess.DEVNULL, timeout=180)

    deploy("--update-env-vars=^~^LINGXI_TEAM_VISUALIZATION_APP_ACTIONS=" + json.dumps([policy], separators=(",", ":")))
    cleanup.callback(deploy, "--remove-env-vars=LINGXI_TEAM_VISUALIZATION_APP_ACTIONS")
    card = publish(product, scope, content, [
        {"kind": "reuse", "alias": "orderDatabase", "grant": shared["grant"], "reference": shared["reference"], "mode": "edit"},
        {"kind": "share", "alias": "reviewDataset", "dataset": stored, "mode": "edit"},
    ])
    expect_refusal(lambda: decide(product, card, "orderDatabase", "reader", "order_7",
                                  {"review_note": "denied"}, secrets.token_hex(16)), {"DATA_ACCESS_REQUIRED"})
    result = verify_writes(product, {**oracle, "card": card, "record": "order_7", "orderId": 7,
        "databaseAlias": "orderDatabase", "datasetAlias": "reviewDataset"})
    gateway.call("revokeShare", dataset=shadow, mutate=True, grant=shared["grant"])
    expect_refusal(lambda: decide(product, card, "orderDatabase", "editor", "order_7",
                                  {"review_note": "revoked"}, secrets.token_hex(16)), {"DATA_ACCESS_REQUIRED"})
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--accounts", type=Path, required=True)
    parser.add_argument("--report", type=Path, required=True)
    parser.add_argument("--origin", required=True)
    parser.add_argument("--attempt", type=int, choices=range(1, 100), required=True)
    parser.add_argument("--database", type=Path, help="Owner-only PostgreSQL tunnel fixture for the Local App action")
    args = parser.parse_args()
    if args.accounts.stat().st_mode & 0o077:
        parser.error("expected an owner-only account receipt")
    config = token_config(json.loads(args.accounts.read_text()), args.origin)
    if args.database:
        if args.database.stat().st_mode & 0o077:
            parser.error("expected an owner-only database config")
        config["database"] = json.loads(args.database.read_text())
    report = json.loads(args.report.read_text())
    print(json.dumps(test(config, report, args.attempt)))


if __name__ == "__main__":
    main()
