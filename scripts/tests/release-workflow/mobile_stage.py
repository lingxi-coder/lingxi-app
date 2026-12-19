#!/usr/bin/env python3
"""Prepare and independently verify the native Stage Release report test."""

import argparse
from contextlib import ExitStack
import json
from pathlib import Path
import re
import secrets

from providers import Gateway
from stage_accounts import write
from stage_visualize import publish, token_config
from workflow import Product


def fixtures(attempt):
    assert re.fullmatch(r"[0-9a-f]{12}", attempt)
    return {
        "teamId": "team_mobile_" + attempt,
        "conversationId": "chan_mobile_" + attempt,
        "dataset": "data_mobile_" + attempt,
    }


def setup(config, attempt, file):
    ids = fixtures(attempt)
    product, datasets = Product(config), Gateway(config)
    team = {"teamId": ids["teamId"]}
    scope = {**team, "conversationId": ids["conversationId"]}
    dataset = ids["dataset"]
    fields = {"review_status": {"type": "string"}, "review_note": {"type": "string"}}
    with ExitStack() as cleanup:
        product.send("owner", "", {"action": "create", **team, "name": "Stage Mobile Release"})
        cleanup.callback(product.send, "owner", "", {"action": "delete", **team})
        invite = product.send("owner", "", {"action": "invite", **team, "name": "Mobile report viewer",
            "requestId": secrets.token_hex(16), "role": "member", "maxUses": 1, "ttlSeconds": 3600})
        product.send("editor", "", {"action": "join", "code": invite["code"], "requestId": secrets.token_hex(16)})
        product.send("owner", "/messages", {"action": "create", **scope, "generation": 1, "kind": "channel",
                    "title": "Mobile reports", "participantUids": [config["uids"]["owner"], config["uids"]["editor"]]})
        datasets.call("create", mutate=True, dataset=dataset, schema={
            "type": "object", "additionalProperties": False, "properties": fields, "required": list(fields),
        })
        cleanup.callback(datasets.call, "delete", mutate=True, dataset=dataset)
        datasets.call("put", mutate=True, dataset=dataset, schemaVersion=1, record="order_7",
                      expectedRevision=0, partition="west", value={"review_status": "open", "review_note": ""})
        form = (Path(__file__).parent / "report.html").read_text()
        form = re.sub(r'<button id="review-postgres"[^\n]+\n', "", form)
        form = re.sub(r"  bindReview\('#review-postgres'[^\n]+\n", "", form)
        bindings = [{"kind": "share", "alias": "reviewDataset", "dataset": dataset, "mode": "edit"}]
        card = publish(product, scope, form, bindings)
        write(file, {"attempt": attempt, **card})
        cleanup.pop_all()
    print("Stage channel, stored Dataset, and interactive report created")


def verify(config, file, note):
    ids = fixtures(json.loads(file.read_text())["attempt"])
    actual = Gateway(config).call("latest", dataset=ids["dataset"], record="order_7")
    assert actual["reference"]["revision"] == 2, actual["reference"]
    assert actual["value"] == {"review_status": "accepted", "review_note": note}
    print("Exactly one approved UI write persisted to the Stage Dataset")


def cleanup(config, file):
    ids = fixtures(json.loads(file.read_text())["attempt"])
    try:
        Gateway(config).call("delete", mutate=True, dataset=ids["dataset"])
    finally:
        Product(config).send("owner", "", {"action": "delete", "teamId": ids["teamId"]})
    file.unlink()
    print("Stage channel and Dataset removed")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("setup", "verify", "cleanup"))
    parser.add_argument("--accounts", required=True, type=Path)
    parser.add_argument("--receipt", required=True, type=Path)
    parser.add_argument("--attempt")
    parser.add_argument("--expected-note", default="iphone-release-reviewed")
    options = parser.parse_args()
    accounts = json.loads(options.accounts.read_text())
    config = token_config(accounts, f'https://lx-release-qa-{accounts["run"]}.web.app')
    if options.action == "setup":
        assert options.attempt and not options.receipt.exists()
        setup(config, options.attempt, options.receipt)
    elif options.action == "verify":
        verify(config, options.receipt, options.expected_note)
    else:
        cleanup(config, options.receipt)


if __name__ == "__main__":
    main()
