#!/usr/bin/env python3
"""Create or remove disposable, email-verified accounts in the product Stage project."""

import argparse
import json
import os
import re
import secrets
import subprocess
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request

from providers import NoRedirect, build_opener

PROJECT = "lxi-data-https-stg-261119-e3d7"
API = "https://identitytoolkit.googleapis.com/v1/"
ROLES = ("owner", "editor", "reader", "outside")


def send(url, headers, data):
    req = Request(url, json.dumps(data).encode(), {"Content-Type": "application/json", **headers})
    try:
        with build_opener(NoRedirect()).open(req, timeout=30) as reply:
            return json.load(reply)
    except HTTPError as exc:
        raise RuntimeError(f"Isolated Stage Auth returned {exc.code}") from None


def admin():
    token = subprocess.check_output(["gcloud", "auth", "print-access-token", "--project=" + PROJECT], text=True, timeout=25).strip()
    headers = {"Authorization": "Bearer " + token, "x-goog-user-project": PROJECT}
    return lambda action, body: send(API + "projects/" + PROJECT + "/accounts" + action, headers, body)


def write(path, data):
    with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as file:
        json.dump(data, file, indent=2)


def create(config, output, run):
    if not re.fullmatch(r"[a-f0-9]{7,12}", run):
        raise ValueError("Expected a QA run slug")
    if config["projectId"] != PROJECT or output.exists():
        raise ValueError("Expected Stage Firebase app and new account receipt")
    call = admin()
    accounts = {}
    try:
        for role in ROLES:
            uid = f"release_qa_{run}_{role}"
            email = f"lingxi-release-{run}-{role}@example.test"
            password = secrets.token_urlsafe(24)
            call("", {"localId": uid, "email": email, "password": password, "emailVerified": True, "displayName": f"QA {role}"})
            accounts[role] = {"uid": uid, "email": email, "password": password}
        sign_in = API + "accounts:signInWithPassword?key=" + config["apiKey"]
        for account in accounts.values():
            reply = send(sign_in, {}, {key: account[key] for key in ("email", "password")} | {"returnSecureToken": True})
            if reply["localId"] != account["uid"]:
                raise RuntimeError("Stage identity mismatch")
            account["token"] = reply["idToken"]
        write(output, {"project": PROJECT, "run": run, "apiKey": config["apiKey"], "accounts": accounts})
    except BaseException:
        for account in reversed(list(accounts.values())):
            call(":delete", {"localId": account["uid"]})
        raise


def delete(path):
    config = json.loads(path.read_text())
    if config["project"] != PROJECT or not re.fullmatch(r"[a-f0-9]{7,12}", config["run"]):
        raise ValueError("Expected this run's Stage account receipt")
    call = admin()
    for role, account in config["accounts"].items():
        if role not in ROLES or account["uid"] != f"release_qa_{config['run']}_{role}":
            raise ValueError("Expected a disposable Stage account")
        call(":delete", {"localId": account["uid"]})


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--receipt", type=Path, required=True)
    parser.add_argument("--firebase", type=Path)
    parser.add_argument("--run")
    parser.add_argument("--delete", action="store_true")
    args = parser.parse_args()
    if args.delete:
        delete(args.receipt)
    else:
        if not args.firebase or not args.run:
            parser.error("account creation requires --firebase and --run")
        create(json.loads(args.firebase.read_text()), args.receipt, args.run)
    print(f"{PROJECT}: {len(ROLES)} QA accounts {'removed' if args.delete else 'created'}")


if __name__ == "__main__":
    main()
