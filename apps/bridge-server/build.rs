//! Capture the host checkout identity, independently of runtime dependencies.
#[path = "../../build-support/git_metadata.rs"]
mod git_metadata;

fn main() {
    git_metadata::emit();
    // The start of the server needs more than the 1 MiB of stack that Windows
    // gives the main thread of a program. macOS and Linux give it 8 MiB.
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        println!("cargo:rustc-link-arg-bins=/STACK:8388608");
    }
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=../../build-support/git_metadata.rs");
}
