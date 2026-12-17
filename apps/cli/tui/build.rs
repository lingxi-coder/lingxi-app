//! Capture host identity for the TUI's direct `/version` command path.
#[path = "../../../build-support/git_metadata.rs"]
mod git_metadata;

fn main() {
    git_metadata::emit();
    println!("cargo:rustc-check-cfg=cfg(lingxi_fusion)");
    println!("cargo:rerun-if-changed=../../../config/fusion-enabled.json");
    if include!("../../../config/fusion-enabled.json") {
        println!("cargo:rustc-cfg=lingxi_fusion");
    }
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=../../../build-support/git_metadata.rs");
}
