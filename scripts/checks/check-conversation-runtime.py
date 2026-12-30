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
    locked = tomllib.loads((workspace / "Cargo.lock").read_text())["package"]
    # Path dependencies in an active development workspace have no source
    # field. Only remap packages owned by the Harness inventory.
    declared = set(inventory["packages"] + inventory["vendored_packages"])
    owned = {
        item["name"] for item in locked
        if item.get("source", "").startswith(source)
        or ("source" not in item and item["name"] in declared)
    }
    root = tomllib.loads((runtime / "Cargo.toml").read_text())["workspace"]
    mapping = {}
    for folder in root["members"] + root["exclude"] + ["packages/webrtc/core", "packages/webrtc/media"]:
        manifest = runtime / folder / "Cargo.toml"
        if manifest.is_file():
            name = tomllib.loads(manifest.read_text())["package"]["name"]
            if name in owned:
                mapping[name] = manifest.parent
    if owned != set(mapping) or "harness-runtime" not in mapping:
        raise ValueError(f"Missing Harness packages: {sorted((owned | {'harness-runtime'}) - set(mapping))}")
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


def stage_mobile(workspace, runtime):
    """Keep the local patch visible to cargo, Gradle and JNI provenance alike."""
    workspace = workspace.resolve()
    if workspace.is_relative_to(APP) or workspace.is_relative_to(runtime):
        raise ValueError("Use a new directory outside both source trees")
    workspace.mkdir(mode=0o700)
    stage(workspace, runtime)
    # These helpers derive the workspace from their real path. A symlink to
    # scripts/lib would validate the release pin even though Cargo used a patch.
    # Cargo reads member manifests again when Gradle resolves test fixtures
    # and when JNI records its provenance. Keep them with the staged lock.
    members = tomllib.loads((workspace / "Cargo.toml").read_text())["workspace"]["members"]
    directories = {Path(p) for p in ("scripts", "apps/android/native/app")}
    directories.update(Path(p) for p in members)
    for directory in list(directories):
        if directory.is_absolute() or ".." in directory.parts:
            raise ValueError(f"Unexpected workspace member: {directory}")
        directories.update(parent for parent in directory.parents if parent.parts)
    for relative in sorted(directories, key=lambda path: (len(path.parts), path)):
        directory = workspace / relative
        if not directory.is_symlink() or directory.resolve() != APP / relative:
            raise ValueError(f"Unexpected mobile staging path: {directory}")
        directory.unlink()
        directory.mkdir()
        for path in (APP / relative).iterdir():
            if path.name in {".gradle", ".idea", ".kotlin", ".signing", "build"}:
                continue
            if path.name == "Cargo.toml":
                shutil.copyfile(path, directory / path.name)
            elif path.relative_to(APP).as_posix() in {"scripts/lib", "apps/android/native/scripts"}:
                shutil.copytree(path, directory / path.name, ignore=shutil.ignore_patterns("__pycache__"))
            else:
                (directory / path.name).symlink_to(path, target_is_directory=path.is_dir())
    # Reuse verified SDK inputs, with independent Gradle, APK and JNI outputs.
    for relative in ("build/mobileLinuxSdk", "app/build/mobileLinuxNative", "app/build/mobileLinuxRootfs"):
        path = Path("apps/android/native") / relative
        source = APP / path
        if source.is_dir():
            (workspace / path).parent.mkdir(exist_ok=True, parents=True)
            (workspace / path).symlink_to(source, target_is_directory=True)
    # Direct Debug must be signed with the installed QA identity. Never
    # expose the release signing directory or duplicate the debug key.
    debug_key = Path("apps/android/native/.signing/lingxi-5e4b2-debug.keystore")
    if (APP / debug_key).is_file():
        (workspace / debug_key.parent).mkdir(mode=0o700)
        (workspace / debug_key).symlink_to(APP / debug_key)
    resolved = resolve_runtime(workspace)
    if not resolved["development"] or Path(resolved["root"]) != runtime:
        raise ValueError("Mobile workspace did not resolve the requested Runtime")
    print(f"Staged local Runtime at {workspace}. Native bindings are generated in the App source tree.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--local-runtime", type=Path, help="Use the specified local Harness checkout for development only")
    parser.add_argument("--mobile-workspace", type=Path, help="Prepare a new local mobile build directory and exit")
    parser.add_argument("--data", type=Path, default=APP.parent / "lingxi-data")
    parser.add_argument("--compile", action="store_true", help="Also run cargo check on the desktop and both mobile hosts")
    args = parser.parse_args()
    os.environ["CARGO_NET_OFFLINE"] = "true"
    if args.mobile_workspace:
        if not args.local_runtime or args.compile:
            parser.error("--mobile-workspace requires --local-runtime and cannot be combined with --compile")
        stage_mobile(args.mobile_workspace, args.local_runtime.resolve())
        return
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
