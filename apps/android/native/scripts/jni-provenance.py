#!/usr/bin/env python3
"""Record stripped JNI bytes and verify the selected Cargo source before packaging."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "scripts/lib"))
from runtime_source import resolve_runtime


def runtime_identity():
    runtime = resolve_runtime()
    identity = {key: runtime[key] for key in ("revision", "source", "development")}
    # A path patch still has the manifest's Git pin. Identify its actual
    # checkout too, and never accept a path patch for a public release.
    if runtime["development"]:
        identity["head"] = subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=runtime["root"], text=True,
        ).strip()
    return identity


def check_policy(args, runtime):
    if args.direct_qa:
        if args.variant != "direct" or args.profile != "debug" or os.environ.get("CI") or os.environ.get("GITHUB_ACTIONS"):
            raise ValueError("development JNI opt-in is only for local Direct QA")
    elif args.build_type == "release" and (args.profile != "release" or runtime["development"]):
        raise ValueError("Release requires release JNI from the pinned Runtime")


def process(args):
    runtime = runtime_identity()
    if args.action == "snapshot":
        print(json.dumps(runtime))
        return
    if args.action == "record":
        if json.loads(args.snapshot) != runtime:
            raise ValueError("Runtime changed while building JNI")
    else:
        check_policy(args, runtime)

    abis = args.abis.split(",")
    if len(set(abis)) != len(abis) or not set(abis) <= {"arm64-v8a", "x86_64"}:
        raise ValueError("unexpected or duplicate Android ABI")
    for abi in abis:
        directory = args.jni_root / abi
        library = directory / "libandroid_aar.so"
        manifest = directory / "jni-provenance.json"
        if directory.is_symlink() or library.is_symlink() or manifest.is_symlink():
            raise ValueError(f"symlink in JNI inputs for {abi}")
        digest = hashlib.sha256()
        with library.open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(chunk)
        expected = {
            "variant": args.variant,
            "abi": abi,
            "cargo_profile": "dev" if args.profile == "debug" else "release",
            "runtime": runtime,
            "sha256": digest.hexdigest(),
        }
        if args.action == "record":
            manifest.write_text(json.dumps(expected, indent=2) + "\n")
        elif json.loads(manifest.read_text()) != expected:
            raise ValueError(f"JNI provenance mismatch for {args.variant}/{args.profile}/{abi}. Rebuild with build-jni.sh")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("snapshot")
    record = actions.add_parser("record")
    record.add_argument("--snapshot", required=True)
    verify = actions.add_parser("verify")
    verify.add_argument("--build-type", choices=("debug", "release"), required=True)
    verify.add_argument("--direct-qa", action="store_true")
    for command in (record, verify):
        command.add_argument("--variant", choices=("play", "direct"), required=True)
        command.add_argument("--profile", choices=("debug", "release"), required=True)
        command.add_argument("--jni-root", type=Path, required=True)
        command.add_argument("--abis", required=True)
    try:
        process(parser.parse_args())
    except (KeyError, ValueError, OSError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"jni-provenance: {error}\n")


if __name__ == "__main__":
    main()
