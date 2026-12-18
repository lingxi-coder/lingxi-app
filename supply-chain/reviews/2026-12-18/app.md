# App registry source review, 2026-12-18

Reviewer is Codex (AI). This is a single review without independent second review. I checked each crates.io archive SHA-256 against the App lock, inspected the normalized Cargo manifests and all shipped Rust entry points. The scope is package-local.

## askama_macros 0.16.1

Archive SHA-256 `643e1c7cbb6aec1d920332fe51a7c0d8219e273dcb8602db03f5263e4d16487b`.

The sole target is a procedural macro library. It has no build script. src/lib.rs includes README.md for documentation and invokes two generator macros with fixed declarations for Template and filter_fn. Both pass a literal extern crate askama declaration. I traced the generator entry points at the pinned askama_derive revision d47daf8767805c0c4dfb456145fc857bfd9c1d2c. They quote those fixed imports and delegate input tokens to derive_template or derive_filter_fn. Feature flags forward configuration and code generation options. The wrapper adds no file selection, subprocess, unsafe block or independent template parsing. Template and configuration inputs must be trusted build inputs. The registry wrapper supports safe-to-deploy. This review does not cover expansion logic, external source handling, escaping or generated application behavior in the separate Git dependency. This was source inspection only.

## doc-comment 0.3.4

Archive SHA-256 `780955b8b195a21ab8e4ac6b60dd1dbdcec1dc6c51c0617964b08c81785e12c9`.

The library macros in src/lib.rs attach caller text as documentation to an empty extern block or caller tokens. doctest uses include_str! on a caller-supplied path, optionally attaching the result to a module. Only trusted paths and doctest examples are appropriate. The no_core feature needs the matching compiler. build.rs invokes rustc with one literal --version argument through PATH, with no shell. It ignores process status and parses UTF-8 output permissively. Only a fixed cfg for pre-1.30 compilers can be emitted. This assumes a trusted PATH and compiler. On macOS with rustc 1.98.1 the script returned without emitting the cfg. I compiled and ran a consumer of both the item arm and the module doctest arm with local markdown. The evidence supports safe-to-run for controlled builds and tests only.
