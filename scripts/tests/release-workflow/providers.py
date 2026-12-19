#!/usr/bin/env python3
"""Exercise the candidate's ordinary Cloud Provider and Desktop Data CLI entry points."""

import argparse
import contextlib
import json
import os
import secrets
import sqlite3
import subprocess
import tempfile
import time
from dataclasses import dataclass
from decimal import Decimal
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import quote, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

QA_ORIGIN = "https://lx-release-qa-"
PROTOCOL = 5
SELECT = ["id", "region", "status", "total", "big", "note"]


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


class Refusal(RuntimeError):
    def __init__(self, action, status, code):
        super().__init__(f"{action}: {status} {code}")
        self.status, self.code = status, code


class Gateway:
    def __init__(self, config):
        self.origin = config["origin"]
        parsed = urlsplit(self.origin)
        assert self.origin.startswith(QA_ORIGIN) and parsed.hostname.endswith(".web.app") and not parsed.path
        self.token = config["token"]
        self.suffix = secrets.token_hex(6)
        self.opener = build_opener(NoRedirect())

    def call(self, action, *, dataset="", mutate=False, via=None, **fields):
        body = {
            "protocol": PROTOCOL, "dataset": dataset,
            "command": {"action": action, **fields},
            **({"via": via} if via is not None else {}),
            **({"operation": secrets.token_hex(12)} if mutate else {}),
        }
        req = Request(self.origin + "/v1/teams/datasets", json.dumps(body).encode(), {
            "Content-Type": "application/json", "Authorization": "Bearer " + self.token,
        })
        try:
            with self.opener.open(req, timeout=35) as reply:
                return json.load(reply)
        except HTTPError as error:
            payload = error.read(8192)
            try:
                value = json.loads(payload)["error"]
                code = value if isinstance(value, str) else value.get("code")
            except (KeyError, TypeError, ValueError):
                code = "UNEXPECTED_HTTP_ERROR"
            if not isinstance(code, str) or not code.replace("_", "").isalnum() or len(code) > 60:
                code = "UNEXPECTED_HTTP_ERROR"
            raise Refusal(action, error.code, code) from None


@dataclass
class Source:
    kind: str
    namespace: str
    table: str
    key: str
    cloud: dict
    secret: object


def sources(config):
    host, ca = config["host"], config["ca"]
    for kind, port, namespace in [("postgres", 5432, "public"), ("mysql", 3306, "lingxi_qa")]:
        credentials = config[kind]
        yield Source(kind, namespace, "orders", "id", {
            "host": host, "port": port, "database": "lingxi_qa", "user": credentials["user"], "ca": ca,
        }, credentials["secret"])
    yield Source("mongodb", "lingxi_qa", "orders", "_id", {"database": "lingxi_qa", "ca": ca}, config["mongodb"]["uri"])
    yield Source("redis", "redis", "orders:", "_key", {"prefix": "orders:", "value": "json", "ca": ca}, config["redis"]["url"])
    objects = config["objects"]
    yield Source("objects", ".", "orders.json", "_row", {
        "endpoint": "https://storage.googleapis.com", "region": "auto", "bucket": objects["bucket"],
        "prefix": "orders", "style": "path",
    }, {key: objects[key] for key in ("accessKeyId", "secretAccessKey")})


def order_query(source):
    return {"select": list(dict.fromkeys([source.key, *SELECT])), "orderBy": [{"field": source.key}], "limit": 19}


def expected_rows(count=120):
    return [
        (n, ["east", "west", "north"][n % 3], "paid" if n % 4 else "open", Decimal(n * 125) / 100,
         9007199254740992 + n, None if n % 5 == 0 else f"n{n}")
        for n in range(1, count + 1)
    ]


def normalized(row):
    return (int(row["id"]), row["region"], row["status"], Decimal(str(row["total"])),
            int(row["big"]), row["note"] or None)


