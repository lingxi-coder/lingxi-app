#!/usr/bin/env python3
"""Exercise the actual locked string_cache in a debug-assertions build only."""

import argparse
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import tomllib


def run(*args, cwd, env):
    print("+", " ".join(args), flush=True)
    subprocess.run(args, cwd=cwd, env=env, check=True)


parser = argparse.ArgumentParser()
parser.add_argument("--lock", type=Path, required=True, help="App Cargo.lock used to seed exact dependency versions")
args = parser.parse_args()
original = tomllib.loads(args.lock.read_text())["package"]
original_keys = {(p["name"], p["version"], p.get("source"), p.get("checksum")) for p in original}

with tempfile.TemporaryDirectory(prefix="round7-string-cache-debug-") as temp:
    root = Path(temp)
    (root / "src").mkdir()
    (root / "Cargo.toml").write_text('''[package]
name = "round7-string-cache-debug-probe"
version = "0.0.0"
edition = "2021"

[dependencies]
string_cache = "=0.8.9"

[workspace]
''')
    (root / "src" / "main.rs").write_text(r'''use std::panic::{catch_unwind, AssertUnwindSafe};
use string_cache::DefaultAtom;

fn main() {
    assert!(cfg!(debug_assertions), "never run this probe with debug assertions disabled");
    assert!(cfg!(target_endian = "little"), "this example assumes little endian");
    let normal = DefaultAtom::from("okay");
    assert!(normal.is_inline());
    assert_eq!(&*normal, "okay");
    let _ = normal.get_hash();
    println!("normal inline atom and get_hash: ok");

    // This constructor is public and safe, but its undocumented input invariant is violated.
    let invalid = DefaultAtom::pack_inline(2, 0);
    assert_eq!(invalid.unsafe_data() & 3, 3);
    assert!(!invalid.is_dynamic() && !invalid.is_inline() && !invalid.is_static());
    std::panic::set_hook(Box::new(|_| {}));
    let trapped = catch_unwind(AssertUnwindSafe(|| invalid.get_hash()));
    assert!(trapped.is_err());
    println!("safe pack_inline(2, 0): invalid tag 3; get_hash panicked in debug");
    println!("release behavior was not executed");
}
''')
    env = dict(os.environ, CARGO_INCREMENTAL="0", CARGO_PROFILE_DEV_DEBUG="0", CARGO_BUILD_JOBS="1")
    shutil.copyfile(args.lock, root / "Cargo.lock")
    print("+ cargo +1.94.0 metadata --offline --format-version 1", flush=True)
    subprocess.run(["cargo", "+1.94.0", "metadata", "--offline", "--format-version", "1"], cwd=root, env=env, stdout=subprocess.DEVNULL, check=True)
    fixture = tomllib.loads((root / "Cargo.lock").read_text())["package"]
    fixture_keys = {(p["name"], p["version"], p.get("source"), p.get("checksum")) for p in fixture if p.get("source")}
    assert fixture_keys <= original_keys, fixture_keys - original_keys
    print(f"all {len(fixture_keys)} external fixture lock entries match the App lock", flush=True)
    run("cargo", "+1.94.0", "tree", "--locked", "--frozen", "-i", "new_debug_unreachable", cwd=root, env=env)
    run("cargo", "+1.94.0", "run", "--locked", "--frozen", cwd=root, env=env)
