#!/usr/bin/env python3
"""Exercise generic Visualize bindings with four fixed, synthetic Stage identities."""

import argparse
import base64
import hashlib
import json
import math
import re
import secrets
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.request import Request

from providers import Gateway
from stage_accounts import API, PROJECT, ROLES, send, write
from workflow import Product, expect_refusal, fetch_artifact

ORIGIN = "https://lx-release-qa-47a8573.web.app"
DENIED = {"DATA_ACCESS_REQUIRED", "DATA_SHARE_CHANGED", "STALE_MEMBERSHIP"}


def operation():
    return secrets.token_hex(16)


def authenticate(path):
    assert path.stat().st_mode & 0o077 == 0
    data = json.loads(path.read_text())
    assert data["project"] == PROJECT
    people = dict(zip(ROLES, ("陈晓", "林晨", "许言", "周宁")))
    tokens, uids = {}, {}
    for role, name in people.items():
        account = data["accounts"][role]
        assert account["email"].endswith("@example.test") and account["uid"].startswith("release_qa_")
        user = send(API + "accounts:signInWithPassword?key=" + data["apiKey"], {}, {
            "email": account["email"], "password": account["password"], "returnSecureToken": True,
        })
        assert user["localId"] == account["uid"] and user["displayName"] == name
        uids[role], tokens[role] = user["localId"], user["idToken"]
    return {"origin": ORIGIN, "uids": uids, "tokens": tokens}


def gateway(config, role):
    return Gateway({**config, "token": config["tokens"][role]})


def friend(product, actor, body):
    req = Request(product.origin + "/v1/friends", json.dumps(body).encode(), {
        "Content-Type": "application/json", "Authorization": "Bearer " + product.tokens[actor],
    })
    with product.opener.open(req, timeout=30) as response:
        return json.load(response)


def setup(config, run):
    product, users = Product(config), config["uids"]
    team = f"team_release_visualize_{run}"
    channel = {"teamId": team, "conversationId": f"chan_release_visualize_{run}"}
    bot = {"teamId": team, "conversationId": f"direct_release_visualize_{run}"}
    product.send("owner", "", {"action": "create", "teamId": team, "name": "协作空间 " + run})
    for role in ("editor", "reader", "outside"):
        invite = product.send("owner", "", {"action": "invite", "teamId": team, "name": role,
            "requestId": operation(), "role": "member", "maxUses": 1, "ttlSeconds": 3600})
        product.send(role, "", {"action": "join", "code": invite["code"], "requestId": operation()})
    requested = friend(product, "owner", {"action": "request", "requestId": operation(),
        "via": "team", "teamId": team, "uid": users["editor"]})
    accepted = requested if requested["state"] == "friends" else friend(product, "editor", {
        "action": "accept", "otherUid": users["owner"],
    })
    assert accepted["state"] == "friends"
    peer = {"teamId": accepted["teamId"], "conversationId": "friend_chat"}
    return {"run": run, "scopes": {"channel": channel, "bot": bot, "peer": peer},
        "datasets": {"shared": f"viz_records_{run}", "private": f"viz_review_{run}"},
        "botId": f"shared_release_visualize_{run}", "createdFriendship": requested["state"] != "friends"}


def seed_records(config, state):
    properties = {key: {"type": "string"} for key in ("stroke", "note", "secret")}
    schema = {"type": "object", "additionalProperties": False, "properties": properties,
        "required": list(properties)}
    for role, key in (("owner", "shared"), ("editor", "private")):
        dataset = state["datasets"][key]
        api = gateway(config, role)
        api.call("create", dataset=dataset, mutate=True, schema=schema)
        for index, record in enumerate(("line_a", "line_b", "line_c", "hidden")):
            api.call("put", dataset=dataset, mutate=True, record=record, partition="private" if index == 3 else "shared",
                expectedRevision=0, schemaVersion=1, value={"stroke": "", "note": "", "secret": "qa-private-value"})
        print(f"{key} Dataset created with three editable records and one private record", flush=True)


def publish(product, actor, scope, title, html, dataset, alias, mode):
    data = html.encode()
    assert 0 < len(data) < 128 * 1024
    audience = product.card(actor, scope, "audience")
    spec = {"operation": operation(), "audienceDigest": audience["audienceDigest"],
        "package": {"title": title, "htmlBytes": len(data), "assets": [], "parts": [hashlib.sha256(data).hexdigest()]},
        "bindings": [{"kind": "share", "mode": mode, "alias": alias, "dataset": dataset,
            "projection": {"fields": ["stroke", "note"], "partitions": ["shared"]}}]}
    plan = product.card(actor, scope, "publish", stage="prepare", **spec)
    assert plan["status"] == "uploading" and plan["missing"] == [0]
    card = {**scope, "message": plan["message"], "version": plan["version"]}
    product.card(actor, card, "putPart", index=0, data=base64.b64encode(data).decode())
    result = product.card(actor, scope, "publish", stage="commit", **spec)
    assert result["status"] == "published" and result["messageId"] == card["message"]
    assert product.card(actor, scope, "publish", stage="commit", **spec) == result
    return card


