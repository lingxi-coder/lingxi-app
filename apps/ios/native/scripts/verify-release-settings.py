#!/usr/bin/env python3
"""Validate the selected public iOS target using resolved Xcode settings."""
import os
from pathlib import Path
import plistlib
import shlex
import sys

PRODUCTS = {
    "StoreRelease": ("com.lingxi.code", "LINGXI_STORE"),
    "FullRelease": ("com.lingxi.code.full", "LINGXI_FULL"),
}
ORIGIN = "https://lingxios.net"


def verify(settings, firebase):
    app, flag = PRODUCTS[settings["CONFIGURATION"]]
    if settings["PRODUCT_BUNDLE_IDENTIFIER"] != app or firebase.get("BUNDLE_ID") != app:
        raise ValueError("wrong public application ID")
    if firebase.get("PROJECT_ID") != "lingxi-5e4b2":
        raise ValueError("public application requires production Firebase")
    if settings.get("LINGXI_TEAMS_API_ORIGIN", "").rstrip("/") not in ("", ORIGIN):
        raise ValueError("wrong Teams origin")
    if settings["LINGXI_DATASET_BROWSER_ORIGIN"].rstrip("/") != ORIGIN:
        raise ValueError("wrong dataset browser origin")
    if settings["LINGXI_DEEP_LINK_SCHEME"] != "lingxi" or settings["APS_ENVIRONMENT"] != "production":
        raise ValueError("wrong deep link or notification environment")
    if settings["LINGXI_SOCIAL_LOGIN_ENABLED"] not in ("YES", "NO"):
        raise ValueError("invalid paired social login setting")
    conditions = set(settings["SWIFT_ACTIVE_COMPILATION_CONDITIONS"].split())
    flags = shlex.split(settings.get("OTHER_SWIFT_FLAGS", ""))
    conditions.update(arg[2:] if arg.startswith("-D") else arg for arg in flags)
    forbidden = {"DEBUG", "LINGXI_INTERNAL_FEATURES", "LINGXI_FULL", "LINGXI_STORE"} - {flag}
    if flag not in conditions or conditions & forbidden:
        raise ValueError("wrong public Swift compilation conditions")
    expected = Path(settings["DERIVED_FILE_DIR"]) / "LingxiPublicInfo.plist"
    if Path(settings["INFOPLIST_FILE"]) != expected:
        raise ValueError("public build requires the restricted Info.plist")


if __name__ == "__main__":
    try:
        if os.environ["CONFIGURATION"] in PRODUCTS:
            verify(os.environ, plistlib.loads(Path(sys.argv[1]).read_bytes()))
    except (ValueError, KeyError, IndexError, OSError, plistlib.InvalidFileException) as exc:
        sys.exit(f"error: blocked iOS release settings ({exc})")
