#!/usr/bin/env python3
"""Share the validated ARM64 simulator slice and bindings within one CI run."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

from reclaim_ios_ci_build_space import FFI_ARCHIVE, validate_framework


ROOT = Path(__file__).resolve().parents[2]
NATIVE = ROOT / "apps/ios/native"


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def provenance() -> dict:
    def output(*command):
        return subprocess.check_output(command, cwd=ROOT, text=True).strip()

    commit = output("git", "rev-parse", "HEAD")
    if commit != os.environ["GITHUB_SHA"]:
        raise ValueError("the iOS checkout does not match this workflow")
    return {
        "run": os.environ["GITHUB_RUN_ID"],
        "commit": commit,
        "rust": output("rustc", "-Vv"),
        "xcode": output("xcodebuild", "-version"),
        "simulator": output("xcrun", "--sdk", "iphonesimulator", "--show-sdk-build-version"),
        "cargo": sha256(ROOT / "Cargo.lock"),
        "gstreamer": sha256(ROOT / "scripts/ci/gstreamer-sdk-lock.json"),
        "profile": os.environ.get("LINGXI_FFI_PROFILE", "release"),
    }


def fingerprint(root: Path) -> tuple[str, Path]:
    generated = root / "Generated"
    framework = root / "Frameworks/LingxiCodeFFI.xcframework"
    files = {}
    for directory in (generated, framework):
        if not directory.is_dir() or directory.resolve() != directory:
            raise ValueError(f"missing or linked iOS output: {directory}")
        for path in directory.rglob("*"):
            if path.is_symlink() or path.name.startswith("."):
                raise ValueError(f"unexpected iOS artifact member: {path}")
            if path.is_file():
                files[str(path.relative_to(root))] = sha256(path)
    if not (generated / "module.modulemap").is_file() or not any(generated.glob("*.swift")):
        raise ValueError("missing generated Swift bindings")
    slices = validate_framework(framework, simulator_only=True)
    if len(slices) != 1 or slices[0][2] != ("arm64",):
        raise ValueError("expected only an ARM64 iOS simulator slice")
    metadata = json.dumps([provenance(), files], sort_keys=True).encode()
    return hashlib.sha256(metadata).hexdigest(), framework / slices[0][0] / FFI_ARCHIVE


def restore(root: Path, expected: str, destination: Path) -> Path:
    actual, archive = fingerprint(root)
    if actual != expected:
        raise ValueError("shared iOS files or build inputs differ from the producer")
    # Never merge old generated files or replace an existing output directory.
    shutil.copytree(root / "Generated", destination)
    return archive


if __name__ == "__main__":
    if sys.argv[1:] == ["publish"]:
        print(f"digest={fingerprint(NATIVE)[0]}")
    elif len(sys.argv) == 3 and sys.argv[1] == "restore":
        source = Path(os.environ["RUNNER_TEMP"]).resolve() / "ios-ffi"
        print(restore(source, os.environ["IOS_SHARED_FFI_DIGEST"], Path(sys.argv[2])))
    else:
        raise SystemExit("expected publish or restore <generated-directory>")