def sources(config, state):
    product = Product(config)
    html = "<p>本会话已确认测试数据的可见字段与分区。</p>"
    result = {}
    for name, owner, dataset, alias, mode in (
        ("channel", "owner", "shared", "activity", "edit"),
        ("bot", "editor", "private", "activity", "edit"),
    ):
        result[name] = publish(product, owner, state["scopes"][name], "协作数据授权", html,
            state["datasets"][dataset], alias, mode)
    result["readOnly"] = publish(product, "owner", state["scopes"]["channel"],
        "只读数据授权", html, state["datasets"]["shared"], "activity", "live")
    return result


def wait_for_change(product, actor, card, cursors, schema_version=1):
    for _ in range(6):
        event = product.card(actor, card, "data", alias="activity",
            request={"action": "changes", "wait": True, "cursors": cursors, "schemaVersion": schema_version})
        if event["changed"]:
            return event, time.monotonic()
        cursors = event["cursors"]
    raise AssertionError("No authorized change after six watch requests")


def watch_row(snapshot, record):
    assert snapshot["changed"] and len(snapshot["cursors"]) == 16
    assert snapshot["access"] in {"live", "edit"}
    row, = (r for r in snapshot["data"]["records"] if r["reference"]["record"] == record)
    assert "secret" not in row["value"]
    return row


def contract_probe(config, state):
    product = Product(config)
    dataset = state["datasets"]["shared"]
    scope = state["scopes"]["peer"]
    api = gateway(config, "owner")
    card = publish(product, "owner", scope, "同步接口验收", "<p>Remote Dataset 授权验收</p>",
        dataset, "activity", "edit")
    record = "line_c"
    try:
        snapshot = product.card("editor", card, "data", alias="activity", request={"action": "read", "watch": True})
        assert snapshot["access"] == "edit" and len(snapshot["cursors"]) == 16
        assert "qa-private-value" not in json.dumps(snapshot) and '"hidden"' not in json.dumps(snapshot)
        expect_refusal(lambda: product.card("outside", card, "open"), DENIED)
        row = api.call("latest", dataset=dataset, record=record)
        patch = {"action": "patch", "record": record, "partition": "shared", "schemaVersion": 1,
            "expectedRevision": row["reference"]["revision"], "changes": {"note": "Stage watch " + operation()}}
        nonce = operation()
        with ThreadPoolExecutor(max_workers=1) as workers:
            ticket = workers.submit(wait_for_change, product, "editor", card, snapshot["cursors"])
            time.sleep(0.6)
            committed = product.card("owner", card, "data", alias="activity", operation=nonce, request=patch)
            ack = time.monotonic()
            event, seen = ticket.result(timeout=12)
        assert event["changed"], "Stage watch did not observe the authorized write"
        projected = watch_row(event, record)
        assert projected["value"]["note"] == patch["changes"]["note"]
        assert projected["reference"] == committed["reference"]
        assert product.card("owner", card, "data", alias="activity", operation=nonce, request=patch) == committed
        after = api.call("latest", dataset=dataset, record=record)
        assert after["value"]["note"] == patch["changes"]["note"]
        assert after["reference"]["revision"] == row["reference"]["revision"] + 1
        print(json.dumps({"peerDmDataset": "PASS", "authorization": "PASS", "projection": "PASS",
            "apiAckToAuthorizedSnapshotMs": round(max(0, seen - ack) * 1000), "remoteRevision": after["reference"]["revision"]}))
    finally:
        product.send("owner", "/messages", {"action": "mutate", "operation": "recall", **scope, "generation": 1,
            "messageId": card["message"], "changeId": operation(), "text": ""})
    expect_refusal(lambda: product.card("editor", card, "open"), DENIED)
    print("Retired DM probe card refused after recall", flush=True)