def scan(read, query, expected, *, wide_order=False):
    rows, cursors, pages, after = [], set(), 0, None
    while True:
        reply = read({**query, **({"after": after} if after else {})})
        rows.extend(reply["rows"])
        pages += 1
        if not reply["truncated"]:
            break
        after = reply.get("after")
        if wide_order:
            assert after and isinstance(after[0], str) and after[0] == reply["rows"][-1]["big"], "wide cursor lost its decimal text"
        cursor = json.dumps(after, sort_keys=True)
        assert after and cursor not in cursors and pages <= len(expected), "cursor repeated or page did not terminate"
        cursors.add(cursor)
    assert len(rows) == len(expected) and pages > 1, "incorrect record or page count"
    if wide_order:
        assert all(isinstance(row["big"], str) for row in rows), "wide integers must survive JavaScript decoding"
        assert [int(row["big"]) for row in rows] == [row[4] for row in reversed(expected)], "wide integer ordering changed"
    actual = sorted(map(normalized, rows), key=lambda row: row[0])
    if actual != expected:
        for row, seed in zip(actual, expected):
            mismatched = [field for field, given, target in zip(SELECT, row, seed) if given != target]
            if mismatched:
                raise AssertionError("first synthetic fixture mismatch in " + ", ".join(mismatched))
    return {"rows": len(rows), "pages": pages}


def query_receipt(read, source, expected):
    query = order_query(source)
    base = scan(read, query, expected)
    wide = {**query, "orderBy": [{"field": "big", "dir": "desc"}, {"field": source.key}]}
    exact = scan(read, wide, expected, wide_order=True)
    return {**base, "wideIntegerPages": exact["pages"], "exactIntegerRoundTrip": True}


def check_cloud(gateway, source, expected):
    provider = f"qa-{source.kind}-{gateway.suffix}"
    dataset = f"qa-rows-{source.kind}-{gateway.suffix}"
    call = gateway.call
    call("registerProvider", mutate=True, provider=provider, name=provider, plane="cloud", kind=source.kind,
         connection=source.cloud, secret=source.secret)
    with contextlib.ExitStack() as cleanup:
        cleanup.callback(call, "removeProvider", mutate=True, provider=provider)
        owned = next(item for item in call("listProviders")["providers"] if item["provider"] == provider)
        assert owned["plane"] == "cloud" and owned["secretSet"] is True
        serialized = json.dumps(owned)
        secrets_to_check = source.secret.values() if isinstance(source.secret, dict) else [source.secret]
        assert all(credential not in serialized for credential in secrets_to_check), "credential included in provider descriptor"
        checked = call("checkProvider", provider=provider)
        assert checked["capabilities"]["catalog"]
        catalog = call("discoverProvider", provider=provider, namespace=source.namespace)
        table = next(table for entry in catalog["namespaces"] if entry["name"] == source.namespace
                     for table in entry["tables"] if table["name"] == source.table)
        assert table["key"] == [source.key]
        query = order_query(source)
        described = call("describeTable", provider=provider, namespace=source.namespace, table=source.table,
                         key=[source.key], columns=query["select"])
        assert set(query["select"]) <= described["schema"]["properties"].keys()
        call("create", dataset=dataset, mutate=True, schema=described["schema"],
             backing={"kind": "table", "provider": provider, "namespace": source.namespace,
                      "table": source.table, "key": [source.key], "partition": "region"}, mode="live")
        cleanup.callback(call, "delete", dataset=dataset, mutate=True)

        def read(page):
            return call("queryLive", dataset=dataset, query=page)

        try:
            call("removeProvider", mutate=True, provider=provider)
        except Refusal as error:
            assert error.code == "PROVIDER_IN_USE"
        else:
            raise AssertionError("provider deleted with live datasets")
        disabled = call("updateProvider", mutate=True, provider=provider, expectedVersion=owned["version"], enabled=False)
        try:
            read(query)
        except Refusal as error:
            assert error.code == "PROVIDER_DISABLED"
        else:
            raise AssertionError("disabled provider served data")
        call("updateProvider", mutate=True, provider=provider, expectedVersion=disabled["version"], enabled=True)
        return query_receipt(read, source, expected)


