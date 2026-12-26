#!/usr/bin/env python3
"""Exit zero only for a verified diff confined to native mobile UI sources."""
import json
import os
import re
import subprocess
import sys

from classify_client_changes import git


# Limit exemptions to native UI trees. Keep bridge code, generated bindings,
# build inputs, manifests and resources on the normal desktop packaging path.
UI_PATH = re.compile(
    rb"apps/(?:ios/native/Sources/"
    rb"(?:Components|Conversation|Drawer|Onboarding|Settings|Tabs|Theme)/[a-zA-Z0-9_+/-]+\.swift"
    rb"|android/native/app/src/main/java/com/lingxi/code/"
    rb"(?:(?:components|conversation|drawer|onboarding|settings|tabs|theme)/[a-zA-Z0-9_/-]+"
    rb"|RootScreen|AdaptiveConversationDrawer)\.kt)"
)


def mobile_diff(before, after):
    # Count both sides of a rename. No pagination, filename quoting or line splitting.
    changed = git("diff", "--no-ext-diff", "--no-textconv", "--no-renames",
                  "--name-only", "-z", before, after, "--")
    return changed.endswith(b"\0") and all(UI_PATH.fullmatch(path) for path in changed[:-1].split(b"\0"))


def sha(value):
    if not isinstance(value, str) or not re.fullmatch("[a-f0-9]{40}", value) or value == "0" * 40:
        raise ValueError("missing commit")
    return value


def mobile_only():
    name = os.environ["GITHUB_EVENT_NAME"]
    if name not in ("push", "pull_request"):
        return False
    with open(os.environ["GITHUB_EVENT_PATH"], encoding="utf-8") as source:
        event = json.load(source)
    checkout = sha(os.environ["GITHUB_SHA"])
    if git("rev-parse", "--is-shallow-repository").strip() != b"false":
        return False
    if git("rev-parse", "HEAD").strip() != checkout.encode():
        return False
    if name == "push":
        if event["ref"] != "refs/heads/main" or event["ref"] != os.environ["GITHUB_REF"]:
            return False
        before = sha(event["before"])
        if sha(event["after"]) != checkout:
            return False
        git("merge-base", "--is-ancestor", before, checkout)
        return mobile_diff(before, checkout)

    # Verify the synthetic merge being built as well as the PR's own diff.
    base = sha(event["pull_request"]["base"]["sha"])
    head = sha(event["pull_request"]["head"]["sha"])
    parents = git("rev-list", "--parents", "-n", "1", checkout).split()
    if parents != [checkout.encode(), base.encode(), head.encode()]:
        return False
    ancestor = sha(git("merge-base", "--all", base, head).decode().strip())
    return mobile_diff(base, checkout) and mobile_diff(ancestor, head)


if __name__ == "__main__":
    try:
        skip = mobile_only()
    except (KeyError, OSError, TypeError, ValueError, subprocess.SubprocessError):
        skip = False
    print("Native mobile UI changes only." if skip else "Run desktop packages.")
    sys.exit(0 if skip else 1)