def membership_probe(config, state):
    product = Product(config)
    scope = state["scopes"]["channel"]
    dataset = state["datasets"]["shared"]
    outside = gateway(config, "outside")
    card = None
    admission = None

    def settings(actor, op, **fields):
        return product.send(actor, "/messages", {"action": "channelSettings",
            "teamId": scope["teamId"], "generation": 1,
            "request": {"op": op, "conversationId": scope["conversationId"], **fields}})

    def join():
        preview = settings("outside", "preview", code=code)
        return settings("outside", "join", code=code, requestId=operation(),
            channelGeneration=preview["channel"]["channelGeneration"])["channelGeneration"]

    code = settings("owner", "createInvite", actorChannelGeneration=1, requestId=operation(),
        name="Release QA admission", maxUses=2, ttlSeconds=3600)["code"]
    try:
        admission = join()
        before = admission
        card = publish(product, "owner", scope, "频道授权验收", "<p>Channel membership test</p>",
            dataset, "activity", "live")
        binding = product.card("outside", card, "open")["bindings"][0]
        grant = binding["grant"]
        def read_card():
            return product.card("outside", card, "data", alias="activity", request={"action": "read"})
        def read_grant():
            return outside.call("latest", dataset=dataset, via=grant, record="line_a")

        assert read_card()["access"] == "live"
        assert read_grant()["reference"]["record"] == "line_a"
        assert settings("outside", "leave", channelGeneration=admission)["ok"]
        admission = None
        expect_refusal(read_card, DENIED)
        expect_refusal(read_grant, DENIED)
        admission = join()
        assert admission > before
        expect_refusal(lambda: product.card("outside", card, "open"), DENIED)
        expect_refusal(read_card, DENIED)
        expect_refusal(read_grant, DENIED)
        assert product.card("outside", scope, "checkBatch",
            cards=[{"message": card["message"], "version": card["version"]}])["active"] == [False]
        assert product.card("owner", card, "open")["bindings"][0] == binding
        print(json.dumps({"channelAdmission": "PASS", "teamGeneration": 1, "before": before, "after": admission,
            "oldCardAndDatasetGrant": "denied", "owner": "still authorized"}), flush=True)
    finally:
        try:
            if admission is not None:
                assert settings("outside", "leave", channelGeneration=admission)["ok"]
        finally:
            try:
                if card:
                    product.send("owner", "/messages", {"action": "mutate", "operation": "recall", **scope,
                        "generation": 1, "channelGeneration": 1, "messageId": card["message"], "changeId": operation(), "text": ""})
            finally:
                settings("owner", "revokeInvite", actorChannelGeneration=1, inviteId=hashlib.sha256(code.encode()).hexdigest())


def measure(config, state, result, samples):
    assert 1 <= samples <= 30
    product = Product(config)
    dataset = state["datasets"]["shared"]
    api = gateway(config, "owner")
    cards = {key: result[key]["card"] for key in ("channel", "peer")}
    flows = (
        ("channelToPeer", "channel", "owner", "peer", "editor", "line_a"),
        ("peerToChannel", "peer", "editor", "channel", "owner", "line_b"),
    )
    timings = {flow[0]: [] for flow in flows}
    with ThreadPoolExecutor(max_workers=1) as worker:
        for index in range(samples):
            for label, source, writer, dest, reader, record in flows:
                cursors = product.card(reader, cards[dest], "data", alias="activity",
                    request={"action": "read", "watch": True})["cursors"]
                row = api.call("latest", dataset=dataset, record=record)
                change = worker.submit(wait_for_change, product, reader, cards[dest], cursors)
                time.sleep(0.45)
                note = f"Synchronization sample {state['run']} {label} {index + 1} {operation()}"
                written = product.card(writer, cards[source], "data", alias="activity", operation=operation(), request={
                    "action": "patch", "record": record, "expectedRevision": row["reference"]["revision"],
                    "partition": "shared", "schemaVersion": 1, "changes": {"note": note},
                })
                committed = time.monotonic()
                observed, received = change.result(timeout=18)
                assert observed["changed"], (label, index + 1)
                checked = watch_row(observed, record)
                assert checked["value"]["note"] == note
                assert checked["reference"]["revision"] == written["reference"]["revision"]
                timings[label].append(round(max(0, received - committed) * 1000))
            print(json.dumps({"sample": index + 1, **{key: values[-1] for key, values in timings.items()}}), flush=True)
    def metrics(samples):
        ordered = sorted(samples)
        return {"count": len(ordered), "p50Ms": ordered[math.ceil(len(ordered) * .50) - 1],
            "p95Ms": ordered[math.ceil(len(ordered) * .95) - 1], "maxMs": ordered[-1]}
    print(json.dumps({"transport": "API commit acknowledgment to authorized Dataset snapshot",
        **{key: metrics(values) for key, values in timings.items()}}), flush=True)


