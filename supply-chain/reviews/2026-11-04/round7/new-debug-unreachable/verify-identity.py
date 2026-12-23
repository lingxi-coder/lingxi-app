#!/usr/bin/env python3
"""Compare official index/archive, locked checksums, cached source, and upstream commit."""

import argparse
import hashlib
import io
import json
import tarfile
import tomllib
import urllib.request
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--lock", type=Path, required=True)
args = parser.parse_args()

REGISTRY = Path.home() / ".cargo/registry"
CACHE = REGISTRY / "cache/index.crates.io-1949cf8c6b5b557f"
SOURCE = REGISTRY / "src/index.crates.io-1949cf8c6b5b557f"


def get(url):
    request = urllib.request.Request(url, headers={"User-Agent": "lingxi-source-review/1.0"})
    with urllib.request.urlopen(request, timeout=30) as response:
        return response.read()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def index_path(name):
    return f"{name[:2]}/{name[2:4]}/{name}"


locked = tomllib.loads(args.lock.read_text())["package"]
result = {"packages": {}}
for name, version in [("new_debug_unreachable", "1.0.6"), ("string_cache", "0.8.9"), ("futf", "0.1.5")]:
    key = f"{name}-{version}"
    entries = [p for p in locked if p["name"] == name and p["version"] == version]
    assert len(entries) == 1
    index_url = f"https://index.crates.io/{index_path(name)}"
    index = [json.loads(line) for line in get(index_url).splitlines()]
    exact = [entry for entry in index if entry["vers"] == version]
    assert len(exact) == 1
    url = f"https://static.crates.io/crates/{name}/{key}.crate"
    archive = get(url)
    checksum = sha(archive)
    assert checksum == entries[0]["checksum"] == exact[0]["cksum"]
    assert archive == (CACHE / f"{key}.crate").read_bytes()
    members = {}
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as tar:
        for member in tar.getmembers():
            if member.isdir():
                continue
            assert member.isfile() and member.name.startswith(key + "/")
            relative = member.name[len(key) + 1:]
            assert ".." not in Path(relative).parts
            contents = tar.extractfile(member).read()
            assert contents == (SOURCE / key / relative).read_bytes(), relative
            members[relative] = sha(contents)
    cached_files = {str(p.relative_to(SOURCE / key)) for p in (SOURCE / key).rglob("*") if p.is_file()}
    assert cached_files == set(members) | {".cargo-ok"}
    result["packages"][key] = {
        "index_url": index_url,
        "archive_url": url,
        "index_checksum": exact[0]["cksum"],
        "lock_checksum": entries[0]["checksum"],
        "archive_checksum": checksum,
        "yanked": exact[0]["yanked"],
        "cache_archive_equal": True,
        "cache_extracted_files_equal": True,
        "files_sha256": dict(sorted(members.items())),
    }

key = "new_debug_unreachable-1.0.6"
source = SOURCE / key
vcs = json.loads((source / ".cargo_vcs_info.json").read_text())
commit = vcs["git"]["sha1"]
assert commit == "4b3fa6e0b6d728ed2018690e087a440dd29e7d06"
api = f"https://api.github.com/repos/mbrubeck/rust-debug-unreachable/commits/{commit}"
commit_object = json.loads(get(api))
assert commit_object["sha"] == commit
upstream = {}
for relative in [".gitignore", ".travis.yml", "Cargo.toml", "LICENSE-MIT", "README.md", "examples/simple.rs", "src/lib.rs", "tests/check.rs"]:
    url = f"https://raw.githubusercontent.com/mbrubeck/rust-debug-unreachable/{commit}/{relative}"
    data = get(url)
    packaged_name = "Cargo.toml.orig" if relative == "Cargo.toml" else relative
    assert data == (source / packaged_name).read_bytes(), relative
    upstream[relative] = sha(data)
result["upstream"] = {"commit": commit, "commit_api": api, "tree": commit_object["commit"]["tree"]["sha"], "matched_files_sha256": upstream}
print(json.dumps(result, indent=2, sort_keys=True))
