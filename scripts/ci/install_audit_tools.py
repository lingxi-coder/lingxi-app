#!/usr/bin/env python3
"""Install pinned audit tools on a cold runner or verify a restored tool cache."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess


# cargo-deny 0.19 includes the parser for CVSS 4.0 advisories.
TOOLS = {"cargo-deny": "0.19.8", "cargo-audit": "0.22.2", "cargo-vet": "0.10.5"}


def provision(root: Path, require_cached: bool) -> Path:
    directory = root / "bin"
    manifest = directory / "checksums.json"
    if not require_cached:
        for name, version in TOOLS.items():
            subprocess.run(["cargo", "install", name, "--locked", "--version", f"={version}", "--root", str(root)], check=True)

    # Keep the PATH entry restricted to the three tools. Verify all bytes before
    # executing any restored program. Only main publishes this cache.
    files = set(directory.iterdir())
    expected = {directory / name for name in TOOLS}
    if require_cached:
        expected.add(manifest)
    if directory.is_symlink() or files != expected or any(path.is_symlink() or not path.is_file() for path in files):
        raise RuntimeError("Unexpected audit tool cache layout")
    digests = {}
    for name in TOOLS:
        with (directory / name).open("rb") as binary:
            digest = hashlib.sha256()
            while chunk := binary.read(1024 * 1024):
                digest.update(chunk)
            digests[name] = digest.hexdigest()
    if require_cached and json.loads(manifest.read_text()) != digests:
        raise RuntimeError("Corrupt audit tool cache")

    for name, version in TOOLS.items():
        output = subprocess.check_output([str(directory / name), "--version"], text=True).strip()
        if output.split()[-1:] != [version]:
            raise RuntimeError(f"Expected {name} {version}")
        print(f"{name} {version} verified")
    if not require_cached:
        manifest.write_text(json.dumps(digests, sort_keys=True))
    return directory


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--require-cached", action="store_true")
    options = parser.parse_args()
    tools = provision(Path(os.environ["RUNNER_TEMP"]) / "audit-tools", options.require_cached)
    with Path(os.environ["GITHUB_PATH"]).open("a") as target:
        print(tools, file=target)