def verify(config, state, result):
    product = Product(config)
    channel, peer, bot = [result[scope]["card"] for scope in ("channel", "peer", "bot")]
    read = {"request": {"action": "read", "watch": True}, "alias": "activity"}
    for role, card in (("owner", channel), ("editor", channel), ("reader", channel),
                       ("editor", bot), ("owner", peer), ("editor", peer)):
        html, bindings = fetch_artifact(product, role, card)
        expected = result[next(key for key in ("channel", "peer", "bot") if result[key]["card"] == card)]["sha256"]
        assert hashlib.sha256(html).hexdigest() == expected and bindings
        snapshot = product.card(role, card, "data", **read)
        assert snapshot["access"] == "edit" and len(snapshot["cursors"]) == 16
        assert "qa-private-value" not in json.dumps(snapshot) and '"hidden"' not in json.dumps(snapshot)
    for role, card in (("outside", channel), ("outside", peer), ("owner", bot), ("reader", peer)):
        expect_refusal(lambda: product.card(role, card, "open"), DENIED)
        expect_refusal(lambda: product.card(role, card, "data", **read), DENIED)
    expect_refusal(lambda: product.card("editor", {**channel, **state["scopes"]["bot"]}, "data", **read), DENIED)

    record = "line_b"
    dataset = state["datasets"]["shared"]
    api = gateway(config, "owner")
    original = api.call("latest", dataset=dataset, record=record)
    request = {"action": "patch", "record": record, "partition": "shared",
        "expectedRevision": original["reference"]["revision"], "schemaVersion": 1,
        "changes": {"note": "QA verified " + state["run"]}}
    op = operation()
    read_only = state["sources"]["readOnly"]
    expect_refusal(lambda: product.card("reader", read_only, "data", alias="activity", operation=operation(), request=request), DENIED)
    for change in ({"partition": "private"}, {"changes": {"secret": "blocked"}}):
        expect_refusal(lambda: product.card("editor", channel, "data", alias="activity",
            operation=operation(), request={**request, **change}), DENIED)
    def history(role, card):
        scope = {key: card[key] for key in ("teamId", "conversationId")}
        return product.send(role, "/messages", {"action": "history", "generation": 1, **scope})

    channel_history = history("editor", channel)
    peer_history = history("owner", peer)
    cursors = product.card("owner", peer, "data", **read)["cursors"]
    patch = lambda body, nonce: product.card("editor", channel, "data", alias="activity", operation=nonce, request=body)
    committed = patch(request, op)
    assert patch(request, op) == committed
    expect_refusal(lambda: patch({**request, "changes": {"note": "changed retry"}}, op), {"DATA_CONFLICT"})
    expect_refusal(lambda: product.card("owner", peer, "data", alias="activity", operation=operation(),
        request={**request, "changes": {"note": "stale concurrent edit"}}), {"DATA_CONFLICT"})
    actual = api.call("latest", dataset=dataset, record=record)
    assert actual["value"]["note"] == request["changes"]["note"]
    assert actual["reference"]["revision"] == original["reference"]["revision"] + 1
    changes = product.card("owner", peer, "data", alias="activity",
        request={"action": "changes", "cursors": cursors, "schemaVersion": 1})
    projected = watch_row(changes, record)
    assert projected["reference"] == actual["reference"] and projected["value"]["note"] == actual["value"]["note"]
    assert history("editor", channel) == channel_history
    assert history("owner", peer) == peer_history
    print(json.dumps({"permissions": "PASS", "channelToPeerDm": "committed record observed", "writeReplay": "unchanged revision",
        "conversationMessages": "unchanged", "datasetRevision": actual["reference"]["revision"]}, ensure_ascii=False))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("setup", "seed", "sources", "contract", "verify", "measure", "membership"))
    parser.add_argument("--accounts", type=Path, required=True)
    parser.add_argument("--state", type=Path, required=True)
    parser.add_argument("--run", default="47a8573c")
    parser.add_argument("--artifacts", type=Path)
    parser.add_argument("--samples", type=int, default=30)
    args = parser.parse_args()
    assert re.fullmatch(r"[a-f0-9]{8,12}", args.run)
    config = authenticate(args.accounts)
    if args.action == "setup":
        assert not args.state.exists()
        for role in ROLES:
            gateway(config, role).call("discover", scope={"kind": "mine"})
        state = setup(config, args.run)
        write(args.state, state)
        print(json.dumps(state, ensure_ascii=False))
        return
    state = json.loads(args.state.read_text())
    assert state["run"] == args.run
    if args.action == "seed":
        seed_records(config, state)
    elif args.action == "contract":
        contract_probe(config, state)
    elif args.action == "membership":
        membership_probe(config, state)
    elif args.action == "sources":
        assert "sources" not in state
        state["sources"] = sources(config, state)
        args.state.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
    elif args.action == "measure":
        measure(config, state, json.loads(args.artifacts.read_text()), args.samples)
    else:
        verify(config, state, json.loads(args.artifacts.read_text()))


if __name__ == "__main__":
    main()
