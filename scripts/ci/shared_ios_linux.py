#!/usr/bin/env python3
"""Transfer only the verified iOS native support and installed rootfs resources."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile

from shared_ios_ffi import NATIVE, provenance, sha256

SDK = Path("build/mobile-linux-sdk")
STAGE = Path("build/linux-runtime/openminis")
FRAMEWORK = "MobileLinuxNativeSupport.xcframework"
# The locked SDK verifier checks the framework, licenses and provenance.
# The application consumes the zip, never the expanded filesystem or build cache.
MEMBERS = (
    SDK / FRAMEWORK, SDK / "native-support-manifest.json", SDK / "sdk-source.json",
    SDK / "licenses", SDK / "source-provenance",
    STAGE / "manifest.json", STAGE / "resources/alpine-rootfs.zip",
    STAGE / "resources/RootfsPatch.bundle", STAGE / "resources/default_mount",
    STAGE / "resources/libvdso.so.elf",
)


def fingerprint(archive: Path) -> str:
    device = subprocess.check_output(
        ["xcrun", "--sdk", "iphoneos", "--show-sdk-build-version"], text=True
    ).strip()
    metadata = json.dumps([provenance(), device, sha256(archive)], sort_keys=True)
    return hashlib.sha256(metadata.encode()).hexdigest()


def checked_member(member: tarfile.TarInfo) -> tarfile.TarInfo:
    path = Path(member.name)
    if (".." in path.parts or not any(path.is_relative_to(root) for root in MEMBERS)
            or not (member.isfile() or member.isdir())):
        raise ValueError(f"unexpected native runtime artifact member: {member.name}")
    return member


def publish(native: Path, archive: Path) -> str:
    with tarfile.open(archive, "x") as output:
        for member in MEMBERS:
            source = native / member
            if source.resolve() != source:
                raise ValueError(f"linked native runtime source: {source}")
            output.add(source, arcname=str(member), filter=checked_member)
    return fingerprint(archive)


def restore(native: Path, archive: Path, expected: str) -> None:
    if fingerprint(archive) != expected:
        raise ValueError("iOS runtime or build inputs differ from the producer")
    framework = native / "Frameworks" / FRAMEWORK
    for output in (native / SDK, native / STAGE, framework):
        if output.exists() or output.resolve() != output:
            raise ValueError(f"refusing to merge into existing or linked output: {output}")
    with tarfile.open(archive, "r:") as source:
        members = [checked_member(member) for member in source]
        if not set(MEMBERS).issubset({Path(member.name) for member in members}):
            raise ValueError("missing iOS runtime member")
        source.extractall(native, members=members, filter="data")
    shutil.copytree(native / SDK / FRAMEWORK, framework)


if __name__ == "__main__":
    path = Path(os.environ["RUNNER_TEMP"]).resolve() / "ios-linux.tar"
    if sys.argv[1:] == ["publish"]:
        print(f"digest={publish(NATIVE, path)}")
    elif sys.argv[1:] == ["restore"]:
        restore(NATIVE, path, os.environ["IOS_LINUX_DIGEST"])
    else:
        raise SystemExit("expected publish or restore")
