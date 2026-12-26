#!/usr/bin/env python3
"""Verify that the App, Data and Runtime agree on the conversation tool contract.

--local-runtime builds a disposable Cargo workspace so a coordinated change
can be checked before the new immutable Harness revision is published.
The application manifest, lock and developer config are never rewritten.
"""

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import tomllib

APP = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(APP / "scripts/lib"))
from runtime_source import resolve_runtime


def stage(workspace, runtime):
    for path in APP.iterdir():
        if path.name not in {".git", ".cargo", "target", "Cargo.lock", "Cargo.toml"}:
            (workspace / path.name).symlink_to(path, target_is_directory=path.is_dir())
    for name in ("Cargo.lock", "Cargo.toml"):
        shutil.copyfile(APP / name, workspace / name)
    inventory = json.loads((APP / "scripts/lib/harness-runtime-packages.json").read_text())
    # Resolve the entire locked set, including vendored platform-specific libraries.
    source = "git+" + inventory["repository"] + "?"
    locked = tomllib.loads((APP / "Cargo.lock").read_text())["package"]
    owned = {item["name"] for item in locked if item.get("source", "").startswith(source)}
    root = tomllib.loads((runtime / "Cargo.toml").read_text())["workspace"]
    mapping = {}
    for folder in root["members"] + root["exclude"] + ["packages/webrtc/core", "packages/webrtc/media"]:
        manifest = runtime / folder / "Cargo.toml"
        if manifest.is_file():
            name = tomllib.loads(manifest.read_text())["package"]["name"]
            if name in owned:
                mapping[name] = manifest.parent
    if owned != set(mapping):
        raise ValueError(f"Missing Harness packages: {sorted(owned - set(mapping))}")
    config = [f'[patch."{inventory["repository"]}"]']
    for name, path in sorted(mapping.items()):
        config.append(f'{name} = {{ path = {json.dumps(str(path), ensure_ascii=False)} }}')
    (workspace / ".cargo").mkdir()
    (workspace / ".cargo/config.toml").write_text("\n".join(config) + "\n")
    subprocess.run(["cargo", "metadata", "--format-version=1", "--all-features"],
                   cwd=workspace, stdout=subprocess.DEVNULL, check=True)
    resolved = tomllib.loads((workspace / "Cargo.lock").read_text())["package"]
    if any(item.get("source", "").startswith(source) for item in resolved):
        raise ValueError("Both Git and local Harness sources are present")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--local-runtime", type=Path, help="Use the specified local Harness checkout for development only")
    parser.add_argument("--data", type=Path, default=APP.parent / "lingxi-data")
    parser.add_argument("--compile", action="store_true", help="Also run cargo check on the desktop and both mobile hosts")
    args = parser.parse_args()
    os.environ["CARGO_NET_OFFLINE"] = "true"
    with tempfile.TemporaryDirectory(prefix="lingxi-data-check-") as directory:
        workspace = APP
        if args.local_runtime:
            workspace = Path(directory)
            stage(workspace, args.local_runtime.resolve())
        source = resolve_runtime(workspace)
        runtime = Path(source["root"])
        if args.local_runtime:
            if not source["development"] or runtime != args.local_runtime.resolve():
                raise ValueError("Expected the requested development checkout")
        elif source["development"]:
            raise ValueError("The release check needs the locked Git revision")
        data = json.loads((args.data / "contract/agent-tools.json").read_text())
        if "TeamDataset" not in data["tools"]:
            raise ValueError("Missing the TeamDataset contract")
        for file in (APP / "packages/teams/agent-tools.json", runtime / "crates/tools/data/vectors/agent-tools.json"):
            if json.loads(file.read_text()) != data:
                raise ValueError(f"Data contract out of sync: {file}")
        print("Verified TeamDataset contract in App, Data and", runtime, flush=True)
        if args.compile:
            env = {**os.environ, "CARGO_PROFILE_DEV_DEBUG": "0", "CARGO_INCREMENTAL": "0"}
            subprocess.run(["cargo", "check", "--locked", "-j", "2", "-p", "android-aar",
                            "-p", "ios-framework", "-p", "bridge-server"],
                           cwd=workspace, env=env, check=True)


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as error:
        sys.exit(error.stderr or f"Command failed: {error.cmd}")
    except (OSError, ValueError, KeyError) as error:
        sys.exit(f"Conversation runtime check failed: {error}")
