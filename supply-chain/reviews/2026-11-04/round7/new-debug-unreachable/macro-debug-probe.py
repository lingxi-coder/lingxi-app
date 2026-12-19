#!/usr/bin/env python3
"""Check the actual crate's caller contract without executing release-mode UB."""

import os
from pathlib import Path
import subprocess
import tempfile

with tempfile.TemporaryDirectory(prefix="round7-debug-unreachable-") as temp:
    root = Path(temp)
    (root / "src").mkdir()
    (root / "Cargo.toml").write_text('''[package]
name = "round7-debug-unreachable-probe"
version = "0.0.0"
edition = "2021"

[dependencies]
new_debug_unreachable = "=1.0.6"

[workspace]
''')
    main = root / "src" / "main.rs"
    env = dict(os.environ, CARGO_INCREMENTAL="0", CARGO_PROFILE_DEV_DEBUG="0", CARGO_BUILD_JOBS="1")
    main.write_text('use debug_unreachable::debug_unreachable; fn main() { debug_unreachable!(); }\n')
    subprocess.run(["cargo", "+1.94.0", "generate-lockfile", "--offline"], cwd=root, env=env, check=True)
    checked = subprocess.run(["cargo", "+1.94.0", "check", "--locked", "--frozen"], cwd=root, env=env, capture_output=True, text=True)
    assert checked.returncode != 0 and "E0133" in checked.stderr, checked.stderr
    print("without unsafe block: expected E0133", flush=True)
    main.write_text('use debug_unreachable::debug_unreachable as du; fn main() { unsafe { du!(); } }\n')
    checked = subprocess.run(["cargo", "+1.94.0", "check", "--locked", "--frozen"], cwd=root, env=env, capture_output=True, text=True)
    assert checked.returncode != 0 and 'cannot find macro `debug_unreachable`' in checked.stderr, checked.stderr
    print("zero-argument arm imported only under an alias: expected name-resolution failure", flush=True)
    main.write_text(r'''use debug_unreachable::debug_unreachable;

fn main() {
    assert!(cfg!(debug_assertions), "this probe must never run with debug assertions disabled");
    std::panic::set_hook(Box::new(|_| {}));
    assert!(std::panic::catch_unwind(|| unsafe { debug_unreachable!() }).is_err());
    assert!(std::panic::catch_unwind(|| unsafe { debug_unreachable!("example") }).is_err());
    println!("zero-argument and expression arms both panic in debug");
    println!("release behavior was not executed");
}
''')
    subprocess.run(["cargo", "+1.94.0", "run", "--locked", "--frozen"], cwd=root, env=env, check=True)