def desktop_credentials(source, work):
    connection = source.cloud.copy()
    if source.kind in ("files", "sqlite"):
        return connection

    def private(label, value):
        path = work / label
        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(value)
        return {"localTestFile": str(path)}

    if source.kind in ("postgres", "mysql"):
        dsn = f'{source.kind}://{quote(connection["user"], safe="")}:{quote(source.secret, safe="")}@{connection["host"]}:{connection["port"]}/{connection["database"]}'
        return {"dsn": private(source.kind + "-dsn", dsn), "ca": connection["ca"]}
    if source.kind == "mongodb":
        return {**connection, "uri": private("mongodb-uri", source.secret)}
    if source.kind == "redis":
        prefix = connection.pop("prefix")
        return {**connection, "prefixes": [prefix], "url": private("redis-url", source.secret)}
    return {**connection, **{key: private(key, value) for key, value in source.secret.items()}}


def check_desktop(binary, source, work, expected):
    config = work / (source.kind + ".json")
    config.write_text(json.dumps({"owner": "fixture", "provider": "fixture-" + source.kind,
                                  "kind": source.kind, "connection": desktop_credentials(source, work)}))
    config.chmod(0o600)

    def call(action, *args):
        result = subprocess.run([str(binary), "provider", action, "--config", str(config), *args],
                                capture_output=True, check=False, timeout=20)
        assert result.returncode == 0, f"{source.kind} {action} failed ({result.returncode})"
        return json.loads(result.stdout)

    assert call("check")["capabilities"]["catalog"]
    catalog = call("discover")
    assert any(item["name"] == source.table for ns in catalog["namespaces"] if ns["name"] == source.namespace
               for item in ns["tables"])

    def read(query):
        return call("query", "--namespace", source.namespace, "--table", source.table, "--key", source.key,
                    "--query", json.dumps(query), "--grant", json.dumps({"fields": query["select"]}))

    return query_receipt(read, source, expected)


def local_sources(work, expected):
    directory = work / "files"
    directory.mkdir()
    rows = [dict(zip(SELECT, [n, region, status, str(total), big, note]))
            for n, region, status, total, big, note in expected]
    (directory / "orders.json").write_text(json.dumps(rows))
    path = work / "sample.sqlite"
    with sqlite3.connect(path) as db:
        db.execute("CREATE TABLE orders(id INTEGER PRIMARY KEY,region TEXT,status TEXT,total TEXT,big INTEGER,note TEXT)")
        db.executemany("INSERT INTO orders VALUES(?,?,?,?,?,?)",
                       [tuple(row[column] for column in SELECT) for row in rows])
    return [Source("sqlite", "main", "orders", "id", {"path": str(path)}, None),
            Source("files", ".", "orders.json", "_row", {"root": str(directory)}, None)]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--binary", type=Path)
    parser.add_argument("--local-only", action="store_true")
    parser.add_argument("--kind", action="append", choices=("postgres", "mysql", "mongodb", "redis", "objects", "files", "sqlite"))
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    if args.config.stat().st_mode & 0o077:
        parser.error("expected an owner-only fixture configuration")
    if args.local_only and not args.binary:
        parser.error("--local-only requires --binary")
    expected = expected_rows()
    config = json.loads(args.config.read_text())
    results = []
    with tempfile.TemporaryDirectory(prefix="lxqa") as directory:
        work = Path(directory)
        if args.binary:
            cases = local_sources(work, expected)
            if not args.local_only:
                cases.extend(sources(config))
            mode = "desktop"
            run_case = lambda source: check_desktop(args.binary, source, work, expected)
        else:
            cases = list(sources(config))
            mode = "cloud"
            gateway = Gateway(config)
            run_case = lambda source: check_cloud(gateway, source, expected)
        selected = [source for source in cases if not args.kind or source.kind in args.kind]
        if not selected or args.kind and set(args.kind) != {source.kind for source in selected}:
            parser.error("provider not available in this test mode")
        for source in selected:
            started = time.monotonic()
            try:
                receipt = run_case(source)
                result = {"status": "PASS", **receipt}
            except (Refusal, AssertionError) as exc:
                result = {"status": "FAIL", "error": str(exc)}
            except Exception as exc:
                result = {"status": "FAIL", "error": type(exc).__name__}
            results.append({"provider": source.kind, "plane": mode, "elapsedMs": round((time.monotonic() - started) * 1000), **result})
    text = json.dumps(results, indent=2)
    if args.report:
        args.report.write_text(text + "\n")
    print(text)
    return int(any(item["status"] != "PASS" for item in results))


if __name__ == "__main__":
    raise SystemExit(main())
